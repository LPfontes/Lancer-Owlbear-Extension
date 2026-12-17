import type {
  SyncEnvelope,
  PilotJoinCombatPayload,
  PatchFieldPayload,
  FullSheetPayload,
  RemoveSheetPayload,
  InitSyncPayload,
  SocketConnectionStatus,
  SheetStateEntry,
  EndEncounterPayload,
} from '@/types/sync-protocol'
import { ref } from 'vue'
import OBR from '@owlbear-rodeo/sdk'
import { obrPlayerId, obrRole } from './obrRuntime'
import { TAB_ID } from './tabId'
import {
  applySerializedCurrentStats,
  patchFieldKey,
  patchFieldTarget,
} from './sheetSyncPaths'
import { equipmentPatchTarget, resolveEquipmentByPath } from './sheetEquipmentPaths'
import {
  applySafePatchToObject,
  BroadcastChunkReassembler,
  compactPilotForCombatSync,
  compressJsonPayload,
  decompressJsonPayload,
  splitIntoBroadcastChunks,
  stripOversizedDataUrls,
  type BroadcastChunkPacket,
} from './obrSyncCodec'

/** Canal `OBR.broadcast` exclusivo da sincronização de fichas e tracker da mesa. */
export const SYNC_BROADCAST_CHANNEL = 'com.compcon.activemode.sync'

/** Canal `BroadcastChannel` local para sincronizar iframes irmãos no mesmo navegador (ex.: Action Chat ↔ Ficha). */
const LOCAL_SYNC_CHANNEL_NAME = 'compcon_obr_table_sync_local'

/** Chave no `OBR.scene.metadata` (limite 25 MB) onde o GM persiste o snapshot comprimido da sala. */
export const SYNC_SCENE_METADATA_KEY = 'com.compcon.activemode/sync_state_v1'

/** Intervalo de coalescência para gravação do estado na cena pelo GM. */
const SCENE_PERSIST_DEBOUNCE_MS = 1500

/** Intervalo mínimo entre respostas do GM a pedidos de `SYNC_STATE_REQUEST`. */
const STATE_REQUEST_THROTTLE_MS = 2000

/** Acima deste tamanho (bytes de JSON), o envelope trafega comprimido + fatiado no broadcast. */
const COMPRESS_THRESHOLD_BYTES = 7_500

interface SyncWirePacket {
  __ccSyncWire: 1
  msgId: string
  senderTabId: string
  kind: 'envelope' | 'chunk'
  envelope?: SyncEnvelope
  chunk?: BroadcastChunkPacket
}

interface PersistedSceneSyncState {
  version: 1
  roomId: string
  sheets: Record<string, SheetStateEntry>
  activeTracker: any
  updatedAt: number
}

export const tableSyncStatus = ref<SocketConnectionStatus>('disconnected')
export const roomSyncedSheets = ref<Record<string, SheetStateEntry>>({})

/**
 * Último snapshot do tracker (o "encontro salvo" da mesa) recebido da sala.
 *
 * Fica em um `ref` de módulo — e não só no evento — porque o painel de chat monta
 * DEPOIS do `INIT_SYNC` na maioria dos boots: quem chega tarde lê o snapshot aqui em
 * vez de esperar um novo `TRACKER_SYNC`. `null` = a sala não tem combate publicado.
 */
export const roomSyncedTracker = ref<any>(null)

class ObrTableSyncService {
  private status: SocketConnectionStatus = 'disconnected'
  private offlineQueue: SyncEnvelope[] = []
  private activeRoomId = ''
  private activePlayerId = ''
  private activeRole: 'GM' | 'PLAYER' = 'PLAYER'
  private lastAnnouncedPilotPayload: PilotJoinCombatPayload | null = null
  private hasSyncedRoom = false

  private broadcastUnsubscribe: (() => void) | null = null
  private sceneReadyUnsubscribe: (() => void) | null = null
  private localChannel: BroadcastChannel | null = null
  private processedMsgIds = new Set<string>()
  private chunkReassembler = new BroadcastChunkReassembler()

  private sendQueue: Array<{ packet: SyncWirePacket; resolve: () => void }> = []
  private isDrainingSendQueue = false
  private scenePersistTimer: ReturnType<typeof setTimeout> | null = null
  private lastStateResponseAt = 0
  private syncFallbackTimer: ReturnType<typeof setTimeout> | null = null

  public get Status(): SocketConnectionStatus {
    return this.status
  }

  /**
   * Já concluímos a hidratação inicial desta sala? Enquanto for `false`, quem depende do
   * estado dela (ex.: decidir se anuncia a ficha ativa) aguarda brevemente para não
   * sobrescrever um estado que acabou de chegar da cena ou do GM.
   */
  public get HasSyncedRoom(): boolean {
    return this.hasSyncedRoom
  }

  public get IsConnected(): boolean {
    return this.status === 'connected'
  }

  private resolveFallbackPlayerId(): string {
    const key = 'compcon_fallback_player_id'
    try {
      if (typeof localStorage !== 'undefined') {
        const stored = localStorage.getItem(key)
        if (stored) return stored
        const generated = 'client_' + Math.random().toString(36).slice(2, 10)
        localStorage.setItem(key, generated)
        return generated
      }
    } catch {
      // ignore
    }
    return 'client_' + Math.random().toString(36).slice(2, 10)
  }

  /**
   * Inicializa a sincronização nativa da mesa usando exclusivamente o Owlbear Rodeo SDK
   * (`OBR.broadcast` + `OBR.scene.metadata`) e `BroadcastChannel` entre iframes locais.
   */
  public async init(): Promise<void> {
    try {
      if (OBR.isAvailable) {
        this.activeRoomId = OBR.room.id || 'default_room'
        this.activePlayerId =
          obrPlayerId.value ||
          (await OBR.player.getId().catch(() => this.resolveFallbackPlayerId()))
        this.activeRole = (obrRole.value as 'GM' | 'PLAYER') || 'PLAYER'
      } else {
        this.activeRoomId = 'local_room'
        this.activePlayerId = this.resolveFallbackPlayerId()
        this.activeRole = 'PLAYER'
      }
    } catch {
      this.activeRoomId = 'default_room'
      this.activePlayerId = this.resolveFallbackPlayerId()
      this.activeRole = 'PLAYER'
    }

    this.connect()
  }

