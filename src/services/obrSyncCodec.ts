/**
 * Utilitários de codificação, compressão, fatiamento (chunking) e patch seguro
 * para sincronização 100% nativa via Owlbear Rodeo SDK (`OBR.broadcast` + `OBR.scene.metadata`).
 */

const GZIP_PREFIX = 'gz:'
const RAW_PREFIX = 'raw:'
const MIN_COMPRESS_BYTES = 512
const MAX_PATCH_DEPTH = 12
const MAX_ARRAY_INDEX = 200
const FORBIDDEN_KEYS = new Set(['__proto__', 'constructor', 'prototype'])

function bytesToBase64(bytes: Uint8Array): string {
  let binary = ''
  const sliceSize = 8192
  for (let i = 0; i < bytes.length; i += sliceSize) {
    const chunk = bytes.subarray(i, i + sliceSize)
    binary += String.fromCharCode(...chunk)
  }
  return btoa(binary)
}

function base64ToBytes(base64: string): Uint8Array<ArrayBuffer> {
  const binary = atob(base64)
  const bytes = new Uint8Array(new ArrayBuffer(binary.length))
  for (let i = 0; i < binary.length; i++) {
    bytes[i] = binary.charCodeAt(i)
  }
  return bytes
}

async function readStreamToBytes(stream: ReadableStream<Uint8Array>): Promise<Uint8Array<ArrayBuffer>> {
  const reader = stream.getReader()
  const chunks: Uint8Array[] = []
  let total = 0
  while (true) {
    const { done, value } = await reader.read()
    if (done) break
    if (value) {
      chunks.push(value)
      total += value.byteLength
    }
  }
  const merged = new Uint8Array(new ArrayBuffer(total))
  let offset = 0
  for (const chunk of chunks) {
    merged.set(chunk, offset)
    offset += chunk.byteLength
  }
  return merged
}

/**
 * Serializa e comprime (gzip + base64) qualquer objeto JSON quando compensa e a
 * API nativa `CompressionStream` está disponível. Caso contrário usa JSON cru.
 */
export async function compressJsonPayload(data: unknown): Promise<string> {
  const json = JSON.stringify(data)
  if (!json) return `${RAW_PREFIX}null`

  if (
    json.length >= MIN_COMPRESS_BYTES &&
    typeof CompressionStream !== 'undefined' &&
    typeof TextEncoder !== 'undefined' &&
    typeof btoa === 'function'
  ) {
    try {
      const encoded = new TextEncoder().encode(json)
      const cs = new CompressionStream('gzip')
      const readPromise = readStreamToBytes(cs.readable)
      const writer = cs.writable.getWriter()
      await writer.write(encoded)
      await writer.close()
      const compressed = await readPromise
      const b64 = bytesToBase64(compressed)
      if (b64.length + GZIP_PREFIX.length < json.length + RAW_PREFIX.length) {
        return `${GZIP_PREFIX}${b64}`
      }
    } catch {
      // Fallback silencioso para JSON cru
    }
  }

  return `${RAW_PREFIX}${json}`
}

/**
 * Decodifica uma string produzida por `compressJsonPayload`.
 */
export async function decompressJsonPayload<T = any>(encoded: unknown): Promise<T | null> {
  if (typeof encoded !== 'string' || !encoded) return null

  try {
    if (encoded.startsWith(RAW_PREFIX)) {
      return JSON.parse(encoded.slice(RAW_PREFIX.length)) as T
    }

    if (encoded.startsWith(GZIP_PREFIX)) {
      if (
        typeof DecompressionStream === 'undefined' ||
        typeof TextDecoder === 'undefined' ||
        typeof atob !== 'function'
      ) {
        return null
      }
      const bytes = base64ToBytes(encoded.slice(GZIP_PREFIX.length))
      const ds = new DecompressionStream('gzip')
      const readPromise = readStreamToBytes(ds.readable)
      const writer = ds.writable.getWriter()
      await writer.write(bytes)
      await writer.close()
      const decompressed = await readPromise
      const json = new TextDecoder().decode(decompressed)
      return JSON.parse(json) as T
    }

    // Compatibilidade caso receba JSON direto sem prefixo
    return JSON.parse(encoded) as T
  } catch {
    return null
  }
}

export interface BroadcastChunkPacket {
  transferId: string
  index: number
  total: number
  data: string
}

/**
 * Divide uma string grande em pacotes seguros para `OBR.broadcast` (limite ~16 kB por mensagem).
 */
