import { describe, it, expect } from 'vitest'
import type { TableActionItem } from '@/types/table-actions'
import { filterPublicChatActions, isChatActionVisible } from './tableChatTransport'

describe('tableChatTransport', () => {
  const publicAction: TableActionItem = {
    id: 'a1',
    timestamp: 1000,
    senderId: 'p1',
    senderName: 'Piloto 1',
    category: 'chat',
    title: 'Olá mesa',
  }

  const gmWhisper: TableActionItem = {
    id: 'w1',
    timestamp: 1001,
    senderId: 'p1',
    senderName: 'Piloto 1',
    category: 'chat',
    title: 'Plano secreto',
    isWhisper: true,
    whisperTo: ['GM'],
    whisperLabel: 'GM',
  }

  it('filtra visibilidade de sussurros corretamente entre remetente, GM e outros jogadores', () => {
    expect(isChatActionVisible(publicAction, 'p2', 'PLAYER')).toBe(true)

    // Remetente vê seu próprio sussurro
    expect(isChatActionVisible(gmWhisper, 'p1', 'PLAYER')).toBe(true)
    // GM vê sussurro destinado a 'GM'
    expect(isChatActionVisible(gmWhisper, 'gm-id', 'GM')).toBe(true)
    // Outro jogador NÃO vê o sussurro
    expect(isChatActionVisible(gmWhisper, 'p2', 'PLAYER')).toBe(false)
  })

  it('remove sussurros ao filtrar ações públicas para persistência na cena', () => {
    const publicOnly = filterPublicChatActions([publicAction, gmWhisper])
    expect(publicOnly).toEqual([publicAction])
  })
})