  public connect(): void {
    if (this.status === 'connected') return

    this.setStatus('connecting')
    this.setupLocalChannel()
    this.setupObrListeners()
    this.setStatus('connected')
    this.flushOfflineQueue()

    // Hidrata a partir dos metadados da cena (se houver cena aberta) e anuncia presença
    void this.hydrateFromSceneAndRequestCatchUp()
  }

  private setStatus(newStatus: SocketConnectionStatus): void {
    this.status = newStatus
    tableSyncStatus.value = newStatus
    if (typeof window !== 'undefined') {
      window.dispatchEvent(new CustomEvent('compcon-ws-status', { detail: { status: newStatus } }))
    }
  }

  private setupLocalChannel(): void {
    if (this.localChannel) return
    try {
      if (typeof BroadcastChannel !== 'undefined') {
        this.localChannel = new BroadcastChannel(LOCAL_SYNC_CHANNEL_NAME)
        this.localChannel.onmessage = (event: MessageEvent) => {
          void this.handleWirePacket(event.data)
        }
      }
    } catch {
      this.localChannel = null
    }
  }

  private setupObrListeners(): void {
    if (!OBR.isAvailable) return

    if (this.broadcastUnsubscribe) {
      this.broadcastUnsubscribe()
      this.broadcastUnsubscribe = null
    }

    try {
      this.broadcastUnsubscribe = OBR.broadcast.onMessage(SYNC_BROADCAST_CHANNEL, (event) => {
        void this.handleWirePacket(event.data)
      })
    } catch (err) {
      console.warn('[TableSync] Falha ao assinar OBR.broadcast:', err)
    }

    if (this.sceneReadyUnsubscribe) {
      this.sceneReadyUnsubscribe()
      this.sceneReadyUnsubscribe = null
    }

    try {
      this.sceneReadyUnsubscribe = OBR.scene.onReadyChange((ready) => {
        if (ready && this.IsConnected) {
          void this.hydrateFromSceneMetadata()
        }
      })
    } catch (err) {
      console.warn('[TableSync] Falha ao assinar OBR.scene.onReadyChange:', err)
    }
  }

  private async hydrateFromSceneAndRequestCatchUp(): Promise<void> {
    if (this.syncFallbackTimer) {
      clearTimeout(this.syncFallbackTimer)
      this.syncFallbackTimer = null
    }

    const hydrated = await this.hydrateFromSceneMetadata()

    if (this.activeRole === 'GM') {
      this.hasSyncedRoom = true
      this.send({
        type: 'GM_ONLINE',
        roomId: this.activeRoomId,
        senderId: this.activePlayerId,
        timestamp: Date.now(),
      })
    } else {
      // Pede catch-up ao vivo ao GM (cobre cenários sem cena aberta ou deltas recentes)
      this.send({
        type: 'SYNC_STATE_REQUEST',
        roomId: this.activeRoomId,
        senderId: this.activePlayerId,
        timestamp: Date.now(),
      })

      if (this.lastAnnouncedPilotPayload) {
        this.sendPilotJoinCombat(this.lastAnnouncedPilotPayload)
      }

      if (!hydrated) {
        // Garante que a UI não fique travada caso o GM esteja offline
        this.syncFallbackTimer = setTimeout(() => {
          this.syncFallbackTimer = null
          if (!this.hasSyncedRoom) {
            this.hasSyncedRoom = true
            window.dispatchEvent(
              new CustomEvent('compcon-init-sync', {
                detail: {
                  roomId: this.activeRoomId,
                  sheets: roomSyncedSheets.value,
                  activeTracker: roomSyncedTracker.value,
                  gmConnected: false,
                } satisfies InitSyncPayload,
              })
            )
          }
        }, 600)
      }
    }
  }

  /**
   * Lê o snapshot comprimido gravado pelo GM em `OBR.scene.metadata` (limite 25 MB).
   */
  public async hydrateFromSceneMetadata(): Promise<boolean> {
    if (!OBR.isAvailable) return false
    try {
      const ready = await OBR.scene.isReady().catch(() => false)
      if (!ready) return false

      const metadata = await OBR.scene.getMetadata()
      const encoded = metadata?.[SYNC_SCENE_METADATA_KEY]
      if (!encoded) return false

      const state = await decompressJsonPayload<PersistedSceneSyncState>(encoded)
      if (!state || typeof state !== 'object') return false

      await this.handleEnvelope({
        type: 'INIT_SYNC',
        roomId: state.roomId || this.activeRoomId,
        senderId: 'scene-metadata',
        timestamp: state.updatedAt || Date.now(),
        payload: {
          roomId: state.roomId || this.activeRoomId,
          sheets: state.sheets || {},
          activeTracker: state.activeTracker ?? null,
          gmConnected: this.activeRole === 'GM',
        } satisfies InitSyncPayload,
      })
      return true
    } catch (err) {
      console.warn('[TableSync] Falha ao hidratar estado da cena:', err)
      return false
    }
  }

  /**
   * Agenda gravação coalescida do estado da mesa em `OBR.scene.metadata`.
   * Regra de escritor único: apenas o GM grava, evitando sobrescritas concorrentes.
   */
  private scheduleSceneStatePersist(): void {
    if (!OBR.isAvailable || this.activeRole !== 'GM') return

    if (this.scenePersistTimer) {
      clearTimeout(this.scenePersistTimer)
    }

    this.scenePersistTimer = setTimeout(() => {
      this.scenePersistTimer = null
      void this.persistSceneStateNow()
    }, SCENE_PERSIST_DEBOUNCE_MS)
  }

  private async persistSceneStateNow(): Promise<void> {
    if (!OBR.isAvailable || this.activeRole !== 'GM') return
    try {
      const ready = await OBR.scene.isReady().catch(() => false)
      if (!ready) return

      const snapshot: PersistedSceneSyncState = {
        version: 1,
        roomId: this.activeRoomId,
        sheets: JSON.parse(JSON.stringify(roomSyncedSheets.value || {})),
        activeTracker: roomSyncedTracker.value
          ? JSON.parse(JSON.stringify(roomSyncedTracker.value))
          : null,
        updatedAt: Date.now(),
      }
      const encoded = await compressJsonPayload(snapshot)
      await OBR.scene.setMetadata({ [SYNC_SCENE_METADATA_KEY]: encoded })
    } catch (err) {
      console.warn('[TableSync] Falha ao persistir estado na cena:', err)
    }
  }

