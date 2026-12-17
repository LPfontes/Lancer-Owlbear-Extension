import OBR from '@owlbear-rodeo/sdk'
import { TAB_ID } from './tabId'
import { obrPlayerId } from './obrRuntime'
import {
  BroadcastChunkReassembler,
  compactPilotForCombatSync,
  compressJsonPayload,
  decompressJsonPayload,
  splitIntoBroadcastChunks,
  stripOversizedDataUrls,
  type BroadcastChunkPacket,
} from './obrSyncCodec'

/**
 * Canal dedicado no `OBR.broadcast` para o Mestre solicitar a ficha viva de um jogador
 * (ex.: ao clicar em "Vincular ao Tracker de Combate" em um token de piloto no mapa).
 */
export const SHEET_REQUEST_BROADCAST_CHANNEL = 'com.compcon.activemode.sheet_request'

/** Canal local para sincronizar testes/abas no mesmo navegador. */
const LOCAL_SHEET_REQUEST_CHANNEL = 'compcon_obr_sheet_request_local'

const DEFAULT_REQUEST_TIMEOUT_MS = 10_000
const BROADCAST_CHUNK_SIZE = 9_000
const CHUNK_PACE_MS = 45

export type SheetRequestWirePacket =
  | {
      __ccSheetReq: 1
      kind: 'SHEET_REQUEST'
      requestId: string
      sheetId: string
      sheetType: 'pilot' | 'npc'
      requesterId: string
      senderTabId: string
      timestamp: number
    }
  | {
      __ccSheetReq: 1
      kind: 'SHEET_REQUEST_CLAIM'
      requestId: string
      senderTabId: string
    }
  | {
      __ccSheetReq: 1
      kind: 'SHEET_RESPONSE_CHUNK'
      requestId: string
      sheetId: string
      sheetType: 'pilot' | 'npc'
      responderId: string
      senderTabId: string
      chunk: BroadcastChunkPacket
    }

interface SheetResponsePayload {
  sheetId: string
  sheetType: 'pilot' | 'npc'
  data: any
}

interface PendingSheetRequest {
  sheetId: string
  resolve: (data: any | null) => void
  timer: ReturnType<typeof setTimeout>
}

function sameId(a: unknown, b: string): boolean {
  if (typeof a !== 'string' || !a || !b) return false
  return a.trim().toLowerCase() === b.trim().toLowerCase()
}

/**
 * Verifica se um registro bruto de `pilot_sheets` ou `pilots` corresponde ao `sheetId`
 * pedido (comparando ID da ficha, ID do piloto, ID do combatente e OriginId).
 */
export function extractMatchingPilotFromRawRecord(record: any, sheetId: string): any | null {
  if (!record || typeof record !== 'object') return null

  // Registro de `pilot_sheets`: { id, combatant: { id, actor: { ... } }, pilot: { ... } }
  const combatantActor = record.combatant?.actor || record.Combatant?.actor
  const pilotObj = combatantActor || record.pilot || record.Pilot
  if (pilotObj && typeof pilotObj === 'object') {
    const matchesSheet =
      sameId(record.id, sheetId) ||
      sameId(record.ID, sheetId) ||
      sameId(record.pilotId, sheetId) ||
      sameId(record.PilotID, sheetId) ||
      sameId(record.combatant?.id, sheetId) ||
      sameId(record.Combatant?.id, sheetId) ||
      sameId(pilotObj.id, sheetId) ||
      sameId(pilotObj.ID, sheetId) ||
      sameId(pilotObj.originId, sheetId) ||
      sameId(pilotObj.OriginId, sheetId)
    if (matchesSheet) {
      return typeof pilotObj.Serialize === 'function' ? pilotObj.Serialize() : pilotObj
    }
  }

  // Registro direto de `pilots`
  const matchesPilot =
    sameId(record.id, sheetId) ||
    sameId(record.ID, sheetId) ||
    sameId(record.originId, sheetId) ||
    sameId(record.OriginId, sheetId)
  if (matchesPilot) {
    return typeof record.Serialize === 'function' ? record.Serialize() : record
  }

  return null
}

class SheetRequestChannelService {
  private started = false
  private obrUnsub: (() => void) | null = null
  private localChannel: BroadcastChannel | null = null
  private pending = new Map<string, PendingSheetRequest>()
  private reassembler = new BroadcastChunkReassembler(20_000, 128)
  private processedRequests = new Set<string>()
  private claimedRequests = new Set<string>()
  private responseDelayMs = 0
  private customResolver: ((sheetId: string, sheetType: 'pilot' | 'npc') => Promise<any | null>) | null =
    null

