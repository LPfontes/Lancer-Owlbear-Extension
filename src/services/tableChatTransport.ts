import OBR from '@owlbear-rodeo/sdk'
import type { TableActionItem } from '@/types/table-actions'
import { compressJsonPayload, decompressJsonPayload } from './obrSyncCodec'
import { TAB_ID } from './tabId'

/** Canal `OBR.broadcast` dedicado ao Chat e Feed de Ações da Mesa (zero servidor externo). */
export const CHAT_BROADCAST_CHANNEL = 'com.compcon.activemode.chat'

/** Canal `BroadcastChannel` local para sincronizar `OBR.action` Chat ↔ Janela da Ficha no mesmo navegador. */
export const CHAT_LOCAL_CHANNEL_NAME = 'compcon_obr_chat_local'

/** Chave no `OBR.scene.metadata` (25 MB) para histórico persistente compactado (escritor único: GM). */
export const CHAT_SCENE_METADATA_KEY = 'com.compcon.activemode/table_chat_v1'

/** Limite de mensagens públicas gravadas na cena (compactadas em gzip). */
const MAX_SCENE_PERSISTED_ACTIONS = 120

/** Limite de mensagens públicas enviadas no catch-up para quem entrou tarde. */
const MAX_CATCHUP_ACTIONS = 50

export type ChatWireMessage =
  | {
      __ccChatWire: 1
      msgId: string
      senderTabId: string
      type: 'CHAT_ACTION'
      action: TableActionItem
    }
  | {
      __ccChatWire: 1
      msgId: string
      senderTabId: string
      type: 'CHAT_CLEAR'
    }
  | {
      __ccChatWire: 1
      msgId: string
      senderTabId: string
      type: 'CHAT_SYNC_REQUEST'
      requesterId?: string
    }
  | {
      __ccChatWire: 1
      msgId: string
      senderTabId: string
      type: 'CHAT_SYNC_RESPONSE'
      encodedActions: string
    }

/**
 * Verifica se uma ação/mensagem (incluindo sussurros) deve ser exibida para o cliente atual.
 */
export function isChatActionVisible(
  action: TableActionItem,
  currentPlayerId: string,
  currentRole: 'GM' | 'PLAYER'
): boolean {
  if (!action) return false
  if (!action.isWhisper && (!action.whisperTo || action.whisperTo.length === 0)) {
    return true
  }
  if (action.senderId && currentPlayerId && action.senderId === currentPlayerId) {
    return true
  }
  const targets = action.whisperTo || []
  if (currentRole === 'GM' && targets.includes('GM')) {
    return true
  }
  if (currentPlayerId && targets.includes(currentPlayerId)) {
    return true
  }
  return false
}

/**
 * Remove sussurros antes de persistir no metadata público da cena ou responder catch-up.
 */
export function filterPublicChatActions(actions: TableActionItem[]): TableActionItem[] {
  return actions.filter((a) => !a.isWhisper && (!a.whisperTo || a.whisperTo.length === 0))
}

/**
 * Atualiza o badge nativo do ícone da extensão na barra do Owlbear Rodeo (`OBR.action`).
 */
export async function setObrActionUnreadBadge(count: number): Promise<void> {
  if (!OBR.isAvailable) return
  try {
    if (count > 0) {
      const label = count > 99 ? '99+' : String(count)
      await OBR.action.setBadgeBackgroundColor('#E53935').catch(() => {})
      await OBR.action.setBadgeText(label).catch(() => {})
    } else {
      await OBR.action.setBadgeText(undefined).catch(() => {})
    }
  } catch {
    // ignore
  }
}

/**
 * Lê o histórico compactado gravado pelo GM em `OBR.scene.metadata` (25 MB).
 * Nunca lê nem escreve nos 16 kB de `OBR.room.metadata`.
 */