  private async handleWirePacket(raw: unknown): Promise<void> {
    if (!raw || typeof raw !== 'object') return
    const packet = raw as Partial<SyncWirePacket>
    if (packet.__ccSyncWire !== 1) return
    if (packet.senderTabId && packet.senderTabId === TAB_ID) return

    if (packet.msgId) {
      if (this.processedMsgIds.has(packet.msgId)) return
      this.processedMsgIds.add(packet.msgId)
      if (this.processedMsgIds.size > 400) {
        const first = this.processedMsgIds.values().next().value
        if (first) this.processedMsgIds.delete(first)
      }
    }

    if (packet.kind === 'envelope' && packet.envelope) {
      await this.handleEnvelope(packet.envelope)
      return
    }

    if (packet.kind === 'chunk' && packet.chunk) {
      const assembled = this.chunkReassembler.push(packet.chunk)
      if (!assembled) return
      const envelope = await decompressJsonPayload<SyncEnvelope>(assembled)
      if (envelope && envelope.type) {
        await this.handleEnvelope(envelope)
      }
    }
  }

  private async handleEnvelope(env: SyncEnvelope): Promise<void> {
    switch (env.type) {
      case 'SYNC_STATE_REQUEST': {
        // Apenas o GM responde ao catch-up de quem entrou tarde (com throttle)
        if (this.activeRole !== 'GM') break
        const now = Date.now()
        if (now - this.lastStateResponseAt < STATE_REQUEST_THROTTLE_MS) break
        this.lastStateResponseAt = now

        this.send({
          type: 'INIT_SYNC',
          roomId: this.activeRoomId,
          senderId: this.activePlayerId,
          timestamp: now,
          payload: {
            roomId: this.activeRoomId,
            sheets: JSON.parse(JSON.stringify(roomSyncedSheets.value || {})),
            activeTracker: roomSyncedTracker.value
              ? JSON.parse(JSON.stringify(roomSyncedTracker.value))
              : null,
            gmConnected: true,
          } satisfies InitSyncPayload,
        })
        break
      }

      case 'INIT_SYNC': {
        const payload: InitSyncPayload = env.payload
        this.hasSyncedRoom = true
        if (this.syncFallbackTimer) {
          clearTimeout(this.syncFallbackTimer)
          this.syncFallbackTimer = null
        }

        if (payload?.sheets) {
          // Mescla preservando versões locais mais novas caso já tenhamos dados mais recentes
          const merged: Record<string, SheetStateEntry> = { ...roomSyncedSheets.value }
          for (const [id, incoming] of Object.entries(payload.sheets)) {
            const current = merged[id]
            if (!current || Number(incoming.version || 0) >= Number(current.version || 0)) {
              merged[id] = incoming
            }
          }
          roomSyncedSheets.value = merged

          try {
            for (const sheet of Object.values(payload.sheets)) {
              if (sheet.characterType === 'pilot' && sheet.data) {
                void this.registerSyncedPilotToStore(sheet.data, sheet.characterId)
              } else if (sheet.characterType === 'npc' && sheet.data) {
                void this.registerSyncedNpcToStore(sheet.data, sheet.characterId)
              }
            }
          } catch {
            // ignore
          }
        }

        if (payload?.activeTracker) {
          roomSyncedTracker.value = payload.activeTracker
          window.dispatchEvent(new CustomEvent('compcon-tracker-sync', { detail: payload.activeTracker }))

          if (this.activeRole === 'GM') {
            try {
              const { EncounterStore } = await import('@/stores')
              const encStore = EncounterStore()
              const adopted = await encStore.adoptRoomEncounter(payload.activeTracker, payload.sheets || {})
              if (adopted) {
                await encStore.SetActiveEncounter(adopted.ID)
              }
            } catch (err) {
              console.warn('[TableSync] Falha ao adotar activeTracker no INIT_SYNC:', err)
            }
          }
        }

        window.dispatchEvent(new CustomEvent('compcon-init-sync', { detail: payload }))

        if (this.activeRole === 'GM' && payload?.sheets) {
          await this.reconcileGmSheets(payload.sheets)
        }
        break
      }

      case 'PILOT_JOIN_COMBAT': {
        const payload: PilotJoinCombatPayload = env.payload
        if (payload?.pilotId && payload?.pilotData) {
          roomSyncedSheets.value = {
            ...roomSyncedSheets.value,
            [payload.pilotId]: {
              characterId: payload.pilotId,
              characterType: 'pilot',
              data: payload.pilotData,
              inCombat: true,
              version: payload.version || 1,
              updatedAt: Date.now(),
              ownerId: env.senderId,
              sheetId: payload.sheetId,
            },
          }
          void this.registerSyncedPilotToStore(payload.pilotData, payload.pilotId)
          this.scheduleSceneStatePersist()
        }
        window.dispatchEvent(new CustomEvent('compcon-pilot-join-combat', { detail: payload }))

        if (this.activeRole === 'GM' && payload?.pilotId && payload?.pilotData) {
          const { EncounterStore } = await import('@/stores')
          await EncounterStore().reconcilePilotCombatant(payload.pilotId, payload.pilotData)
        }
        break
      }

      case 'PATCH_FIELD': {
        const payload: PatchFieldPayload = env.payload
        window.dispatchEvent(new CustomEvent('compcon-patch-field', { detail: payload }))

        const known = roomSyncedSheets.value?.[payload?.characterId]
        if (known && Number(payload?.version) >= Number(known.version || 0)) {
          const updatedData = known.data ? JSON.parse(JSON.stringify(known.data)) : known.data
          if (updatedData && typeof updatedData === 'object') {
            applySafePatchToObject(updatedData, payload.field, payload.value)
          }
          roomSyncedSheets.value = {
            ...roomSyncedSheets.value,
            [payload.characterId]: {
              ...known,
              data: updatedData,
              version: payload.version,
              updatedAt: Date.now(),
            },
          }
          this.scheduleSceneStatePersist()
        }

        await this.applyReceivedPatch(payload)
        break
      }

      case 'TRACKER_SYNC': {
        roomSyncedTracker.value = env.payload ?? null
        window.dispatchEvent(new CustomEvent('compcon-tracker-sync', { detail: env.payload }))
        break
      }

      case 'TRACKER_CLEAR': {
        this.lastAnnouncedPilotPayload = null
        roomSyncedTracker.value = null
        window.dispatchEvent(new CustomEvent('compcon-tracker-clear'))
        break
      }

      case 'END_ENCOUNTER': {
        const payload = env.payload as EndEncounterPayload | undefined
        this.lastAnnouncedPilotPayload = null
        roomSyncedTracker.value = null

        const nextSheets: Record<string, SheetStateEntry> = {}
        for (const [id, sheet] of Object.entries(roomSyncedSheets.value)) {
          if (sheet.characterType === 'pilot') {
            nextSheets[id] = {
              ...sheet,
              inCombat: false,
              updatedAt: Date.now(),
            }
          }
        }
        roomSyncedSheets.value = nextSheets

        window.dispatchEvent(new CustomEvent('compcon-tracker-clear'))
        window.dispatchEvent(new CustomEvent('compcon-end-encounter', { detail: payload }))
        break
      }

      case 'TABLE_ACTION': {
        window.dispatchEvent(new CustomEvent('compcon-table-action', { detail: env.payload }))
        break
      }

      case 'GM_ONLINE': {
        window.dispatchEvent(new CustomEvent('compcon-gm-online'))
        if (this.activeRole !== 'GM' && this.lastAnnouncedPilotPayload) {
          this.sendPilotJoinCombat(this.lastAnnouncedPilotPayload)
        }
        break
      }

      case 'SYNC_FULL_SHEET': {
        const payload: FullSheetPayload = env.payload
        if (payload?.characterId && payload?.data) {
          roomSyncedSheets.value = {
            ...roomSyncedSheets.value,
            [payload.characterId]: {
              characterId: payload.characterId,
              characterType: payload.characterType,
              data: payload.data,
              inCombat: roomSyncedSheets.value[payload.characterId]?.inCombat ?? false,
              version: payload.version || 1,
              updatedAt: Date.now(),
              ownerId: env.senderId,
            },
          }
          this.scheduleSceneStatePersist()
        }
        window.dispatchEvent(new CustomEvent('compcon-sync-full-sheet', { detail: payload }))

        if (payload?.characterType === 'pilot' && payload.data) {
          void this.registerSyncedPilotToStore(payload.data, payload.characterId)

          try {
            const { EncounterStore } = await import('@/stores')
            const encStore = EncounterStore()
            const activeEnc = encStore.getActiveEncounter(encStore.CurrentActiveID)
            if (activeEnc) {
              const combatant = activeEnc.Combatants.find(
                (c: any) => c.id === payload.characterId || c.actor?.ID === payload.characterId
              )
              if (combatant && !(await this.isOwnActiveSheet(payload.characterId))) {
                const { Pilot } = await import('@/classes/pilot/Pilot')
                const updated = Pilot.Deserialize(payload.data)
                combatant.actor = updated
                if (updated.ActiveMech) {
                  updated.ActiveMech.CombatController.CombatLogVersion++
                }
                void activeEnc.Save?.()
              }
            }
          } catch (e) {
            console.warn('[TableSync] Falha ao atualizar encontro com SYNC_FULL_SHEET:', e)
          }

          window.dispatchEvent(new CustomEvent('compcon-pilot-synced', { detail: { pilotId: payload.characterId } }))
          window.dispatchEvent(new CustomEvent('compcon-token-trackers-changed', { detail: { sheetId: payload.characterId } }))
        } else if (payload?.characterType === 'npc' && payload.data) {
          void this.registerSyncedNpcToStore(payload.data, payload.characterId)
          window.dispatchEvent(new CustomEvent('compcon-npc-synced', { detail: { npcId: payload.characterId } }))
          window.dispatchEvent(new CustomEvent('compcon-token-trackers-changed', { detail: { sheetId: payload.characterId } }))
        }
        break
      }

      case 'REMOVE_SHEET': {
        const payload: RemoveSheetPayload = env.payload
        if (payload?.characterId) {
          const next = { ...roomSyncedSheets.value }
          delete next[payload.characterId]
          roomSyncedSheets.value = next
          this.scheduleSceneStatePersist()

          const kind = payload.characterType === 'npc' ? 'npc' : 'pilot'
          const { removeFromTableRoster } = await import('@/services/tableRoster')
          await removeFromTableRoster(kind, payload.characterId)
          if (kind === 'npc') {
            window.dispatchEvent(new CustomEvent('compcon-npc-removed', { detail: { npcId: payload.characterId } }))
          } else {
            window.dispatchEvent(new CustomEvent('compcon-pilot-removed', { detail: { pilotId: payload.characterId } }))
          }
        }
        window.dispatchEvent(new CustomEvent('compcon-remove-sheet', { detail: payload }))
        break
      }

      case 'PING':
      case 'PONG':
        break
    }
  }

