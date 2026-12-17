import { defineStore } from 'pinia'
import { toRaw } from 'vue'
import type { TableActionItem, ActionCategory, DiceRollDetail } from '@/types/table-actions'
import { resolveActionCategory } from '@/types/table-actions'
import { obrBridge } from '@/services/obrBridge'
import { obrPlayerId, obrRole } from '@/services/obrRuntime'
import { parseChatCommand } from '@/services/chatCommands'
import {
  TableChatTransport,
  isChatActionVisible,
  saveSceneChatHistory,
} from '@/services/tableChatTransport'
import localforage from 'localforage'
import OBR from '@owlbear-rodeo/sdk'
import Tag, { type ITagData } from '@/classes/Tag'
import { CompendiumStore } from '@/features/compendium/store'

const LEGACY_LOCAL_STORAGE_KEY = 'compcon_table_actions_history'
export const tableActionsStorage = localforage.createInstance({
  name: 'COMPCON Persistent',
  storeName: 'table_actions',
  driver: [localforage.INDEXEDDB, localforage.LOCALSTORAGE],
})

let memoryActionBackup: TableActionItem[] = []
let chatTransport: TableChatTransport | null = null
let actionOpenUnsub: (() => void) | null = null

function resolveStorageKey(): string {
  try {
    if (OBR.isAvailable && OBR.room.id) {
      return `${LEGACY_LOCAL_STORAGE_KEY}_${OBR.room.id}`
    }
  } catch {
    // ignore
  }
  return LEGACY_LOCAL_STORAGE_KEY
}

function localStorageWorks(): boolean {
  try {
    if (typeof window === 'undefined' || !window.localStorage) return false
    const probe = '__cc_action_probe__'
    window.localStorage.setItem(probe, '1')
    const ok = window.localStorage.getItem(probe) === '1'
    window.localStorage.removeItem(probe)
    return ok
  } catch {
    return false
  }
}

async function loadPersistedActions(): Promise<TableActionItem[]> {
  const key = resolveStorageKey()

  // 1. IndexedDB via localforage (escopado por sala, com fallback para chave legada)
  try {
    const data = await tableActionsStorage.getItem<TableActionItem[]>(key)
    if (Array.isArray(data) && data.length > 0) {
      return data.map(toPlainAction)
    }
    if (key !== LEGACY_LOCAL_STORAGE_KEY) {
      const legacy = await tableActionsStorage.getItem<TableActionItem[]>(LEGACY_LOCAL_STORAGE_KEY)
      if (Array.isArray(legacy) && legacy.length > 0) {
        return legacy.map(toPlainAction)
      }
    }
  } catch (err) {
    console.warn('[TableActionStore] IndexedDB indisponível ou inacessível; acionando fallback.', err)
  }

  // 2. Fallback: LocalStorage nativo
  if (localStorageWorks()) {
    try {
      const raw = window.localStorage.getItem(key) || window.localStorage.getItem(LEGACY_LOCAL_STORAGE_KEY)
      if (raw) {
        const parsed = JSON.parse(raw)
        if (Array.isArray(parsed) && parsed.length > 0) {
          return parsed.map(toPlainAction)
        }
      }
    } catch (err) {
      console.warn('[TableActionStore] LocalStorage falhou na leitura:', err)
    }
  }

  // 3. Fallback: Memória volátil
  return memoryActionBackup
}

async function savePersistedActions(actions: TableActionItem[]): Promise<void> {
  const key = resolveStorageKey()
  const plain = actions.slice(-150).map(toPlainAction)
  memoryActionBackup = plain

  let persisted = false

  try {
    await tableActionsStorage.setItem(key, plain)
    persisted = true
  } catch (err) {
    console.warn('[TableActionStore] IndexedDB falhou na escrita; acionando fallback para LocalStorage.', err)
  }

  if (!persisted && localStorageWorks()) {
    try {
      window.localStorage.setItem(key, JSON.stringify(plain.slice(-60)))
      persisted = true
    } catch (err) {
      console.warn('[TableActionStore] LocalStorage também falhou na escrita:', err)
    }
  }

  if (!persisted) {
    console.info('[TableActionStore] Histórico operando em memória volátil (dados serão perdidos no reload).')
  }
}

async function removePersistedActions(): Promise<void> {
  const key = resolveStorageKey()
  memoryActionBackup = []
  try {
    await tableActionsStorage.removeItem(key)
    if (key !== LEGACY_LOCAL_STORAGE_KEY) {
      await tableActionsStorage.removeItem(LEGACY_LOCAL_STORAGE_KEY)
    }
  } catch {
    // ignore
  }
  if (localStorageWorks()) {
    try {
      window.localStorage.removeItem(key)
      window.localStorage.removeItem(LEGACY_LOCAL_STORAGE_KEY)
    } catch {
      // ignore
    }
  }
}