export function splitIntoBroadcastChunks(
  transferId: string,
  payload: string,
  maxChunkSize = 9_000
): BroadcastChunkPacket[] {
  const safeMax = Math.max(1024, maxChunkSize)
  const total = Math.max(1, Math.ceil(payload.length / safeMax))
  const packets: BroadcastChunkPacket[] = []
  for (let index = 0; index < total; index++) {
    packets.push({
      transferId,
      index,
      total,
      data: payload.slice(index * safeMax, (index + 1) * safeMax),
    })
  }
  return packets
}

interface PendingTransfer {
  total: number
  received: number
  parts: (string | undefined)[]
  createdAt: number
}

/**
 * Remonta pacotes fatiados recebidos via `OBR.broadcast`, descartando
 * transferências órfãs após o TTL para evitar vazamento de memória.
 */
export class BroadcastChunkReassembler {
  private pending = new Map<string, PendingTransfer>()
  private readonly ttlMs: number
  private readonly maxTotalChunks: number

  constructor(ttlMs = 15_000, maxTotalChunks = 128) {
    this.ttlMs = ttlMs
    this.maxTotalChunks = maxTotalChunks
  }

  public push(packet: BroadcastChunkPacket, now = Date.now()): string | null {
    this.sweep(now)

    if (
      !packet ||
      typeof packet.transferId !== 'string' ||
      !packet.transferId ||
      typeof packet.data !== 'string' ||
      !Number.isInteger(packet.total) ||
      !Number.isInteger(packet.index) ||
      packet.total < 1 ||
      packet.total > this.maxTotalChunks ||
      packet.index < 0 ||
      packet.index >= packet.total
    ) {
      return null
    }

    if (packet.total === 1) {
      return packet.data
    }

    let entry = this.pending.get(packet.transferId)
    if (!entry || entry.total !== packet.total) {
      entry = {
        total: packet.total,
        received: 0,
        parts: new Array<string | undefined>(packet.total),
        createdAt: now,
      }
      this.pending.set(packet.transferId, entry)
    }

    if (entry.parts[packet.index] === undefined) {
      entry.parts[packet.index] = packet.data
      entry.received++
    }

    if (entry.received >= entry.total) {
      this.pending.delete(packet.transferId)
      return entry.parts.join('')
    }

    return null
  }

  public sweep(now = Date.now()): void {
    for (const [id, entry] of this.pending.entries()) {
      if (now - entry.createdAt > this.ttlMs) {
        this.pending.delete(id)
      }
    }
  }

  public clear(): void {
    this.pending.clear()
  }
}

/**
 * Remove strings `data:image/...` embutidas muito grandes (> 8 kB) de uma cópia da ficha
 * antes de transmitir via `OBR.broadcast`, preservando URLs remotas (`https://...`) e
 * mantendo o payload compacto para entrega rápida sem estourar rate limit.
 */
export function stripOversizedDataUrls<T>(input: T, maxInlineDataUrlChars = 8_000): T {
  const seen = new WeakSet<object>()
  const walk = (val: any): any => {
    if (typeof val === 'string') {
      if (val.length > maxInlineDataUrlChars && /^data:image\//i.test(val)) {
        return ''
      }
      return val
    }
    if (!val || typeof val !== 'object') return val
    if (seen.has(val)) return undefined
    seen.add(val)

    if (Array.isArray(val)) {
      return val.map(walk)
    }

    const out: Record<string, any> = {}
    for (const [k, v] of Object.entries(val)) {
      out[k] = walk(v)
    }
    return out
  }

  return walk(input) as T
}

export interface CompactPilotOptions {
  /** ID do mecha ativo (quando conhecido); caso omitido, usa `favorite_mech` ou `mechs[0]`. */
  activeMechId?: string
  /**
   * Predicado opcional que informa se o frame já existe no `CompendiumStore`.
   * Quando `true`, o campo `frameData` (~10–25 kB por mecha) é omitido com segurança,
   * pois `Mech.Deserialize` resolve o frame direto pelo ID no Compendium.
   */
  hasCompendiumFrame?: (frameId: string) => boolean
}

/**
 * Compacta um JSON serializado de Piloto para envio via `OBR.broadcast` / Tracker de Combate:
 * - Mantém apenas o mecha ativo (em vez de todo o hangar)
 * - Mantém apenas o loadout ativo do piloto e do mecha (`active_loadout_index = 0`)
 * - Remove `frameData` quando o frame já existe no Compendium local
 * - Limpa `combat_log`, textos narrativos (`history`, `notes`, `text_appearance`, `quirks`)
 *   e imagens base64 grandes (> 4 kB)
 * - Preserva 100% dos atributos, stats atuais, equipamentos, talentos, licenças, status e flags de combate.
 */
