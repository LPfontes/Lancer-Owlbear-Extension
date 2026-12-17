import OBR, { type Item } from '@owlbear-rodeo/sdk'
import { COMPCON_METADATA_KEY, type TokenSheetBinding } from '@/types/compcon-obr'
import { i18n } from '@/i18n'
import { isGmClient } from './obrRuntime'
import { roomSyncedSheets, tableSyncSocket } from './tableSyncSocket'
import { trackerSyncService } from './trackerSync'
import { sheetRequestChannel } from './sheetRequestChannel'

export type TokenTrackerLinkStatus =
  | 'added'
  | 'already_in_tracker'
  | 'no_sheet'
  | 'sheet_not_found'
  | 'not_gm'
  | 'error'

export interface TokenTrackerLinkResult {
  tokenId: string
  sheetId?: string
  sheetType?: 'pilot' | 'npc'
  name?: string
  status: TokenTrackerLinkStatus
}

function normalizeNpcSide(rawSide: unknown): 'enemy' | 'ally' | 'neutral' {
  const s = String(rawSide ?? '').toLowerCase().trim()
  if (s === 'ally' || s === 'allied' || s === 'player') return 'ally'
  if (s === 'neutral') return 'neutral'
  return 'enemy'
}

function notify(message: string): void {
  if (!OBR.isAvailable) return
  void OBR.notification.show(message).catch(() => {})
}

async function resolvePilotRawData(sheetId: string): Promise<any | null> {
  const { PilotStore } = await import('@/features/pilot_management/store')
  const pilotStore = PilotStore()
  let pilot: any = pilotStore.getPilotByID(sheetId)
  if (!pilot) {
    await pilotStore.LoadPilots?.().catch(() => {})
    pilot = pilotStore.getPilotByID(sheetId)
  }
  if (pilot) {
    return typeof pilot.Serialize === 'function' ? pilot.Serialize() : pilot
  }

  const fromRoom = roomSyncedSheets.value?.[sheetId]?.data
  if (fromRoom) return fromRoom

  const fromSocketCache = await tableSyncSocket.requestSheet(sheetId).catch(() => null)
  if (fromSocketCache) return fromSocketCache

  // Não está nesta janela: solicita a ficha viva ao jogador pelo canal de broadcast dedicado
  notify(i18n.global.t('active.contextMenu.linkToTrackerRequesting'))
  const remoteData = await sheetRequestChannel
    .requestSheet(sheetId, { sheetType: 'pilot' })
    .catch(() => null)
  if (remoteData) {
    tableSyncSocket.sendSyncFullSheet(sheetId, 'pilot', JSON.parse(JSON.stringify(remoteData)))
    return remoteData
  }

  return null
}

async function resolveNpcSource(sheetId: string): Promise<{ instance?: any; raw?: any } | null> {
  const { NpcStore } = await import('@/stores')
  const npcStore = NpcStore()
  const findLocal = () =>
    (npcStore as any).getNpcByID?.(sheetId) ??
    npcStore.Npcs?.find(
      (n: any) => n?.ID === sheetId || n?.id === sheetId || n?.OriginId === sheetId
    )

  let npc: any = findLocal()
  if (!npc) {
    await npcStore.LoadNpcs?.().catch(() => {})
    npc = findLocal()
  }
  if (npc) {
    return { instance: npc }
  }

  const fromRoom = roomSyncedSheets.value?.[sheetId]?.data
  if (fromRoom) return { raw: fromRoom }

  const requested = await tableSyncSocket.requestSheet(sheetId).catch(() => null)
  if (requested) return { raw: requested }

  const remoteNpc = await sheetRequestChannel
    .requestSheet(sheetId, { sheetType: 'npc' })
    .catch(() => null)
  if (remoteNpc) return { raw: remoteNpc }

  return null
}

