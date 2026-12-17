import localforage from 'localforage'
import { extractMatchingPilotFromRawRecord } from './sheetRequestChannel'

/**
 * Leitura leve de fichas locais diretamente do IndexedDB (`COMPCON Persistent`),
 * sem depender de Pinia/Vuetify/Compendium. Compartilhado entre `background.ts`
 * e `launcher.ts` para responder a pedidos `SHEET_REQUEST` do Mestre.
 */

const pilotSheetsStorage = localforage.createInstance({
  name: 'COMPCON Persistent',
  storeName: 'pilot_sheets',
  driver: [localforage.INDEXEDDB, localforage.LOCALSTORAGE],
})

const pilotsStorage = localforage.createInstance({
  name: 'COMPCON Persistent',
  storeName: 'pilots',
  driver: [localforage.INDEXEDDB, localforage.LOCALSTORAGE],
})

const npcsStorage = localforage.createInstance({
  name: 'COMPCON Persistent',
  storeName: 'npcs',
  driver: [localforage.INDEXEDDB, localforage.LOCALSTORAGE],
})

async function readStoreRecords(store: LocalForage): Promise<any[]> {
  const list: any[] = []
  try {
    await store.iterate((value: any) => {
      try {
        const parsed = typeof value === 'string' ? JSON.parse(value) : value
        if (parsed && typeof parsed === 'object') list.push(parsed)
      } catch {
        // ignore
      }
    })
  } catch {
    // ignore
  }
  return list
}

export async function resolveSheetFromLocalDb(
  sheetId: string,
  sheetType: 'pilot' | 'npc'
): Promise<any | null> {
  if (!sheetId) return null

  if (sheetType === 'pilot') {
    const sheets = await readStoreRecords(pilotSheetsStorage)
    for (const rec of sheets) {
      const matched = extractMatchingPilotFromRawRecord(rec, sheetId)
      if (matched) return matched
    }
    const pilots = await readStoreRecords(pilotsStorage)
    for (const rec of pilots) {
      const matched = extractMatchingPilotFromRawRecord(rec, sheetId)
      if (matched) return matched
    }
    return null
  }

  const npcs = await readStoreRecords(npcsStorage)
  const lower = sheetId.trim().toLowerCase()
  return (
    npcs.find(
      (n: any) =>
        String(n?.id || '').toLowerCase() === lower ||
        String(n?.ID || '').toLowerCase() === lower ||
        String(n?.originId || '').toLowerCase() === lower
    ) ?? null
  )
}