export async function loadSceneChatHistory(): Promise<TableActionItem[]> {
  if (!OBR.isAvailable) return []
  try {
    const ready = await OBR.scene.isReady().catch(() => false)
    if (!ready) return []
    const metadata = await OBR.scene.getMetadata()
    const raw = metadata?.[CHAT_SCENE_METADATA_KEY]
    if (!raw) return []

    const decoded = await decompressJsonPayload<TableActionItem[]>(raw)
    return Array.isArray(decoded) ? decoded : []
  } catch (err) {
    console.warn('[TableChatTransport] Falha ao ler histórico da cena:', err)
    return []
  }
}

/**
 * Persiste o histórico público compactado em `OBR.scene.metadata` (escritor único: GM).
 * Sussurros privados são sempre filtrados antes de gravar.
 */
export async function saveSceneChatHistory(
  actions: TableActionItem[],
  role: 'GM' | 'PLAYER'
): Promise<boolean> {
  if (!OBR.isAvailable || role !== 'GM') return false
  try {
    const ready = await OBR.scene.isReady().catch(() => false)
    if (!ready) return false

    const publicRecent = filterPublicChatActions(actions).slice(-MAX_SCENE_PERSISTED_ACTIONS)
    if (publicRecent.length === 0) {
      await OBR.scene.setMetadata({ [CHAT_SCENE_METADATA_KEY]: undefined })
      return true
    }

    const encoded = await compressJsonPayload(publicRecent)
    await OBR.scene.setMetadata({ [CHAT_SCENE_METADATA_KEY]: encoded })
    return true
  } catch (err) {
    console.warn('[TableChatTransport] Falha ao salvar histórico na cena:', err)
    return false
  }
}

export interface ChatTransportHandlers {
  onAction: (action: TableActionItem) => void
  onSyncBatch: (actions: TableActionItem[]) => void
  onClear: () => void
  getLocalActions: () => TableActionItem[]
  getRole: () => 'GM' | 'PLAYER'
  getPlayerId: () => string
}

/**
 * Transporte leve e reutilizável do Chat da Mesa (100% nativo do Owlbear Rodeo).
 * Usado tanto pela janela principal (`tableActionStore`) quanto pelo popover rápido
 * do `OBR.action` (`launcher.html`).
 */
export class TableChatTransport {
  private handlers: ChatTransportHandlers
  private localChannel: BroadcastChannel | null = null
  private obrUnsub: (() => void) | null = null
  private sceneReadyUnsub: (() => void) | null = null
  private processedIds = new Set<string>()
  private lastCatchUpResponseAt = 0
  private started = false

  constructor(handlers: ChatTransportHandlers) {
    this.handlers = handlers
  }

  public start(): void {
    if (this.started) return
    this.started = true

    if (typeof BroadcastChannel !== 'undefined') {
      try {
        this.localChannel = new BroadcastChannel(CHAT_LOCAL_CHANNEL_NAME)
        this.localChannel.onmessage = (evt: MessageEvent) => {
          void this.handleIncoming(evt.data)
        }
      } catch {
        this.localChannel = null
      }
    }

    if (OBR.isAvailable) {
      try {
        this.obrUnsub = OBR.broadcast.onMessage(CHAT_BROADCAST_CHANNEL, (event) => {
          void this.handleIncoming(event.data)
        })
      } catch (err) {
        console.warn('[TableChatTransport] Falha ao assinar OBR.broadcast do chat:', err)
      }

      try {
        this.sceneReadyUnsub = OBR.scene.onReadyChange((ready) => {
          if (ready) {
            void this.hydrateFromScene()
          }
        })
      } catch {
        // ignore
      }
    }
  }

  public stop(): void {
    this.started = false
    if (this.obrUnsub) {
      this.obrUnsub()
      this.obrUnsub = null
    }
    if (this.sceneReadyUnsub) {
      this.sceneReadyUnsub()
      this.sceneReadyUnsub = null
    }
    if (this.localChannel) {
      try {
        this.localChannel.close()
      } catch {
        // ignore
      }
      this.localChannel = null
    }
  }