  /**
   * Define atraso de prioridade de resposta para evitar que 3 iframes irmãos no mesmo
   * navegador (`index.html`, `launcher.html`, `background.html`) respondam ao mesmo tempo.
   */
  public setResponsePriorityDelay(delayMs: number): void {
    this.responseDelayMs = Math.max(0, delayMs)
  }

  /** Permite injetar um resolvedor customizado (ex.: launcher leve via IndexedDB ou testes). */
  public setLocalSheetResolver(
    resolver: ((sheetId: string, sheetType: 'pilot' | 'npc') => Promise<any | null>) | null
  ): void {
    this.customResolver = resolver
  }

  public start(): void {
    if (this.started) return
    this.started = true

    if (typeof BroadcastChannel !== 'undefined') {
      try {
        this.localChannel = new BroadcastChannel(LOCAL_SHEET_REQUEST_CHANNEL)
        this.localChannel.onmessage = (event: MessageEvent) => {
          void this.handleWirePacket(event.data)
        }
      } catch {
        this.localChannel = null
      }
    }

    if (OBR.isAvailable) {
      try {
        this.obrUnsub = OBR.broadcast.onMessage(SHEET_REQUEST_BROADCAST_CHANNEL, (event) => {
          void this.handleWirePacket(event.data)
        })
      } catch (err) {
        console.warn('[SheetRequestChannel] Falha ao assinar canal OBR.broadcast:', err)
      }
    }
  }

  public stop(): void {
    this.started = false
    if (this.obrUnsub) {
      this.obrUnsub()
      this.obrUnsub = null
    }
    if (this.localChannel) {
      try {
        this.localChannel.close()
      } catch {
        // ignore
      }
      this.localChannel = null
    }
    for (const entry of this.pending.values()) {
      clearTimeout(entry.timer)
      entry.resolve(null)
    }
    this.pending.clear()
    this.reassembler.clear()
    this.processedRequests.clear()
    this.claimedRequests.clear()
  }

  /**
   * Mestre solicita a ficha (`sheetId`) pelo canal de broadcast dedicado e aguarda a
   * resposta comprimida/fatiada do jogador dono da ficha.
   */
  public async requestSheet(
    sheetId: string,
    options: { sheetType?: 'pilot' | 'npc'; timeoutMs?: number } = {}
  ): Promise<any | null> {
    if (!sheetId) return null
    if (!this.started) this.start()

    const sheetType = options.sheetType || 'pilot'
    const timeoutMs = options.timeoutMs ?? DEFAULT_REQUEST_TIMEOUT_MS
    const requestId = `sreq_${Date.now()}_${Math.random().toString(36).slice(2, 8)}`

    const promise = new Promise<any | null>((resolve) => {
      const timer = setTimeout(() => {
        this.pending.delete(requestId)
        console.warn(`[SheetRequestChannel] Timeout aguardando ficha "${sheetId}" (${requestId}).`)
        resolve(null)
      }, timeoutMs)

      this.pending.set(requestId, { sheetId, resolve, timer })
    })

    const packet: SheetRequestWirePacket = {
      __ccSheetReq: 1,
      kind: 'SHEET_REQUEST',
      requestId,
      sheetId,
      sheetType,
      requesterId: obrPlayerId.value || 'gm',
      senderTabId: TAB_ID,
      timestamp: Date.now(),
    }

    console.log(`[SheetRequestChannel] Solicitando ficha ${sheetType} "${sheetId}" (${requestId})...`)
    await this.dispatchPacket(packet)
    return promise
  }

