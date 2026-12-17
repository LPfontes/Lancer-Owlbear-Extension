import './polyfill'
import OBR from '@owlbear-rodeo/sdk'
import { sheetRequestChannel } from '@/services/sheetRequestChannel'
import { resolveSheetFromLocalDb } from '@/services/localSheetDbLookup'
import {
  TableChatTransport,
  setObrActionUnreadBadge,
} from '@/services/tableChatTransport'
import { preloadMainWindowHidden } from '@/services/mainWindow'

/**
 * Página de background leve (`background_url` no `manifest.json`).
 *
 * O Owlbear Rodeo carrega este iframe silenciosamente para TODOS os clientes assim
 * que entram na sala — mesmo que nunca tenham clicado no ícone da extensão.
 *
 * Responsabilidades:
 * 1. Responder a pedidos `SHEET_REQUEST` do Mestre lendo direto do IndexedDB local
 *    (`COMPCON Persistent`), permitindo vincular tokens ao Combat Tracker mesmo com
 *    a janela da ficha do jogador fechada.
 * 2. Ser o escritor único do badge de mensagens não lidas do `OBR.action`.
 * 3. Pré-aquecer os assets de `index.html` e `launcher.html` e pré-carregar oculto
 *    o iframe principal da ficha.
 */

let playerId = ''
let playerRole: 'GM' | 'PLAYER' = 'PLAYER'
let unreadCount = 0

const chatTransport = new TableChatTransport({
  onAction: async () => {
    if (!OBR.isAvailable) return
    const isOpen = await OBR.action.isOpen().catch(() => false)
    if (!isOpen) {
      unreadCount++
      await setObrActionUnreadBadge(unreadCount)
    }
  },
  onSyncBatch: () => {},
  onClear: () => {
    unreadCount = 0
    void setObrActionUnreadBadge(0)
  },
  getLocalActions: () => [],
  getRole: () => playerRole,
  getPlayerId: () => playerId,
})

async function prewarmDocumentAssets(urls: string[]): Promise<void> {
  if (typeof fetch !== 'function' || typeof window === 'undefined') return
  const origin = window.location.origin

  for (const docUrl of urls) {
    try {
      const res = await fetch(docUrl, { cache: 'force-cache' })
      if (!res.ok) continue
      const html = await res.text()
      const assetRegex = /(?:src|href)=["']([^"']+\.(?:js|mjs|css)(?:\?[^"']*)?)["']/gi
      const seen = new Set<string>()
      let match: RegExpExecArray | null
      while ((match = assetRegex.exec(html)) !== null) {
        const raw = match[1]
        try {
          const resolved = new URL(raw, origin)
          if (resolved.origin !== origin || seen.has(resolved.href)) continue
          seen.add(resolved.href)
          void fetch(resolved.href, { cache: 'force-cache' }).catch(() => {})
        } catch {
          // ignore
        }
      }
    } catch {
      // ignore
    }
  }
}

if (OBR.isAvailable) {
  OBR.onReady(async () => {
    playerRole = (await OBR.player.getRole().catch(() => 'PLAYER')) as 'GM' | 'PLAYER'
    playerId = OBR.player.id || ''

    sheetRequestChannel.setResponsePriorityDelay(250)
    sheetRequestChannel.setLocalSheetResolver(resolveSheetFromLocalDb)
    sheetRequestChannel.start()

    chatTransport.start()
    OBR.action.onOpenChange((isOpen) => {
      if (isOpen) {
        unreadCount = 0
        void setObrActionUnreadBadge(0)
      }
    })

    // Pré-aquece os assets de index.html e launcher.html no cache HTTP e pré-carrega
    // o iframe principal da ficha oculto (0×0) para menus, trackers e abertura instantânea.
    void prewarmDocumentAssets(['/index.html', '/launcher.html'])
    void preloadMainWindowHidden()

    console.log(`[COMP/CON Background] Pronto (Role: ${playerRole}, PlayerId: ${playerId}).`)
  })
}
