import { describe, it, expect, vi, beforeEach, afterEach } from 'vitest'
import OBR from '@owlbear-rodeo/sdk'
import {
  SHEET_REQUEST_BROADCAST_CHANNEL,
  extractMatchingPilotFromRawRecord,
  sheetRequestChannel,
  type SheetRequestWirePacket,
} from './sheetRequestChannel'
import { stripOversizedDataUrls } from './obrSyncCodec'

describe('sheetRequestChannel', () => {
  beforeEach(() => {
    vi.restoreAllMocks()
    sheetRequestChannel.stop()
    sheetRequestChannel.setLocalSheetResolver(null)
  })

  afterEach(() => {
    sheetRequestChannel.stop()
    sheetRequestChannel.setLocalSheetResolver(null)
  })

  it('transmite SHEET_REQUEST no canal dedicado e remonta a ficha enviada pelo jogador em chunks', async () => {
    const sentPackets: SheetRequestWirePacket[] = []
    let registeredHandler: ((event: { data: unknown }) => void) | null = null

    vi.spyOn(OBR, 'isAvailable', 'get').mockReturnValue(true)
    vi.spyOn(OBR.broadcast, 'onMessage').mockImplementation((channel, cb) => {
      if (channel === SHEET_REQUEST_BROADCAST_CHANNEL) {
        registeredHandler = cb as any
      }
      return () => {}
    })
    vi.spyOn(OBR.broadcast, 'sendMessage').mockImplementation(async (channel, data) => {
      if (channel !== SHEET_REQUEST_BROADCAST_CHANNEL) return
      const packet = data as SheetRequestWirePacket
      sentPackets.push(packet)

      // Simula o navegador do JOGADOR recebendo o SHEET_REQUEST com outro senderTabId
      if (packet.kind === 'SHEET_REQUEST') {
        const fakePlayerSheet = {
          id: 'pilot-remote-1',
          callsign: 'VANGUARD',
          notes: 'Payload grande para testar compressão e fatiamento. '.repeat(60),
        }
        sheetRequestChannel.setLocalSheetResolver(async (id) =>
          id === 'pilot-remote-1' ? fakePlayerSheet : null
        )
        // Simula recepção em outro cliente trocando o senderTabId
        await sheetRequestChannel.handleWirePacket({
          ...packet,
          senderTabId: 'remote-gm-tab',
        })
      }

      // Simula o navegador do MESTRE recebendo os chunks da resposta
      if (packet.kind === 'SHEET_RESPONSE_CHUNK' && registeredHandler) {
        registeredHandler({
          data: {
            ...packet,
            senderTabId: 'remote-player-tab',
          },
        })
      }
    })

    sheetRequestChannel.start()
    const received = await sheetRequestChannel.requestSheet('pilot-remote-1', {
      sheetType: 'pilot',
      timeoutMs: 2000,
    })

    expect(received).not.toBeNull()
    expect(received.callsign).toBe('VANGUARD')
    expect(sentPackets.some((p) => p.kind === 'SHEET_REQUEST')).toBe(true)
    expect(sentPackets.some((p) => p.kind === 'SHEET_RESPONSE_CHUNK')).toBe(true)
  })

  it('retorna null após timeout quando nenhum jogador responde com a ficha', async () => {
    vi.spyOn(OBR, 'isAvailable', 'get').mockReturnValue(true)
    vi.spyOn(OBR.broadcast, 'onMessage').mockReturnValue(() => {})
    vi.spyOn(OBR.broadcast, 'sendMessage').mockResolvedValue(undefined)

    sheetRequestChannel.start()
    const received = await sheetRequestChannel.requestSheet('pilot-inexistente', {
      sheetType: 'pilot',
      timeoutMs: 40,
    })

    expect(received).toBeNull()
  })

  it('resolve registros de pilot_sheets pelo combatant.id e remove data URLs gigantes antes do broadcast', () => {
    const record = {
      id: 'sheet-container-1',
      combatant: {
        id: 'pilot-abc',
        actor: {
          id: 'pilot-abc',
          callsign: 'SPECTER',
          portrait: 'data:image/png;base64,' + 'A'.repeat(12_000),
          cloud_portrait: 'https://example.com/avatar.png',
        },
      },
    }

    const extracted = extractMatchingPilotFromRawRecord(record, 'PILOT-ABC')
    expect(extracted).not.toBeNull()
    expect(extracted.callsign).toBe('SPECTER')

    const compact = stripOversizedDataUrls(extracted)
    expect(compact.portrait).toBe('')
    expect(compact.cloud_portrait).toBe('https://example.com/avatar.png')
  })
})