  /** Processa pacotes recebidos via `OBR.broadcast` ou `BroadcastChannel` local. */
  public async handleWirePacket(raw: unknown): Promise<void> {
    if (!raw || typeof raw !== 'object') return
    const packet = raw as Partial<SheetRequestWirePacket>
    if (packet.__ccSheetReq !== 1) return
    if (packet.senderTabId && packet.senderTabId === TAB_ID) return

    if (packet.kind === 'SHEET_REQUEST_CLAIM' && packet.requestId) {
      this.claimedRequests.add(packet.requestId)
      if (this.claimedRequests.size > 200) {
        const first = this.claimedRequests.values().next().value
        if (first) this.claimedRequests.delete(first)
      }
      return
    }

    if (packet.kind === 'SHEET_REQUEST' && packet.requestId && packet.sheetId) {
      if (this.processedRequests.has(packet.requestId)) return
      this.processedRequests.add(packet.requestId)
      if (this.processedRequests.size > 200) {
        const first = this.processedRequests.values().next().value
        if (first) this.processedRequests.delete(first)
      }

      if (this.responseDelayMs > 0) {
        await new Promise((r) => setTimeout(r, this.responseDelayMs))
        if (this.claimedRequests.has(packet.requestId)) return
      }

      const sheetType = packet.sheetType === 'npc' ? 'npc' : 'pilot'
      const data = await this.findLocalSheetData(packet.sheetId, sheetType)
      if (!data) return
      if (this.claimedRequests.has(packet.requestId)) return

      // Avisa iframes irmãos no mesmo navegador que esta janela já vai responder
      this.claimedRequests.add(packet.requestId)
      if (this.localChannel) {
        try {
          this.localChannel.postMessage({
            __ccSheetReq: 1,
            kind: 'SHEET_REQUEST_CLAIM',
            requestId: packet.requestId,
            senderTabId: TAB_ID,
          } satisfies SheetRequestWirePacket)
        } catch {
          // ignore
        }
      }

      console.log(
        `[SheetRequestChannel] Ficha ${sheetType} "${packet.sheetId}" encontrada localmente; enviando resposta (${packet.requestId})...`
      )
      await this.sendSheetResponse(packet.requestId, packet.sheetId, sheetType, data)
      return
    }

    if (packet.kind === 'SHEET_RESPONSE_CHUNK' && packet.requestId && packet.chunk) {
      const pendingReq = this.pending.get(packet.requestId)
      if (!pendingReq) return

      const assembled = this.reassembler.push(packet.chunk)
      if (!assembled) return

      const decoded = await decompressJsonPayload<SheetResponsePayload>(assembled)
      if (!decoded?.data) return

      clearTimeout(pendingReq.timer)
      this.pending.delete(packet.requestId)
      console.log(
        `[SheetRequestChannel] Ficha "${pendingReq.sheetId}" recebida com sucesso (${packet.chunk.total} chunk(s)).`
      )
      pendingReq.resolve(decoded.data)
    }
  }

  private async resolveCompendiumFrameChecker(): Promise<((frameId: string) => boolean) | undefined> {
    try {
      const { getActivePinia } = await import('pinia')
      const pinia = getActivePinia() as any
      const comp = pinia?._s?.get?.('compendium')
      if (!comp || typeof comp.has !== 'function') return undefined
      return (frameId: string) => Boolean(comp.has('Frames', frameId))
    } catch {
      return undefined
    }
  }

  private async sendSheetResponse(
    requestId: string,
    sheetId: string,
    sheetType: 'pilot' | 'npc',
    data: any
  ): Promise<void> {
    try {
      const rawBytes = JSON.stringify(data).length
      const hasCompendiumFrame =
        sheetType === 'pilot' ? await this.resolveCompendiumFrameChecker() : undefined
      const compactData =
        sheetType === 'pilot'
          ? compactPilotForCombatSync(data, { hasCompendiumFrame })
          : stripOversizedDataUrls(data, 4_000)

      const compactBytes = JSON.stringify(compactData).length
      const encoded = await compressJsonPayload({
        sheetId,
        sheetType,
        data: compactData,
      } satisfies SheetResponsePayload)

      const chunks = splitIntoBroadcastChunks(requestId, encoded, BROADCAST_CHUNK_SIZE)
      console.log(
        `[SheetRequestChannel] Enviando ${sheetType} "${sheetId}": ${(rawBytes / 1024).toFixed(1)} kB → compacto ${(compactBytes / 1024).toFixed(1)} kB → gzip ${(encoded.length / 1024).toFixed(1)} kB (${chunks.length} chunk(s))`
      )
      for (let i = 0; i < chunks.length; i++) {
        await this.dispatchPacket({
          __ccSheetReq: 1,
          kind: 'SHEET_RESPONSE_CHUNK',
          requestId,
          sheetId,
          sheetType,
          responderId: obrPlayerId.value || 'player',
          senderTabId: TAB_ID,
          chunk: chunks[i],
        })
        if (i < chunks.length - 1 && OBR.isAvailable) {
          await new Promise((r) => setTimeout(r, CHUNK_PACE_MS))
        }
      }
    } catch (err) {
      console.warn('[SheetRequestChannel] Falha ao enviar ficha em resposta ao Mestre:', err)
    }
  }

  private async dispatchPacket(packet: SheetRequestWirePacket): Promise<void> {
    if (this.localChannel) {
      try {
        this.localChannel.postMessage(packet)
      } catch {
        // ignore
      }
    }

    if (OBR.isAvailable) {
      let attempts = 0
      while (attempts < 3) {
        attempts++
        try {
          await OBR.broadcast.sendMessage(SHEET_REQUEST_BROADCAST_CHANNEL, packet, {
            destination: 'REMOTE',
          })
          return
        } catch (err: any) {
          const msg = String(err?.message || err || '').toLowerCase()
          if (msg.includes('rate') && attempts < 3) {
            await new Promise((r) => setTimeout(r, 350 * attempts))
            continue
          }
          console.warn('[SheetRequestChannel] Erro ao enviar pacote via OBR.broadcast:', err)
          return
        }
      }
    }
  }