  public async hydrateFromScene(): Promise<TableActionItem[]> {
    const actions = await loadSceneChatHistory()
    if (actions.length > 0) {
      this.handlers.onSyncBatch(actions)
    }
    return actions
  }

  public async requestCatchUp(): Promise<void> {
    await this.dispatchWire({
      __ccChatWire: 1,
      msgId: this.nextMsgId(),
      senderTabId: TAB_ID,
      type: 'CHAT_SYNC_REQUEST',
      requesterId: this.handlers.getPlayerId(),
    })
  }

  public async sendAction(action: TableActionItem): Promise<void> {
    await this.dispatchWire({
      __ccChatWire: 1,
      msgId: this.nextMsgId(),
      senderTabId: TAB_ID,
      type: 'CHAT_ACTION',
      action,
    })
  }

  public async sendClear(): Promise<void> {
    await this.dispatchWire({
      __ccChatWire: 1,
      msgId: this.nextMsgId(),
      senderTabId: TAB_ID,
      type: 'CHAT_CLEAR',
    })
  }

  private nextMsgId(): string {
    return `chat_${Date.now()}_${Math.random().toString(36).slice(2, 8)}`
  }

  private async dispatchWire(msg: ChatWireMessage): Promise<void> {
    if (this.localChannel) {
      try {
        this.localChannel.postMessage(msg)
      } catch {
        // ignore
      }
    }

    if (OBR.isAvailable) {
      try {
        await OBR.broadcast.sendMessage(CHAT_BROADCAST_CHANNEL, msg, { destination: 'REMOTE' })
      } catch (err) {
        console.warn('[TableChatTransport] Erro ao transmitir mensagem do chat:', err)
      }
    }
  }

  private async handleIncoming(raw: unknown): Promise<void> {
    if (!raw || typeof raw !== 'object') return
    const msg = raw as Partial<ChatWireMessage>
    if (msg.__ccChatWire !== 1) return
    if (msg.senderTabId && msg.senderTabId === TAB_ID) return

    if (msg.msgId) {
      if (this.processedIds.has(msg.msgId)) return
      this.processedIds.add(msg.msgId)
      if (this.processedIds.size > 300) {
        const first = this.processedIds.values().next().value
        if (first) this.processedIds.delete(first)
      }
    }

    if (msg.type === 'CHAT_ACTION' && msg.action) {
      const visible = isChatActionVisible(
        msg.action,
        this.handlers.getPlayerId(),
        this.handlers.getRole()
      )
      if (visible) {
        this.handlers.onAction(msg.action)
      }
      return
    }

    if (msg.type === 'CHAT_CLEAR') {
      this.handlers.onClear()
      return
    }

    if (msg.type === 'CHAT_SYNC_REQUEST') {
      // Apenas o GM responde ao catch-up (com throttle de 2s)
      if (this.handlers.getRole() !== 'GM') return
      const now = Date.now()
      if (now - this.lastCatchUpResponseAt < 2000) return
      const recentPublic = filterPublicChatActions(this.handlers.getLocalActions()).slice(
        -MAX_CATCHUP_ACTIONS
      )
      if (recentPublic.length === 0) return

      this.lastCatchUpResponseAt = now
      const encodedActions = await compressJsonPayload(recentPublic)
      await this.dispatchWire({
        __ccChatWire: 1,
        msgId: this.nextMsgId(),
        senderTabId: TAB_ID,
        type: 'CHAT_SYNC_RESPONSE',
        encodedActions,
      })
      return
    }

    if (msg.type === 'CHAT_SYNC_RESPONSE' && msg.encodedActions) {
      const batch = await decompressJsonPayload<TableActionItem[]>(msg.encodedActions)
      if (Array.isArray(batch) && batch.length > 0) {
        const visible = batch.filter((a) =>
          isChatActionVisible(a, this.handlers.getPlayerId(), this.handlers.getRole())
        )
        if (visible.length > 0) {
          this.handlers.onSyncBatch(visible)
        }
      }
    }
  }
}