  /**
   * Esta janela é quem está jogando a ficha? Então a cópia local manda: ela é a origem
   * dos deltas e do autosave, evitando sobrescrita de PV/calor/estrutura no reload.
   */
  private async isOwnActiveSheet(pilotId: string): Promise<boolean> {
    try {
      const { getActivePinia } = await import('pinia')
      if (!getActivePinia()) return false

      const { PilotSheetStore } = await import('@/features/pilot_management/store/PilotSheetStore')
      const activeSheet = PilotSheetStore().GetActiveSheet()
      if (!activeSheet) return false

      return activeSheet.Pilot?.ID === pilotId || (activeSheet as any).PilotID === pilotId
    } catch {
      return false
    }
  }

  private async reconcileGmSheets(sheets: Record<string, SheetStateEntry>): Promise<void> {
    try {
      const { EncounterStore } = await import('@/stores')
      const store = EncounterStore()
      for (const [id, sheet] of Object.entries(sheets)) {
        if (sheet.characterType === 'pilot' && sheet.inCombat && sheet.data) {
          await store.reconcilePilotCombatant(id, sheet.data)
        }
      }
    } catch (err) {
      console.warn('[TableSync] Falha na reconciliação de fichas do GM:', err)
    }
  }

  private applyCombatPatchToController(
    cc: any,
    fieldTarget: ReturnType<typeof patchFieldTarget>,
    field: string,
    value: any
  ): void {
    if (!cc) return
    if (fieldTarget === 'combatActions' && value) {
      cc.CombatActions = { ...value }
      cc.CombatLogVersion++
    } else if (fieldTarget === 'statuses' && Array.isArray(value)) {
      if (cc.StatusController?.Deserialize) {
        cc.StatusController.Deserialize({ statuses: value })
        cc.CombatLogVersion++
        cc.StatusController.NotifyStatusChange?.()
      } else {
        cc.Statuses = [...value]
        cc.CombatLogVersion++
      }
    } else if (fieldTarget === 'customStatuses' && Array.isArray(value)) {
      if (cc.StatusController?.Deserialize) {
        cc.StatusController.Deserialize({ customStatuses: value })
        cc.CombatLogVersion++
        cc.StatusController.NotifyStatusChange?.()
      }
    } else if (fieldTarget === 'cover') {
      cc.Cover = value || 'none'
      cc.CombatLogVersion++
      cc.StatusController?.NotifyStatusChange?.()
    } else if (fieldTarget === 'braced') {
      cc.Braced = Boolean(value)
      cc.CombatLogVersion++
      cc.StatusController?.NotifyStatusChange?.()
    } else if (cc.StatController) {
      this.applyStatDelta(cc.StatController, field, value)
      cc.CombatLogVersion++
      cc.NotifyDerivedMarkers?.()
    }
  }

