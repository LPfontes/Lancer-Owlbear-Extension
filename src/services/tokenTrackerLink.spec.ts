import { describe, it, expect, vi, beforeEach } from 'vitest'
import { createPinia, setActivePinia } from 'pinia'
import type { Item } from '@owlbear-rodeo/sdk'
import { COMPCON_METADATA_KEY } from '@/types/compcon-obr'
import { makePilot, makeNpc } from '@/__tests__/factories'
import { EncounterStore, NpcStore } from '@/stores'
import { PilotStore } from '@/features/pilot_management/store'
import { trackerSyncService } from './trackerSync'
import { sheetRequestChannel } from './sheetRequestChannel'
import { linkTokensToCombatTracker } from './tokenTrackerLink'

function makeTokenItem(id: string, meta?: Record<string, any>): Item {
  return {
    id,
    name: `Token ${id}`,
    metadata: meta ? { [COMPCON_METADATA_KEY]: meta } : {},
  } as unknown as Item
}

describe('linkTokensToCombatTracker', () => {
  beforeEach(() => {
    setActivePinia(createPinia())
    vi.restoreAllMocks()
  })

  it('bloqueia quando o usuário não é GM', async () => {
    const token = makeTokenItem('tok-1', { sheetId: 'p-1', sheetType: 'pilot' })
    const res = await linkTokensToCombatTracker([token], { role: 'PLAYER' })
    expect(res).toEqual([{ tokenId: 'tok-1', status: 'not_gm' }])
  })

  it('sinaliza no_sheet e abre fluxo de vínculo quando o token não tem ficha vinculada', async () => {
    const bindListener = vi.fn()
    window.addEventListener('compcon-bind-token-requested', bindListener)

    const token = makeTokenItem('tok-unbound')
    const res = await linkTokensToCombatTracker([token], { role: 'GM' })

    expect(res).toEqual([{ tokenId: 'tok-unbound', status: 'no_sheet' }])
    expect(bindListener).toHaveBeenCalledTimes(1)

    window.removeEventListener('compcon-bind-token-requested', bindListener)
  })

  it('adiciona Piloto vinculado ao token no Tracker de Combate e evita duplicatas', async () => {
    const pilot = makePilot({ callsign: 'SPECTER' })
    PilotStore().Pilots.push(pilot)

    const publishSpy = vi.spyOn(trackerSyncService, 'publish').mockImplementation(() => {})
    const token = makeTokenItem('tok-pilot', {
      sheetId: pilot.ID,
      sheetType: 'pilot',
      sheetName: 'SPECTER',
    })

    const first = await linkTokensToCombatTracker([token], { role: 'GM' })
    expect(first[0].status).toBe('added')
    expect(first[0].sheetId).toBe(pilot.ID)

    const encStore = EncounterStore()
    const enc = encStore.getActiveEncounter(encStore.CurrentActiveID)
    expect(enc?.Combatants.some((c: any) => c.id === pilot.ID)).toBe(true)
    expect(publishSpy).toHaveBeenCalledTimes(1)

    // Segunda tentativa no mesmo token não duplica
    const second = await linkTokensToCombatTracker([token], { role: 'GM' })
    expect(second[0].status).toBe('already_in_tracker')
    expect(enc?.Combatants.filter((c: any) => c.id === pilot.ID).length).toBe(1)
  })

  it('adiciona NPC vinculado ao token preservando o sheetId como combatant.id', async () => {
    const unit = makeNpc('Assault Trooper')
    NpcStore().Npcs.push(unit as any)

    const publishSpy = vi.spyOn(trackerSyncService, 'publish').mockImplementation(() => {})
    const token = makeTokenItem('tok-npc', {
      sheetId: unit.ID,
      sheetType: 'npc',
      npcType: 'unit',
      sheetName: 'Assault Trooper',
    })

    const res = await linkTokensToCombatTracker([token], { role: 'GM' })
    expect(res[0].status).toBe('added')
    expect(res[0].sheetId).toBe(unit.ID)

    const encStore = EncounterStore()
    const enc = encStore.getActiveEncounter(encStore.CurrentActiveID)
    const combatant = enc?.Combatants.find((c: any) => c.id === unit.ID)
    expect(combatant).toBeDefined()
    expect(combatant?.actor?.ID).toBe(unit.ID)
    expect(publishSpy).toHaveBeenCalledTimes(1)
  })

  it('solicita a ficha do jogador pelo canal de broadcast quando ela não está na janela do GM', async () => {
    const remotePilot = makePilot({ callsign: 'REMOTE_ACE' })
    const remoteId = 'remote-pilot-only-on-player'
    const serialized = JSON.parse(JSON.stringify(remotePilot.Serialize()))
    serialized.id = remoteId
    serialized.ID = remoteId

    const reqSpy = vi
      .spyOn(sheetRequestChannel, 'requestSheet')
      .mockResolvedValueOnce(serialized)
    const publishSpy = vi.spyOn(trackerSyncService, 'publish').mockImplementation(() => {})

    const token = makeTokenItem('tok-remote-pilot', {
      sheetId: remoteId,
      sheetType: 'pilot',
      name: 'REMOTE_ACE',
    })

    const res = await linkTokensToCombatTracker([token], { role: 'GM' })
    expect(reqSpy).toHaveBeenCalledWith(remoteId, { sheetType: 'pilot' })
    expect(res[0].status).toBe('added')
    expect(res[0].name).toBe('REMOTE_ACE')

    const encStore = EncounterStore()
    const enc = encStore.getActiveEncounter(encStore.CurrentActiveID)
    expect(enc?.Combatants.some((c: any) => c.id === remoteId)).toBe(true)
    expect(publishSpy).toHaveBeenCalledTimes(1)
  })
})