let saveSceneDebounceTimer: ReturnType<typeof setTimeout> | null = null

function tagLabel(tag: ITagData): string {
  try {
    const known = CompendiumStore().TagData.some(t => t.id === tag.id || (t as any).ID === tag.id)
    if (known) {
      const [resolved] = Tag.Deserialize([tag])
      if (resolved) return resolved.GetName()
    }
  } catch {
    return tag.id
  }
  return tag.id
}

function toPlainAction(action: any): TableActionItem {
  if (!action || typeof action !== 'object') {
    return {
      id: `act_${Date.now()}`,
      timestamp: Date.now(),
      senderName: '',
      category: 'chat',
      title: '',
    }
  }

  try {
    const raw = toRaw(action)
    return JSON.parse(JSON.stringify(raw))
  } catch {
    const raw = toRaw(action) || {}
    let plainRoll: any = undefined
    if (raw.roll) {
      try {
        plainRoll = JSON.parse(JSON.stringify(toRaw(raw.roll)))
      } catch {
        plainRoll = {
          total: Number(raw.roll.total || 0),
          formula: typeof raw.roll.formula === 'string' ? raw.roll.formula : undefined,
          breakdown: typeof raw.roll.breakdown === 'string' ? raw.roll.breakdown : undefined,
          isCrit: Boolean(raw.roll.isCrit),
        }
      }
    }

    return {
      id: String(raw.id || `act_${Date.now()}`),
      timestamp: Number(raw.timestamp || Date.now()),
      senderId: typeof raw.senderId === 'string' ? raw.senderId : undefined,
      senderName: String(raw.senderName || ''),
      actorType: raw.actorType,
      category: resolveActionCategory(raw.category, raw.id),
      title: String(raw.title || ''),
      detail: typeof raw.detail === 'string' ? raw.detail : (raw.detail ? String(raw.detail) : undefined),
      targetName: typeof raw.targetName === 'string' ? raw.targetName : undefined,
      roll: plainRoll,
      tags: Array.isArray(raw.tags) ? raw.tags.map((t: any) => String(t?.name || t?.title || t || '')) : undefined,
      isWhisper: Boolean(raw.isWhisper) || undefined,
      whisperTo: Array.isArray(raw.whisperTo) ? raw.whisperTo.map(String) : undefined,
      whisperLabel: typeof raw.whisperLabel === 'string' ? raw.whisperLabel : undefined,
    }
  }
}