  private resolvePilotMechForField(pilot: any, field: string): any {
    if (!pilot) return null
    const path = String(field ?? '')
    if (path.startsWith('mechs.')) {
      const idx = Number(path.split('.')[1])
      if (Number.isFinite(idx) && idx >= 0 && pilot.Mechs?.[idx]) {
        return pilot.Mechs[idx]
      }
    }
    return pilot.ActiveMech ?? pilot.Mechs?.[0] ?? null
  }

  private async applyReceivedPatch(patch: PatchFieldPayload): Promise<void> {
    const fieldTarget = patchFieldTarget(patch.field)

    if (equipmentPatchTarget(patch.field) !== 'other') {
      await this.applyMechFlagToTargets(patch)
      return
    }

    const isMechPath = String(patch.field).startsWith('mechs.')
    const isPilotRootStatPath = String(patch.field).startsWith('stats.')

    try {
      if (patch.characterType === 'pilot') {
        const { PilotStore } = await import('@/features/pilot_management/store')
        const pilot = PilotStore().getPilotByID(patch.characterId)
        if (pilot) {
          const statTarget: any = isMechPath
            ? this.resolvePilotMechForField(pilot, patch.field)
            : isPilotRootStatPath
              ? pilot
              : (this.resolvePilotMechForField(pilot, patch.field) ?? pilot)
          if (statTarget?.CombatController) {
            this.applyCombatPatchToController(
              statTarget.CombatController,
              fieldTarget,
              patch.field,
              patch.value
            )
          }
        }
      } else if (patch.characterType === 'npc') {
        try {
          const { NpcStore } = await import('@/stores')
          const npcStore = NpcStore()
          const npc = (npcStore as any).getNpcByID?.(patch.characterId) ??
            npcStore.Npcs?.find((n: any) => n.ID === patch.characterId)
          if (npc?.CombatController) {
            this.applyCombatPatchToController(
              npc.CombatController,
              fieldTarget,
              patch.field,
              patch.value
            )
            void npc.Save?.()
          }
        } catch {
          // ignore
        }
      }

      const { EncounterStore } = await import('@/stores')
      const encStore = EncounterStore()
      const activeEnc = encStore.getActiveEncounter(encStore.CurrentActiveID)
      if (activeEnc) {
        const combatant = activeEnc.Combatants.find(
          (c: any) => c.id === patch.characterId || c.actor?.ID === patch.characterId
        )
        if (combatant?.actor) {
          const targetMech = isPilotRootStatPath
            ? null
            : this.resolvePilotMechForField(combatant.actor, patch.field)
          if (targetMech?.CombatController) {
            this.applyCombatPatchToController(
              targetMech.CombatController,
              fieldTarget,
              patch.field,
              patch.value
            )
          }
          if (combatant.actor.CombatController && (!targetMech || fieldTarget !== 'stat')) {
            this.applyCombatPatchToController(
              combatant.actor.CombatController,
              fieldTarget,
              patch.field,
              patch.value
            )
          }
          void activeEnc.Save?.()
        }
      }

      try {
        const { PilotSheetStore } = await import('@/features/pilot_management/store/PilotSheetStore')
        const sheetStore = PilotSheetStore()
        const activeSheet = sheetStore.GetActiveSheet()
        if (activeSheet && (activeSheet.Pilot?.ID === patch.characterId || activeSheet.ID === patch.characterId)) {
          const sheetMech = isPilotRootStatPath
            ? null
            : this.resolvePilotMechForField(activeSheet.Pilot, patch.field)
          const targetCc = sheetMech?.CombatController ?? activeSheet.Pilot?.CombatController
          if (targetCc) {
            this.applyCombatPatchToController(
              targetCc,
              fieldTarget,
              patch.field,
              patch.value
            )
          }
          activeSheet.Save()
        }
      } catch {
        // ignore
      }

      if (typeof window !== 'undefined') {
        window.dispatchEvent(
          new CustomEvent('compcon-token-trackers-changed', { detail: { sheetId: patch.characterId } })
        )
      }
    } catch (e) {
      console.warn('[TableSync] Erro ao aplicar patch granular:', e)
    }
  }

