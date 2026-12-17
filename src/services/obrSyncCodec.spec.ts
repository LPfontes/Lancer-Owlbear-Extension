import { describe, it, expect } from 'vitest'
import { createPinia, setActivePinia } from 'pinia'
import { makeMech, makePilot } from '@/__tests__/factories'
import { Pilot } from '@/classes/pilot/Pilot'
import { CompendiumStore } from '@/features/compendium/store'
import {
  applySafePatchToObject,
  BroadcastChunkReassembler,
  compactPilotForCombatSync,
  compressJsonPayload,
  decompressJsonPayload,
  splitIntoBroadcastChunks,
} from './obrSyncCodec'

describe('obrSyncCodec', () => {
  it('comprime e descomprime payloads JSON pequenos e grandes preservando UTF-8', async () => {
    const small = { hello: 'olá', hp: 12 }
    const smallEncoded = await compressJsonPayload(small)
    expect(await decompressJsonPayload(smallEncoded)).toEqual(small)

    const large = {
      callsign: 'VALKYRIE — ÁÉÍÓÚ',
      notes: 'Linha repetida de descrição tática do Lancer. '.repeat(80),
      mechs: [{ hp: 15, heat: 4 }],
    }
    const largeEncoded = await compressJsonPayload(large)
    expect(await decompressJsonPayload(largeEncoded)).toEqual(large)

    // Payload > 200 kB (acima do high-water mark de 64 kB do CompressionStream no Chromium)
    const huge = {
      callsign: 'HUGE_SHEET',
      entries: Array.from({ length: 3000 }, (_, i) => ({
        id: `item_${i}`,
        label: `Equipamento tático #${i} — ${Math.sin(i).toFixed(6)}`,
      })),
    }
    expect(JSON.stringify(huge).length).toBeGreaterThan(150_000)
    const hugeEncoded = await compressJsonPayload(huge)
    const hugeDecoded = await decompressJsonPayload<typeof huge>(hugeEncoded)
    expect(hugeDecoded?.callsign).toBe('HUGE_SHEET')
    expect(hugeDecoded?.entries.length).toBe(3000)
  })

  it('divide e remonta pacotes fatiados fora de ordem e descarta expirados', () => {
    const original = 'A'.repeat(5500) + 'B'.repeat(5500)
    const chunks = splitIntoBroadcastChunks('tx-1', original, 2048)
    expect(chunks.length).toBeGreaterThan(2)

    const reassembler = new BroadcastChunkReassembler(1000)
    // Envia fora de ordem
    const reversed = [...chunks].reverse()
    let assembled: string | null = null
    for (const pkt of reversed) {
      assembled = reassembler.push(pkt, 100)
    }
    expect(assembled).toBe(original)

    // Transferência incompleta expira após TTL
    expect(reassembler.push(chunks[0], 100)).toBeNull()
    expect(reassembler.push(chunks[1], 2000)).toBeNull()
  })

  it('aplica patch pontilhado com proteção contra prototype pollution e índices abusivos', () => {
    const sheet: any = { mechs: [{ stats: { current: { hp: 10 } } }] }

    expect(applySafePatchToObject(sheet, 'mechs.0.stats.current.hp', 6)).toBe(true)
    expect(sheet.mechs[0].stats.current.hp).toBe(6)

    // Proteção contra prototype pollution
    expect(applySafePatchToObject(sheet, '__proto__.polluted', true)).toBe(false)
    expect(applySafePatchToObject(sheet, 'constructor.prototype.polluted', true)).toBe(false)
    expect(({} as any).polluted).toBeUndefined()

    // Proteção contra índices gigantes (DoS)
    expect(applySafePatchToObject(sheet, 'mechs.999999999.hp', 1)).toBe(false)

    // Proteção contra profundidade excessiva
    expect(applySafePatchToObject(sheet, 'a.b.c.d.e.f.g.h.i.j.k.l.m.n', 1)).toBe(false)
  })

  it('compactPilotForCombatSync reduz drasticamente o payload e preserva a desserialização do Piloto', async () => {
    setActivePinia(createPinia())
    const pilot = makePilot({ callsign: 'COMPACT_ACE' })
    const mech1 = makeMech(pilot)
    const mech2 = makeMech(pilot)
    pilot.Mechs.push(mech1, mech2)
    pilot.ActiveMech = mech1
    pilot.Notes = 'Anotações longas de campanha. '.repeat(200)
    pilot.TextAppearance = 'Descrição física longa. '.repeat(150)

    const raw: any = JSON.parse(JSON.stringify(pilot.Serialize()))
    raw.history = 'História extensa do piloto. '.repeat(300)
    raw.portrait = 'data:image/png;base64,' + 'A'.repeat(20_000)
    raw.combat_log = Array.from({ length: 120 }, (_, i) => ({ id: i, text: 'Log de combate antigo' }))
    raw.mechs[0].combat_log = Array.from({ length: 120 }, (_, i) => ({ id: i, text: 'Log do mecha' }))

    const rawSize = JSON.stringify(raw).length
    const comp = CompendiumStore()
    const compacted: any = compactPilotForCombatSync(raw, {
      activeMechId: mech1.ID,
      hasCompendiumFrame: (id) => Boolean(comp.has?.('Frames', id)),
    })
    const compactSize = JSON.stringify(compacted).length
    const gzipped = await compressJsonPayload(compacted)

    expect(compacted.mechs).toHaveLength(1)
    expect(compacted.mechs[0].id).toBe(mech1.ID)
    expect(compacted.combat_log).toEqual([])
    expect(compacted.mechs[0].combat_log).toEqual([])
    expect(compacted.portrait).toBe('')
    expect(compactSize).toBeLessThan(rawSize * 0.35)
    expect(gzipped.length).toBeLessThan(9_000)

    // Garante que o GM consegue desserializar normalmente o piloto compactado
    const hydrated = Pilot.Deserialize(compacted)
    expect(hydrated.Callsign).toBe('COMPACT_ACE')
    expect(hydrated.Mechs).toHaveLength(1)
    expect(hydrated.Mechs[0].ID).toBe(mech1.ID)
  })
})
