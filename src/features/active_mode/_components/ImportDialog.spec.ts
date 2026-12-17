import { describe, it, expect, vi, beforeEach } from 'vitest'
import { createPinia, setActivePinia } from 'pinia'
import { EncounterStore, NpcStore } from '@/stores'
import { loadEncounterFromJsonOrSharecode } from '@/util/encounterLoader'

const SAMPLE_ENCOUNTER_JSON = {
  itemType: 'Encounter',
  id: '9dfe243e-c07a-411e-9cd3-826078bbe4e2',
  name: 'No Environmental Effects - BASIC COMBAT',
  note: '',
  description: '',
  gmDescription: '',
  sitrep: {
    id: 'Lancer_Core_Book_BASIC_COMBAT',
    modified: false,
    name: 'BASIC COMBAT',
    description: 'Um confronto simples.',
    deployment: '',
    objective: '',
    controlZone: '',
    extraction: '',
    conditions: [],
  },
  environment: {
    name: 'No Environmental Effects',
    modified: false,
    description: 'Ambiente padrão.',
  },
  combatants: [
    {
      id: 'a9121051-c9e5-49bc-8286-c49ea96d1e94',
      index: 0,
      type: 'unit',
      actor: {
        npcType: 'unit',
        id: 'a9121051-c9e5-49bc-8286-c49ea96d1e94',
        is_instance: true,
        instanceId: 'a9121051-c9e5-49bc-8286-c49ea96d1e94',
        originId: '02e58b0e-5687-4bbe-bd84-66fc4f59ac9c',
        name: 'Agressor Alpha',
        tag: 'Mech',
        templates: [],
        features: [],
        class: {
          id: 'npcc_assault',
          data: {
            id: 'npcc_assault',
            name: 'Agressor',
            role: 'striker',
            stats: { hp: [15, 18, 21], armor: [1, 1, 1], speed: [4, 4, 4] },
          },
        },
        tier: 1,
        narrative: { textItems: [], labels: [], relationships: [], clocks: [], tables: [] },
        folder: { folder: '', sortIndex: 0, folderIndex: -1 },
      },
      side: 'enemy',
      number: 1,
    },
    {
      id: '9a018115-1842-44c7-9350-6e2308b2c2d3',
      index: 1,
      type: 'unit',
      actor: {
        npcType: 'unit',
        id: '9a018115-1842-44c7-9350-6e2308b2c2d3',
        is_instance: true,
        instanceId: '9a018115-1842-44c7-9350-6e2308b2c2d3',
        originId: '41dd18e5-6310-4517-9912-801d192a582a',
        name: '',
        tag: 'Mech',
        templates: [],
        features: [],
        class: { id: '', data: {} },
        tier: 1,
        narrative: { textItems: [], labels: [], relationships: [], clocks: [], tables: [] },
        folder: { folder: '', sortIndex: 0, folderIndex: -1 },
      },
      side: 'enemy',
      number: 1,
    },
  ],
  narrative: { textItems: [], labels: [], relationships: [], clocks: [], tables: [] },
  folder: { folder: '', sortIndex: 0, folderIndex: -1 },
}

describe('Encounter import (ImportDialog / encounterLoader)', () => {
  beforeEach(() => {
    setActivePinia(createPinia())
    vi.restoreAllMocks()
  })

  it('importa JSON de encontro do COMP/CON inclusive com combatente sem classe e materializa NPCs no roster', async () => {
    const res = await loadEncounterFromJsonOrSharecode(JSON.stringify(SAMPLE_ENCOUNTER_JSON), {
      navigate: false,
    })

    expect(res.encounter.Name).toBe('No Environmental Effects - BASIC COMBAT')
    expect(res.instance.Combatants.length).toBe(2)
    expect(res.importedNpcs).toBeGreaterThanOrEqual(1)

    const encStore = EncounterStore()
    expect(encStore.CurrentActiveID).toBe(res.instance.ID)
    expect(NpcStore().Npcs.length).toBeGreaterThanOrEqual(1)
  })
})