  private async applyMechFlagToTargets(patch: PatchFieldPayload): Promise<void> {
    const targets: any[] = []
    let activeSheet: any = null

    try {
      const { PilotStore } = await import('@/features/pilot_management/store')
      const pilot = PilotStore().getPilotByID(patch.characterId)
      if (pilot) targets.push(pilot)
    } catch {
      // ignore
    }

    try {
      const { EncounterStore } = await import('@/stores')
      const encStore = EncounterStore()
      const activeEnc = encStore.getActiveEncounter(encStore.CurrentActiveID)
      const combatant = activeEnc?.Combatants.find(
        (c: any) => c.id === patch.characterId || c.actor?.ID === patch.characterId
      )
      if (combatant?.actor) targets.push(combatant.actor)
    } catch {
      // ignore
    }

    try {
      const { PilotSheetStore } = await import('@/features/pilot_management/store/PilotSheetStore')
      const sheet = PilotSheetStore().GetActiveSheet()
      if (sheet?.Pilot && (sheet.Pilot.ID === patch.characterId || sheet.ID === patch.characterId)) {
        targets.push(sheet.Pilot)
        activeSheet = sheet
      }
    } catch {
      // ignore
    }

    let applied = 0
    for (const target of targets) {
      if (this.applyMechFlag(target, patch.field, patch.value)) applied++
    }

    if (applied === 0) return

    activeSheet?.Save()

    if (typeof window !== 'undefined') {
      window.dispatchEvent(
        new CustomEvent('compcon-token-trackers-changed', { detail: { sheetId: patch.characterId } })
      )
    }
  }

  private applyMechFlag(actor: any, field: string, value: any): boolean {
    const target = equipmentPatchTarget(field)
    if (target === 'other' || !actor) return false

    const mechIndex = Number(String(field).split('.')[1])
    const mech =
      actor.Mechs?.[Number.isFinite(mechIndex) && mechIndex >= 0 ? mechIndex : 0] ?? actor.ActiveMech
    if (!mech) return false

    if (target === 'equipmentDestroyed') {
      const resolved = resolveEquipmentByPath(actor, field)
      if (!resolved) return false

      resolved.item.Destroyed = !!value
      if (mech.CombatController) mech.CombatController.CombatLogVersion++
      return true
    }

    const cc = mech.CombatController
    if (!cc) return false

    if (target === 'corePower') cc.CorePower = !!value
    else cc.CoreActive = !!value
    cc.CombatLogVersion++
    return true
  }

  private applyStatDelta(statController: any, field: string, value: any): void {
    if (!statController) return
    const key = patchFieldKey(field)
    if (typeof statController.setCurrentStat === 'function') {
      if (key === 'heat' || key === 'heatcap') {
        statController.setCurrentStat('heat', Number(value), { silent: true })
        statController.setCurrentStat('heatcap', Number(value), { silent: true })
      } else {
        statController.setCurrentStat(key, Number(value), { silent: true })
      }
    }
  }

  /**
   * Envia um envelope pelo transporte nativo (`OBR.broadcast` + `BroadcastChannel` local)
   * ou guarda na fila offline se ainda não conectado.
   */
  public send(env: SyncEnvelope): void {
    if (this.IsConnected) {
      void this.dispatchWireEnvelope(env)
    } else {
      console.log(`[TableSync] Transporte offline, enfileirando mensagem tipo ${env.type}`)
      this.offlineQueue.push(env)
      if (this.offlineQueue.length > 500) {
        this.offlineQueue.shift()
      }
    }
  }

  private async compactWireEnvelope(env: SyncEnvelope): Promise<SyncEnvelope> {
    let hasCompendiumFrame: ((frameId: string) => boolean) | undefined
    try {
      const { getActivePinia } = await import('pinia')
      const pinia = getActivePinia() as any
      const comp = pinia?._s?.get?.('compendium')
      if (comp && typeof comp.has === 'function') {
        hasCompendiumFrame = (id: string) => Boolean(comp.has('Frames', id))
      }
    } catch {
      // ignore
    }

    if (env.type === 'PILOT_JOIN_COMBAT' && env.payload?.pilotData) {
      return {
        ...env,
        payload: {
          ...env.payload,
          pilotData: compactPilotForCombatSync(env.payload.pilotData, {
            activeMechId: env.payload.activeMechId,
            hasCompendiumFrame,
          }),
        },
      }
    }

    if (env.type === 'SYNC_FULL_SHEET' && env.payload?.characterType === 'pilot' && env.payload?.data) {
      return {
        ...env,
        payload: {
          ...env.payload,
          data: compactPilotForCombatSync(env.payload.data, { hasCompendiumFrame }),
        },
      }
    }

    return stripOversizedDataUrls(env, 4_000)
  }

  private async dispatchWireEnvelope(env: SyncEnvelope): Promise<void> {
    try {
      const compactEnv = await this.compactWireEnvelope(env)
      const serialized = JSON.stringify(compactEnv)
      const msgBase = `sync_${Date.now()}_${Math.random().toString(36).slice(2, 8)}`

      if (serialized.length <= COMPRESS_THRESHOLD_BYTES) {
        const packet: SyncWirePacket = {
          __ccSyncWire: 1,
          msgId: msgBase,
          senderTabId: TAB_ID,
          kind: 'envelope',
          envelope: JSON.parse(serialized),
        }
        this.postLocalPacket(packet)
        if (OBR.isAvailable) {
          this.enqueueObrBroadcast(packet)
        }
        return
      }

      const compressed = await compressJsonPayload(compactEnv)
      const chunks = splitIntoBroadcastChunks(msgBase, compressed, 9_000)
      for (const chunk of chunks) {
        const packet: SyncWirePacket = {
          __ccSyncWire: 1,
          msgId: `${msgBase}_${chunk.index}`,
          senderTabId: TAB_ID,
          kind: 'chunk',
          chunk,
        }
        this.postLocalPacket(packet)
        if (OBR.isAvailable) {
          this.enqueueObrBroadcast(packet)
        }
      }
    } catch (err) {
      console.warn('[TableSync] Falha ao serializar/enviar envelope:', err)
    }
  }

  private postLocalPacket(packet: SyncWirePacket): void {
    if (!this.localChannel) return
    try {
      this.localChannel.postMessage(packet)
    } catch {
      // ignore
    }
  }

  private enqueueObrBroadcast(packet: SyncWirePacket): void {
    this.sendQueue.push({ packet, resolve: () => {} })
    if (this.sendQueue.length > 500) {
      this.sendQueue.shift()
    }
    void this.drainObrBroadcastQueue()
  }