export function compactPilotForCombatSync<T extends Record<string, any>>(
  pilotData: T,
  options: CompactPilotOptions = {}
): T {
  if (!pilotData || typeof pilotData !== 'object') return pilotData

  const clone: Record<string, any> = stripOversizedDataUrls(
    JSON.parse(JSON.stringify(pilotData)),
    4_000
  )

  // Remove textos narrativos/logs que não afetam combate nem a ficha ativa do Tracker
  clone.history = ''
  clone.notes = ''
  clone.text_appearance = ''
  clone.quirks = []
  clone.combat_log = []
  delete clone.combat_history
  delete clone.logbook

  // Mantém apenas o loadout ativo do piloto
  if (Array.isArray(clone.loadouts) && clone.loadouts.length > 1) {
    const idx = Number(clone.active_loadout_index)
    const active =
      Number.isInteger(idx) && idx >= 0 && idx < clone.loadouts.length
        ? clone.loadouts[idx]
        : clone.loadouts[0]
    clone.loadouts = active ? [active] : []
    clone.active_loadout_index = 0
  }

  // Mantém apenas o mecha ativo (evita trafegar todo o hangar de 3–10 mechas)
  if (Array.isArray(clone.mechs) && clone.mechs.length > 0) {
    const targetMechId = options.activeMechId || clone.active_mech || clone.favorite_mech
    const selectedMech =
      (targetMechId
        ? clone.mechs.find((m: any) => m && (m.id === targetMechId || m.ID === targetMechId))
        : null) || clone.mechs[0]

    if (selectedMech && typeof selectedMech === 'object') {
      selectedMech.notes = ''
      selectedMech.combat_log = []

      // Mantém apenas o loadout ativo do mecha
      if (Array.isArray(selectedMech.loadouts) && selectedMech.loadouts.length > 1) {
        const mIdx = Number(selectedMech.active_loadout_index)
        const activeLoadout =
          Number.isInteger(mIdx) && mIdx >= 0 && mIdx < selectedMech.loadouts.length
            ? selectedMech.loadouts[mIdx]
            : selectedMech.loadouts[0]
        selectedMech.loadouts = activeLoadout ? [activeLoadout] : []
        selectedMech.active_loadout_index = 0
      }

      // Omite `frameData` (~10–25 kB) quando o frame já existe no Compendium padrão
      if (
        selectedMech.frame &&
        selectedMech.frameData &&
        options.hasCompendiumFrame?.(String(selectedMech.frame))
      ) {
        delete selectedMech.frameData
      }

      clone.mechs = [selectedMech]
      if (selectedMech.id) {
        clone.favorite_mech = selectedMech.id
      }
    }
  }

  return clone as T
}

/**
 * Aplica um patch pontilhado (ex.: `mechs.0.stats.current.hp`) em um JSON de ficha
 * de forma segura: profundidade limitada, índice de array limitado e proteção contra
 * prototype pollution.
 */
export function applySafePatchToObject(target: any, fieldPath: string, value: unknown): boolean {
  if (!target || typeof target !== 'object' || typeof fieldPath !== 'string') return false
  const parts = fieldPath.split('.').filter(Boolean)
  if (parts.length === 0 || parts.length > MAX_PATCH_DEPTH) return false

  for (const part of parts) {
    if (FORBIDDEN_KEYS.has(part)) return false
  }

  let cursor: any = target
  for (let i = 0; i < parts.length - 1; i++) {
    const key = parts[i]
    const nextKey = parts[i + 1]
    const nextIsIndex = /^\d+$/.test(nextKey)

    if (Array.isArray(cursor)) {
      const idx = Number(key)
      if (!Number.isInteger(idx) || idx < 0 || idx > MAX_ARRAY_INDEX) return false
      if (cursor[idx] == null || typeof cursor[idx] !== 'object') {
        cursor[idx] = nextIsIndex ? [] : {}
      }
      cursor = cursor[idx]
    } else {
      if (cursor[key] == null || typeof cursor[key] !== 'object') {
        cursor[key] = nextIsIndex ? [] : {}
      }
      cursor = cursor[key]
    }
  }

  const lastKey = parts[parts.length - 1]
  if (Array.isArray(cursor)) {
    const idx = Number(lastKey)
    if (!Number.isInteger(idx) || idx < 0 || idx > MAX_ARRAY_INDEX) return false
    cursor[idx] = value
    return true
  }

  cursor[lastKey] = value
  return true
}