export const useTableActionStore = defineStore('tableActions', {
  state: () => ({
    actions: [] as TableActionItem[],
    isDrawerOpen: false,
    isPinned: false,
    unreadCount: 0,
    filterCategory: 'all' as string,
    filterActor: 'all' as string,
    searchQuery: '' as string,
    hasInitialized: false,
    activeActorName: '' as string,
    activeActorType: 'pilot' as 'pilot' | 'npc' | 'gm',
  }),

  getters: {
    /**
     * Feed do chat em ordem cronológica invertida: a ação mais recente vem primeiro.
     */
    recentActions: (state): TableActionItem[] => {
      return state.actions
        .map((item, index) => ({ item, index }))
        .sort((a, b) => b.item.timestamp - a.item.timestamp || b.index - a.index)
        .map(entry => entry.item)
    },

    filteredActions(): TableActionItem[] {
      let list = this.recentActions

      if (this.filterCategory && this.filterCategory !== 'all') {
        if (this.filterCategory === 'roll') {
          list = list.filter(item => item.category === 'roll' || item.category === 'damage')
        } else if (this.filterCategory === 'whisper') {
          list = list.filter(item => Boolean(item.isWhisper))
        } else {
          list = list.filter(item => item.category === this.filterCategory)
        }
      }

      if (this.filterActor && this.filterActor !== 'all') {
        list = list.filter(item => item.senderName === this.filterActor)
      }

      if (this.searchQuery && this.searchQuery.trim().length > 0) {
        const q = this.searchQuery.toLowerCase().trim()
        list = list.filter(
          item =>
            item.title.toLowerCase().includes(q) ||
            (item.detail && item.detail.toLowerCase().includes(q)) ||
            item.senderName.toLowerCase().includes(q) ||
            (item.targetName && item.targetName.toLowerCase().includes(q))
        )
      }

      return list
    },

    actorsList: (state): string[] => {
      const set = new Set<string>()
      for (const a of state.actions) {
        if (a.senderName) set.add(a.senderName)
      }
      return Array.from(set)
    },
  },

  actions: {
    async init() {
      if (this.hasInitialized) return
      this.hasInitialized = true

      // 1. Carrega histórico local (escopado por sala no IndexedDB)
      try {
        const local = await loadPersistedActions()
        if (Array.isArray(local) && local.length > 0) {
          this.actions = local
        }
      } catch (e) {
        console.warn('[TableActionStore] Erro ao carregar histórico local:', e)
      }

      // 2. Inicia transporte 100% nativo do Owlbear (OBR.broadcast + BroadcastChannel local + cena)
      if (!chatTransport) {
        chatTransport = new TableChatTransport({
          onAction: (action) => this.receiveIncomingAction(action),
          onSyncBatch: (batch) => this.mergeActions(batch),
          onClear: () => {
            this.actions = []
            this.unreadCount = 0
            void removePersistedActions()
          },
          getLocalActions: () => this.actions,
          getRole: () => (obrRole.value === 'GM' ? 'GM' : 'PLAYER'),
          getPlayerId: () => obrPlayerId.value || '',
        })
      }

      const startTransport = async () => {
        chatTransport?.start()
        try {
          await chatTransport?.hydrateFromScene()
          await chatTransport?.requestCatchUp()
        } catch (e) {
          console.warn('[TableActionStore] Erro ao sincronizar histórico da mesa:', e)
        }

        if (OBR.isAvailable && !actionOpenUnsub) {
          try {
            actionOpenUnsub = OBR.action.onOpenChange((isOpen) => {
              if (isOpen) {
                this.markAsRead()
              }
            })
          } catch {
            // ignore
          }
        }
      }

      if (OBR.isAvailable && !obrBridge.getIsReady()) {
        OBR.onReady(() => {
          void startTransport()
        })
      } else {
        void startTransport()
      }

      // 3. Compatibilidade com eventos legados disparados pelo obrBridge
      window.addEventListener('compcon-table-action', (event: Event) => {
        const customEvt = event as CustomEvent<TableActionItem>
        if (customEvt.detail && customEvt.detail.id) {
          this.receiveIncomingAction(customEvt.detail)
        }
      })

      window.addEventListener('compcon-table-actions-synced', (event: Event) => {
        const customEvt = event as CustomEvent<TableActionItem[]>
        if (Array.isArray(customEvt.detail)) {
          this.mergeActions(customEvt.detail)
        }
      })

      window.addEventListener('compcon-combat-roll', (event: Event) => {
        const customEvt = event as CustomEvent<any>
        const d = customEvt.detail
        if (!d) return

        const rollAction: TableActionItem = {
          id: d.id || `roll_${Date.now()}_${Math.random().toString(36).slice(2, 6)}`,
          timestamp: d.timestamp || Date.now(),
          senderName: d.senderName || 'Jogador',
          category: 'roll',
          title: d.title || 'Rolagem de Combate',
          detail: d.detail || '',
          roll: d.rollResult !== undefined ? { total: Number(d.rollResult) } : undefined,
        }
        this.receiveIncomingAction(rollAction)
      })
    },

    markAsRead() {
      this.unreadCount = 0
    },

    openDrawer() {
      this.isDrawerOpen = true
      this.markAsRead()
    },

    closeDrawer() {
      this.isDrawerOpen = false
    },

    toggleDrawer() {
      this.isDrawerOpen = !this.isDrawerOpen
      if (this.isDrawerOpen) {
        this.markAsRead()
      }
    },

    receiveIncomingAction(action: TableActionItem) {
      if (!action || !action.id) return
      const visible = isChatActionVisible(
        action,
        obrPlayerId.value || '',
        obrRole.value === 'GM' ? 'GM' : 'PLAYER'
      )
      if (!visible) return

      const exists = this.actions.some(a => a.id === action.id)
      if (exists) return

      const plainAction = toPlainAction(action)
      this.actions.push(plainAction)
      if (this.actions.length > 200) {
        this.actions.shift()
      }

      this.unreadCount++
      void this.syncActionBadgeIfClosed()

      void this.persistLocal()
      // GM (escritor único) persiste novas mensagens públicas recebidas na cena sob debounce
      if (obrRole.value === 'GM' && !plainAction.isWhisper) {
        this.scheduleSceneSave()
      }
    },

    async syncActionBadgeIfClosed() {
      if (!OBR.isAvailable) return
      try {
        const isOpen = await OBR.action.isOpen().catch(() => false)
        if (isOpen) {
          this.markAsRead()
        }
      } catch {
        // ignore
      }
    },

    mergeActions(incoming: TableActionItem[]) {
      if (!Array.isArray(incoming)) return

      if (incoming.length === 0 && this.actions.length > 0) {
        this.actions = []
        void this.persistLocal()
        return
      }

      const currentIds = new Set(this.actions.map(a => a.id))
      let hasNew = false
      const playerId = obrPlayerId.value || ''
      const role: 'GM' | 'PLAYER' = obrRole.value === 'GM' ? 'GM' : 'PLAYER'

      for (const item of incoming) {
        if (item && item.id && !currentIds.has(item.id) && isChatActionVisible(item, playerId, role)) {
          this.actions.push(toPlainAction(item))
          currentIds.add(item.id)
          hasNew = true
        }
      }

      if (hasNew) {
        this.actions.sort((a, b) => a.timestamp - b.timestamp)
        if (this.actions.length > 200) {
          this.actions = this.actions.slice(-200)
        }
        void this.persistLocal()
      }
    },

    async postAction(actionData: Omit<TableActionItem, 'id' | 'timestamp'>): Promise<TableActionItem> {
      const newAction: TableActionItem = toPlainAction({
        ...actionData,
        senderId: actionData.senderId || obrPlayerId.value || undefined,
        id: `act_${Date.now()}_${Math.random().toString(36).slice(2, 7)}`,
        timestamp: Date.now(),
      })

      this.actions.push(newAction)
      if (this.actions.length > 200) {
        this.actions.shift()
      }

      await this.persistLocal()

      // 1. Transmite em tempo real pelo transporte dedicado do chat (OBR.broadcast + BroadcastChannel local)
      if (chatTransport) {
        await chatTransport.sendAction(newAction)
      } else {
        await obrBridge.broadcastTableAction(newAction)
      }

      // 2. GM (escritor único) agenda persistência compactada na cena (25 MB)
      if (!newAction.isWhisper && obrRole.value === 'GM') {
        this.scheduleSceneSave()
      }

      return newAction
    },

    /**
     * Envia uma mensagem livre de chat ou executa comandos `/r`, `/w gm`, `/clear`.
     */
    async postChat(text: string, senderName?: string, actorType?: 'pilot' | 'npc' | 'gm'): Promise<void> {
      const name = senderName || this.activeActorName || 'Piloto'
      const type = actorType || this.activeActorType || 'pilot'
      const parsed = parseChatCommand(text)

      if (parsed.kind === 'clear') {
        await this.clearHistory()
        return
      }

      if (parsed.kind === 'whisper') {
        await this.postAction({
          senderName: name,
          actorType: type,
          category: 'chat',
          title: parsed.text,
          isWhisper: true,
          whisperTo: [parsed.target],
          whisperLabel: parsed.targetLabel,
        })
        return
      }

      if (parsed.kind === 'roll') {
        await this.postAction({
          senderName: name,
          actorType: type,
          category: 'roll',
          title: parsed.label || `Rolagem (${parsed.formula})`,
          detail: parsed.roll.breakdown,
          roll: parsed.roll,
        })
        return
      }

      if (!parsed.text) return
      await this.postAction({
        senderName: name,
        actorType: type,
        category: 'chat',
        title: parsed.text,
      })
    },

    async broadcastCombatAction(params: {
      actorName: string
      actionName: string
      actionType?: ActionCategory | string
      actionId?: string
      detail?: string
      targetName?: string
      roll?: DiceRollDetail
      tags?: ITagData[]
    }): Promise<void> {
      let category: ActionCategory = resolveActionCategory(params.actionType, params.actionId)
      if (params.actionName === 'Suportar' || params.actionName === 'Brace') {
        category = 'reaction'
      }
      const title = `${params.actionName}`

      await this.postAction({
        senderName: params.actorName,
        category,
        title,
        detail: params.detail,
        targetName: params.targetName,
        roll: params.roll,
        tags: params.tags?.map(tagLabel),
      })
    },

    async persistLocal() {
      try {
        await savePersistedActions(this.actions)
      } catch (e) {
        console.warn('[TableActionStore] Falha ao persistir ações:', e)
      }
    },

    scheduleSceneSave() {
      if (saveSceneDebounceTimer) {
        clearTimeout(saveSceneDebounceTimer)
      }
      saveSceneDebounceTimer = setTimeout(() => {
        saveSceneDebounceTimer = null
        void saveSceneChatHistory(
          this.actions.map(toPlainAction),
          obrRole.value === 'GM' ? 'GM' : 'PLAYER'
        )
      }, 1500)
    },

    scheduleRoomSave() {
      this.scheduleSceneSave()
    },

    async clearHistory() {
      this.actions = []
      this.markAsRead()
      await removePersistedActions()
      if (obrRole.value === 'GM') {
        await saveSceneChatHistory([], 'GM')
        if (chatTransport) {
          await chatTransport.sendClear()
        }
      }
    },
  },
})