  private async drainObrBroadcastQueue(): Promise<void> {
    if (this.isDrainingSendQueue) return
    this.isDrainingSendQueue = true

    while (this.sendQueue.length > 0 && this.IsConnected && OBR.isAvailable) {
      const next = this.sendQueue.shift()
      if (!next) break
      let attempts = 0
      while (attempts < 3) {
        attempts++
        try {
          await OBR.broadcast.sendMessage(SYNC_BROADCAST_CHANNEL, next.packet, {
            destination: 'REMOTE',
          })
          break
        } catch (err: any) {
          const message = String(err?.message || err || '')
          if (message.toLowerCase().includes('rate') && attempts < 3) {
            await new Promise((r) => setTimeout(r, 400 * attempts))
            continue
          }
          console.warn('[TableSync] Erro ao enviar pacote via OBR.broadcast:', err)
          break
        }
      }
      next.resolve()
      if (this.sendQueue.length > 0) {
        await new Promise((r) => setTimeout(r, 45))
      }
    }

    this.isDrainingSendQueue = false
  }

  private flushOfflineQueue(): void {
    if (this.offlineQueue.length === 0 || !this.IsConnected) return
    while (this.offlineQueue.length > 0 && this.IsConnected) {
      const env = this.offlineQueue.shift()
      if (env) void this.dispatchWireEnvelope(env)
    }
  }

  public sendPilotJoinCombat(payload: PilotJoinCombatPayload): void {
    this.lastAnnouncedPilotPayload = payload
    if (payload?.pilotId && payload?.pilotData) {
      roomSyncedSheets.value = {
        ...roomSyncedSheets.value,
        [payload.pilotId]: {
          characterId: payload.pilotId,
          characterType: 'pilot',
          data: payload.pilotData,
          inCombat: true,
          version: payload.version || 1,
          updatedAt: Date.now(),
          ownerId: this.activePlayerId,
          sheetId: payload.sheetId,
        },
      }
      this.scheduleSceneStatePersist()
    }
    this.send({
      type: 'PILOT_JOIN_COMBAT',
      roomId: this.activeRoomId,
      senderId: this.activePlayerId,
      timestamp: Date.now(),
      payload,
    })
  }

  public sendPatchField(
    characterId: string,
    characterType: 'pilot' | 'npc',
    field: string,
    value: any,
    version: number
  ): void {
    const known = roomSyncedSheets.value?.[characterId]
    if (known && Number(known.version || 0) <= version) {
      const updatedData = known.data ? JSON.parse(JSON.stringify(known.data)) : known.data
      if (updatedData && typeof updatedData === 'object') {
        applySafePatchToObject(updatedData, field, value)
      }
      roomSyncedSheets.value = {
        ...roomSyncedSheets.value,
        [characterId]: {
          ...known,
          data: updatedData,
          version,
          updatedAt: Date.now(),
        },
      }
      this.scheduleSceneStatePersist()
    }

    this.send({
      type: 'PATCH_FIELD',
      roomId: this.activeRoomId,
      senderId: this.activePlayerId,
      timestamp: Date.now(),
      payload: {
        characterId,
        characterType,
        field,
        value,
        version,
      },
    })
  }

  public async requestSheet(id: string): Promise<any | null> {
    const found = this.findRoomSheet(id)
    if (!found) {
      return null
    }

    if (found.characterType === 'npc') {
      await this.registerSyncedNpcToStore(found.data, found.characterId)
    } else {
      await this.registerSyncedPilotToStore(found.data, found.characterId)
    }

    return found.data
  }

  private findRoomSheet(
    id: string
  ): { characterId: string; characterType: 'pilot' | 'npc'; data: any } | null {
    if (!id) return null

    const sheets = Object.entries(roomSyncedSheets.value || {})
    const matches = (characterId: string, sheet: SheetStateEntry): boolean => {
      if (!sheet?.data) return false
      if (characterId === id) return true
      if (sheet.sheetId && sheet.sheetId === id) return true
      const data: any = sheet.data
      if (data.id === id || data.ID === id) return true
      return !!data.originId && data.originId === id
    }

    for (const [characterId, sheet] of sheets) {
      if (!matches(characterId, sheet)) continue
      return {
        characterId,
        characterType: sheet.characterType === 'npc' ? 'npc' : 'pilot',
        data: sheet.data,
      }
    }

    return null
  }

  public sendTrackerSync(snapshot: any): void {
    roomSyncedTracker.value = snapshot ?? null
    this.scheduleSceneStatePersist()
    this.send({
      type: 'TRACKER_SYNC',
      roomId: this.activeRoomId,
      senderId: this.activePlayerId,
      timestamp: Date.now(),
      payload: snapshot,
    })
  }

  public sendTrackerClear(): void {
    this.lastAnnouncedPilotPayload = null
    roomSyncedTracker.value = null
    this.scheduleSceneStatePersist()
    this.send({
      type: 'TRACKER_CLEAR',
      roomId: this.activeRoomId,
      senderId: this.activePlayerId,
      timestamp: Date.now(),
    })
    window.dispatchEvent(new CustomEvent('compcon-tracker-clear'))
  }

  public sendEndEncounter(payload?: EndEncounterPayload): void {
    this.lastAnnouncedPilotPayload = null
    roomSyncedTracker.value = null

    const nextSheets: Record<string, SheetStateEntry> = {}
    for (const [id, sheet] of Object.entries(roomSyncedSheets.value)) {
      if (sheet.characterType === 'pilot') {
        nextSheets[id] = {
          ...sheet,
          inCombat: false,
          updatedAt: Date.now(),
        }
      }
    }
    roomSyncedSheets.value = nextSheets
    this.scheduleSceneStatePersist()

    this.send({
      type: 'END_ENCOUNTER',
      roomId: this.activeRoomId,
      senderId: this.activePlayerId,
      timestamp: Date.now(),
      payload: payload ?? {},
    })

    window.dispatchEvent(new CustomEvent('compcon-tracker-clear'))
    window.dispatchEvent(new CustomEvent('compcon-end-encounter', { detail: payload }))
  }

  public sendTableAction(action: any): void {
    this.send({
      type: 'TABLE_ACTION',
      roomId: this.activeRoomId,
      senderId: this.activePlayerId,
      timestamp: Date.now(),
      payload: action,
    })
  }

  public sendSyncFullSheet(
    characterId: string,
    characterType: 'pilot' | 'npc',
    data: any,
    version = 1
  ): void {
    if (characterId && data) {
      roomSyncedSheets.value = {
        ...roomSyncedSheets.value,
        [characterId]: {
          characterId,
          characterType,
          data,
          inCombat: roomSyncedSheets.value[characterId]?.inCombat ?? false,
          version,
          updatedAt: Date.now(),
          ownerId: this.activePlayerId,
        },
      }
      this.scheduleSceneStatePersist()
    }
    this.send({
      type: 'SYNC_FULL_SHEET',
      roomId: this.activeRoomId,
      senderId: this.activePlayerId,
      timestamp: Date.now(),
      payload: {
        characterId,
        characterType,
        data,
        version,
      },
    })
  }