  /**
   * Procura a ficha localmente nesta janela (priorizando a ficha viva do Modo Ativo,
   * depois os stores de Piloto/NPC e por fim todas as coleções no armazenamento local).
   */
  private async findLocalSheetData(
    sheetId: string,
    sheetType: 'pilot' | 'npc'
  ): Promise<any | null> {
    if (this.customResolver) {
      return this.customResolver(sheetId, sheetType)
    }

    try {
      if (sheetType === 'pilot') {
        // 1. Ficha viva do Modo Ativo (contém HP/Calor/Status/Equipamentos correntes)
        try {
          const { getActivePinia } = await import('pinia')
          if (getActivePinia()) {
            const { PilotSheetStore } = await import(
              '@/features/pilot_management/store/PilotSheetStore'
            )
            const sheetStore = PilotSheetStore()
            if (!sheetStore.SheetsLoaded) {
              await sheetStore.LoadPilotSheets().catch(() => {})
            }
            for (const s of sheetStore.PilotSheets || []) {
              if (!s || (s as any).SaveController?.IsDeleted) continue
              const matched = extractMatchingPilotFromRawRecord(s, sheetId)
              if (matched) return JSON.parse(JSON.stringify(matched))
            }

            // 2. PilotStore local
            const { PilotStore } = await import('@/features/pilot_management/store')
            const pilotStore = PilotStore()
            if (!pilotStore.Pilots?.length) {
              await pilotStore.LoadPilots?.().catch(() => {})
            }
            const foundPilot = (pilotStore.Pilots || []).find(
              (p: any) =>
                sameId(p?.ID, sheetId) ||
                sameId(p?.id, sheetId) ||
                sameId(p?.OriginId, sheetId)
            )
            if (foundPilot) {
              const raw =
                typeof (foundPilot as any).Serialize === 'function'
                  ? (foundPilot as any).Serialize()
                  : foundPilot
              return JSON.parse(JSON.stringify(raw))
            }
          }
        } catch {
          // ignore e cai para leitura direta no Storage
        }

        // 3. Fallback direto no Storage local (`pilot_sheets` primeiro, depois `pilots`)
        try {
          const { GetAll, GetItem } = await import('@/io/Storage')
          const rawSheets = await GetAll('pilot_sheets').catch(() => [])
          for (const rec of rawSheets) {
            const matched = extractMatchingPilotFromRawRecord(rec, sheetId)
            if (matched) return JSON.parse(JSON.stringify(matched))
          }

          const direct = await GetItem('pilots', sheetId).catch(() => null)
          if (direct) return JSON.parse(JSON.stringify(direct))

          const rawPilots = await GetAll('pilots').catch(() => [])
          for (const rec of rawPilots) {
            const matched = extractMatchingPilotFromRawRecord(rec, sheetId)
            if (matched) return JSON.parse(JSON.stringify(matched))
          }
        } catch {
          // ignore
        }

        return null
      }

      // NPC fallback
      try {
        const { getActivePinia } = await import('pinia')
        if (getActivePinia()) {
          const { NpcStore } = await import('@/stores')
          const npcStore = NpcStore()
          if (!npcStore.Npcs?.length) {
            await npcStore.LoadNpcs?.().catch(() => {})
          }
          const npc = (npcStore.Npcs || []).find(
            (n: any) =>
              sameId(n?.ID, sheetId) || sameId(n?.id, sheetId) || sameId(n?.OriginId, sheetId)
          )
          if (npc) {
            const raw = typeof (npc as any).Serialize === 'function' ? (npc as any).Serialize() : npc
            return JSON.parse(JSON.stringify(raw))
          }
        }
      } catch {
        // ignore
      }

      try {
        const { GetAll, GetItem } = await import('@/io/Storage')
        const direct = await GetItem('npcs', sheetId).catch(() => null)
        if (direct) return JSON.parse(JSON.stringify(direct))
        const rawNpcs = await GetAll('npcs').catch(() => [])
        const matched = rawNpcs.find(
          (n: any) => sameId(n?.id, sheetId) || sameId(n?.ID, sheetId) || sameId(n?.originId, sheetId)
        )
        if (matched) return JSON.parse(JSON.stringify(matched))
      } catch {
        // ignore
      }

      return null
    } catch {
      return null
    }
  }
}

export const sheetRequestChannel = new SheetRequestChannelService()