async function deserializeNpcForTracker(
  source: { instance?: any; raw?: any },
  sheetId: string,
  hintNpcType?: string
): Promise<{ actor: any; combatantType: 'unit' | 'doodad' | 'eidolon' } | null> {
  const serialized =
    source.instance && typeof source.instance.Serialize === 'function'
      ? JSON.parse(JSON.stringify(source.instance.Serialize()))
      : source.raw
        ? JSON.parse(JSON.stringify(source.raw))
        : null

  if (!serialized) return null

  const rawType = String(
    serialized.npcType ||
      serialized.NpcType ||
      source.instance?.NpcType ||
      hintNpcType ||
      'unit'
  ).toLowerCase()
  const combatantType: 'unit' | 'doodad' | 'eidolon' =
    rawType === 'doodad' || rawType === 'eidolon' ? rawType : 'unit'

  serialized.id = sheetId
  serialized.ID = sheetId

  let actor: any = null
  if (combatantType === 'doodad') {
    const { Doodad } = await import('@/classes/npc/doodad/Doodad')
    actor = Doodad.Deserialize(serialized)
  } else if (combatantType === 'eidolon') {
    const { Eidolon } = await import('@/classes/npc/eidolon/Eidolon')
    actor = Eidolon.Deserialize(serialized)
  } else {
    const { Unit } = await import('@/classes/npc/unit/Unit')
    actor = Unit.Deserialize(serialized)
  }

  if (!actor) return null
  actor.OriginId =
    source.instance?.OriginId ||
    source.instance?.ID ||
    serialized.originId ||
    serialized.OriginId ||
    sheetId
  return { actor, combatantType }
}

/**
 * Vincula um ou mais tokens do Owlbear Rodeo ao Tracker de Combate ativo (exclusivo do Mestre).
 *
 * - Preserva o `sheetId` do token como `combatant.id`, garantindo integração imediata com
 *   aplicação de dano pelo Tracker, trackers visuais do mapa e marcadores de status.
 * - Evita duplicatas caso o combatente já esteja no encontro ativo.
 * - Se o token não tiver ficha vinculada e for seleção única, abre o fluxo de vínculo de ficha.
 */