  public sendRemoveSheet(characterId: string, characterType: 'pilot' | 'npc'): void {
    if (characterId) {
      const next = { ...roomSyncedSheets.value }
      delete next[characterId]
      roomSyncedSheets.value = next
      this.scheduleSceneStatePersist()
    }
    this.send({
      type: 'REMOVE_SHEET',
      roomId: this.activeRoomId,
      senderId: this.activePlayerId,
      timestamp: Date.now(),
      payload: {
        characterId,
        characterType,
      },
    })
  }

  private async registerSyncedPilotToStore(data: any, fallbackId?: string): Promise<void> {
    if (!data) return
    try {
      const pilotId = data.id || data.ID || fallbackId
      if (!pilotId) return
      if (!data.id) data.id = pilotId
      if (!data.ID) data.ID = pilotId

      if (await this.isOwnActiveSheet(pilotId)) {
        return
      }

      try {
        const { SetItem } = await import('@/io/Storage')
        await SetItem('pilots', data).catch(() => {})
      } catch {
        // ignore
      }

      let pilotStore: any = null
      try {
        const { getActivePinia } = await import('pinia')
        if (getActivePinia()) {
          const { PilotStore } = await import('@/features/pilot_management/store')
          pilotStore = PilotStore()
        }
      } catch {
        // ignore
      }

      let pilotInstance: any = null
      try {
        const { Pilot } = await import('@/classes/pilot/Pilot')
        pilotInstance = Pilot.Deserialize(data)
        if (pilotInstance) {
          if (!pilotInstance.ActiveMech && pilotInstance.Mechs?.length > 0) {
            pilotInstance.ActiveMech = pilotInstance.Mechs[0]
          }
          if (typeof pilotInstance.SetStats === 'function') {
            pilotInstance.SetStats()
          }
          if (pilotInstance.ActiveMech && typeof pilotInstance.ActiveMech.SetStats === 'function') {
            pilotInstance.ActiveMech.SetStats()
          }
          applySerializedCurrentStats(pilotInstance, data)
        }
      } catch {
        // Mock ou dado parcial em ambiente de teste
      }

      if (pilotStore && pilotInstance && Array.isArray(pilotStore.Pilots)) {
        const existingIdx = pilotStore.Pilots.findIndex(
          (p: any) => (p.ID || p.id || '').toLowerCase() === pilotId.toLowerCase()
        )
        if (existingIdx !== -1) {
          pilotStore.Pilots.splice(existingIdx, 1, pilotInstance)
        } else {
          pilotStore.Pilots.push(pilotInstance)
        }
      }

      if (typeof window !== 'undefined') {
        window.dispatchEvent(
          new CustomEvent('compcon-token-trackers-changed', {
            detail: { sheetId: pilotId },
          })
        )
      }
    } catch (e) {
      console.warn('[TableSync] Erro ao registrar piloto no store:', e)
    }
  }

  private async registerSyncedNpcToStore(data: any, fallbackId?: string): Promise<void> {
    if (!data) return
    try {
      const npcId = data.id || data.ID || fallbackId
      if (!npcId) return
      if (!data.id) data.id = npcId
      if (!data.ID) data.ID = npcId

      try {
        const { SetItem } = await import('@/io/Storage')
        await SetItem('npcs', data).catch(() => {})
      } catch {
        // ignore
      }

      let npcStore: any = null
      try {
        const { getActivePinia } = await import('pinia')
        if (getActivePinia()) {
          const { NpcStore } = await import('@/features/gm/store/npc_store')
          npcStore = NpcStore()
        }
      } catch {
        // ignore
      }

      let npcInstance: any = null
      try {
        if (data.npcType === 'doodad') {
          const { Doodad } = await import('@/classes/npc/doodad/Doodad')
          npcInstance = Doodad.Deserialize(data)
        } else if (data.npcType === 'eidolon') {
          const { Eidolon } = await import('@/classes/npc/eidolon/Eidolon')
          npcInstance = Eidolon.Deserialize(data)
        } else {
          const { Unit } = await import('@/classes/npc/unit/Unit')
          npcInstance = Unit.Deserialize(data)
        }
      } catch {
        // Mock ou dado parcial em ambiente de teste
      }

      if (npcStore && npcInstance && Array.isArray(npcStore.Npcs)) {
        const existingIdx = npcStore.Npcs.findIndex(
          (n: any) => (n.ID || n.id || '').toLowerCase() === npcId.toLowerCase()
        )
        if (existingIdx !== -1) {
          npcStore.Npcs.splice(existingIdx, 1, npcInstance)
        } else {
          npcStore.Npcs.push(npcInstance)
        }
      }

      if (typeof window !== 'undefined') {
        window.dispatchEvent(
          new CustomEvent('compcon-token-trackers-changed', {
            detail: { sheetId: npcId },
          })
        )
      }
    } catch (e) {
      console.warn('[TableSync] Erro ao registrar NPC no store:', e)
    }
  }

  public disconnect(): void {
    if (this.scenePersistTimer) {
      clearTimeout(this.scenePersistTimer)
      this.scenePersistTimer = null
    }
    if (this.syncFallbackTimer) {
      clearTimeout(this.syncFallbackTimer)
      this.syncFallbackTimer = null
    }
    if (this.broadcastUnsubscribe) {
      this.broadcastUnsubscribe()
      this.broadcastUnsubscribe = null
    }
    if (this.sceneReadyUnsubscribe) {
      this.sceneReadyUnsubscribe()
      this.sceneReadyUnsubscribe = null
    }
    if (this.localChannel) {
      try {
        this.localChannel.close()
      } catch {
        // ignore
      }
      this.localChannel = null
    }
    this.sendQueue = []
    this.isDrainingSendQueue = false
    this.chunkReassembler.clear()
    this.setStatus('disconnected')
  }
}

export const tableSyncSocket = new ObrTableSyncService()
export const obrTableSync = tableSyncSocket