export async function linkTokensToCombatTracker(
  items: Item[],
  options: { role?: 'GM' | 'PLAYER' } = {}
): Promise<TokenTrackerLinkResult[]> {
  const isGm = options.role ? options.role === 'GM' : isGmClient()
  if (!isGm) {
    notify(i18n.global.t('active.contextMenu.linkToTrackerGmOnly'))
    return items.map((item) => ({ tokenId: item.id, status: 'not_gm' }))
  }

  if (!Array.isArray(items) || items.length === 0) return []

  const results: TokenTrackerLinkResult[] = []
  const { EncounterStore } = await import('@/stores')
  const { makeCombatant } = await import('@/classes/encounter/Encounter')
  const encStore = EncounterStore()
  const enc = await encStore.ensureContinuousEncounter()

  let addedCount = 0

  for (const item of items) {
    const binding = item?.metadata?.[COMPCON_METADATA_KEY] as TokenSheetBinding | undefined
    const sheetId = binding?.sheetId
    const sheetType = binding?.sheetType

    if (!sheetId || !sheetType) {
      results.push({ tokenId: item.id, status: 'no_sheet' })
      notify(i18n.global.t('active.contextMenu.linkToTrackerNoSheet'))
      if (items.length === 1 && typeof window !== 'undefined') {
        window.dispatchEvent(
          new CustomEvent('compcon-bind-token-requested', {
            detail: { tokenIds: [item.id], token: item },
          })
        )
      }
      continue
    }

    const existing = enc.Combatants.find(
      (c: any) => c.id === sheetId || c.actor?.ID === sheetId
    )
    if (existing) {
      const existingName =
        existing.actor?.Callsign || existing.actor?.Name || binding.name || sheetId
      results.push({
        tokenId: item.id,
        sheetId,
        sheetType,
        name: existingName,
        status: 'already_in_tracker',
      })
      notify(
        i18n.global.t('active.contextMenu.linkToTrackerAlreadyIn', { name: existingName })
      )
      continue
    }

    try {
      if (sheetType === 'pilot') {
        const rawPilot = await resolvePilotRawData(sheetId)
        if (!rawPilot) {
          results.push({ tokenId: item.id, sheetId, sheetType, status: 'sheet_not_found' })
          notify(i18n.global.t('active.contextMenu.linkToTrackerSheetNotFound'))
          continue
        }

        enc.IsActive = true
        const combatant = await encStore.reconcilePilotCombatant(sheetId, rawPilot)
        const name = combatant.actor?.Callsign || combatant.actor?.Name || binding.name || sheetId
        addedCount++
        results.push({ tokenId: item.id, sheetId, sheetType, name, status: 'added' })
        notify(i18n.global.t('active.contextMenu.linkToTrackerAdded', { name }))

        try {
          const { useTableActionStore } = await import('@/stores/tableActionStore')
          void useTableActionStore().postAction({
            senderName: 'Combat Tracker',
            category: 'full_action',
            title: `${name}`,
            detail: i18n.global.t('active.contextMenu.linkToTrackerAdded', { name }),
          })
        } catch {
          // ignore
        }
      } else {
        const npcSource = await resolveNpcSource(sheetId)
        if (!npcSource) {
          results.push({ tokenId: item.id, sheetId, sheetType, status: 'sheet_not_found' })
          notify(i18n.global.t('active.contextMenu.linkToTrackerSheetNotFound'))
          continue
        }

        const resolved = await deserializeNpcForTracker(npcSource, sheetId, (binding as any).npcType)
        if (!resolved) {
          results.push({ tokenId: item.id, sheetId, sheetType, status: 'sheet_not_found' })
          notify(i18n.global.t('active.contextMenu.linkToTrackerSheetNotFound'))
          continue
        }

        const { actor, combatantType } = resolved
        const sameNameCount = enc.Combatants.filter((c: any) => c.actor?.Name === actor.Name).length
        const number = sameNameCount + 1
        const side = normalizeNpcSide((binding as any).side ?? actor.Side ?? actor.side)

        actor.CombatController?.StatController?.applyRegisteredCustomStats?.()
        actor.FeatureController?.BonusController?.applyToStats?.(
          actor.CombatController?.StatController,
          enc
        )

        const combatant = makeCombatant(actor, combatantType, {
          id: sheetId,
          index: enc.Combatants.length,
          number,
          side,
        })

        enc.IsActive = true
        enc.Combatants.push(combatant)
        await enc.Save?.().catch(() => {})
        encStore.notifyEncounterChange()

        // Sincroniza a ficha do NPC com a sala caso ainda não esteja em roomSyncedSheets
        if (!roomSyncedSheets.value?.[sheetId] && typeof actor.Serialize === 'function') {
          try {
            tableSyncSocket.sendSyncFullSheet(sheetId, 'npc', JSON.parse(JSON.stringify(actor.Serialize())))
          } catch {
            // ignore
          }
        }

        const name = actor.Name || binding.name || sheetId
        addedCount++
        results.push({ tokenId: item.id, sheetId, sheetType, name, status: 'added' })
        notify(i18n.global.t('active.contextMenu.linkToTrackerAdded', { name }))

        try {
          const { useTableActionStore } = await import('@/stores/tableActionStore')
          void useTableActionStore().postAction({
            senderName: 'Combat Tracker',
            category: 'full_action',
            title: `${name}`,
            detail: i18n.global.t('active.contextMenu.linkToTrackerAdded', { name }),
          })
        } catch {
          // ignore
        }
      }
    } catch (err) {
      console.warn('[TokenTrackerLink] Erro ao vincular token ao Combat Tracker:', err)
      results.push({ tokenId: item.id, sheetId, sheetType, status: 'error' })
    }
  }

  if (addedCount > 0) {
    // Publica o snapshot atualizado do Combat Tracker para a mesa e atualiza trackers visuais
    if (!trackerSyncService.publishFromSource(true)) {
      trackerSyncService.publish(enc, null, true)
    }
    if (typeof window !== 'undefined') {
      window.dispatchEvent(new CustomEvent('compcon-encounters-reloaded'))
      for (const r of results) {
        if (r.status === 'added' && r.sheetId) {
          window.dispatchEvent(
            new CustomEvent('compcon-token-trackers-changed', {
              detail: { sheetId: r.sheetId },
            })
          )
        }
      }
    }
  }

  return results
}
