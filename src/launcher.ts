import './polyfill'
import OBR from '@owlbear-rodeo/sdk'
import localforage from 'localforage'
import type { TableActionItem } from '@/types/table-actions'
import { openMainWindow } from '@/services/mainWindow'
import { actionPopoverSize, pickViewportSize } from '@/services/obrLayout'
import { parseChatCommand } from '@/services/chatCommands'
import {
  TableChatTransport,
  isChatActionVisible,
  saveSceneChatHistory,
  setObrActionUnreadBadge,
} from '@/services/tableChatTransport'
import { sheetRequestChannel } from '@/services/sheetRequestChannel'
import { resolveSheetFromLocalDb } from '@/services/localSheetDbLookup'

export const OBR_POPOVER_ID = 'com.compcon.activemode.floating'

const LEGACY_LOCAL_STORAGE_KEY = 'compcon_table_actions_history'
const chatStorage = localforage.createInstance({
  name: 'COMPCON Persistent',
  storeName: 'table_actions',
  driver: [localforage.INDEXEDDB, localforage.LOCALSTORAGE],
})

let actions: TableActionItem[] = []
let currentFilter = 'all'
let searchQuery = ''
let playerId = ''
let playerName = 'Piloto'
let playerRole: 'GM' | 'PLAYER' = 'PLAYER'
let saveSceneTimer: ReturnType<typeof setTimeout> | null = null

const feedEl = document.getElementById('chat-feed') as HTMLElement | null
const identityEl = document.getElementById('player-identity') as HTMLElement | null
const clearBtn = document.getElementById('btn-clear-chat') as HTMLButtonElement | null
const openSheetBtn = document.getElementById('btn-open-sheet') as HTMLButtonElement | null
const openTrackerBtn = document.getElementById('btn-open-tracker') as HTMLButtonElement | null
const filterChipsEl = document.getElementById('filter-chips') as HTMLElement | null
const searchInput = document.getElementById('search-input') as HTMLInputElement | null
const chatForm = document.getElementById('chat-form') as HTMLFormElement | null
const chatInput = document.getElementById('chat-input') as HTMLInputElement | null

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

function escapeHtml(text: string): string {
  return String(text ?? '')
    .replace(/&/g, '&amp;')
    .replace(/</g, '&lt;')
    .replace(/>/g, '&gt;')
    .replace(/"/g, '&quot;')
    .replace(/'/g, '&#39;')
}

function stripTags(html: string): string {
  return String(html ?? '').replace(/<[^>]*>/g, ' ').replace(/\s+/g, ' ').trim()
}

function formatTime(ts: number): string {
  if (!ts) return ''
  return new Date(ts).toLocaleTimeString([], { hour: '2-digit', minute: '2-digit' })
}

function categoryLabel(cat: string): string {
  switch (cat) {
    case 'full_action': return 'Ação Completa'
    case 'quick_action': return 'Ação Rápida'
    case 'protocol': return 'Protocolo'
    case 'reaction': return 'Reação'
    case 'free_action': return 'Ação Livre'
    case 'roll': return 'Rolagem'
    case 'damage': return 'Dano'
    case 'status': return 'Status'
    case 'chat':
    default: return 'Chat'
  }
}

async function persistLocal(): Promise<void> {
  const key = resolveStorageKey()
  const slice = actions.slice(-150)
  try {
    await chatStorage.setItem(key, JSON.parse(JSON.stringify(slice)))
  } catch {
    // ignore
  }
}

async function loadLocal(): Promise<TableActionItem[]> {
  const key = resolveStorageKey()
  try {
    const data = await chatStorage.getItem<TableActionItem[]>(key)
    if (Array.isArray(data) && data.length > 0) return data
    if (key !== LEGACY_LOCAL_STORAGE_KEY) {
      const legacy = await chatStorage.getItem<TableActionItem[]>(LEGACY_LOCAL_STORAGE_KEY)
      if (Array.isArray(legacy) && legacy.length > 0) return legacy
    }
  } catch {
    // ignore
  }
  return []
}

function scheduleSceneSave(): void {
  if (playerRole !== 'GM') return
  if (saveSceneTimer) clearTimeout(saveSceneTimer)
  saveSceneTimer = setTimeout(() => {
    saveSceneTimer = null
    void saveSceneChatHistory(actions, playerRole)
  }, 1500)
}

function mergeBatch(incoming: TableActionItem[]): void {
  const existingIds = new Set(actions.map((a) => a.id))
  let changed = false
  for (const item of incoming) {
    if (!item?.id || existingIds.has(item.id)) continue
    if (!isChatActionVisible(item, playerId, playerRole)) continue
    actions.push(item)
    existingIds.add(item.id)
    changed = true
  }
  if (changed) {
    actions.sort((a, b) => a.timestamp - b.timestamp)
    if (actions.length > 200) actions = actions.slice(-200)
    void persistLocal()
    renderFeed()
  }
}

async function handleIncomingAction(action: TableActionItem): Promise<void> {
  if (!action?.id || actions.some((a) => a.id === action.id)) return
  if (!isChatActionVisible(action, playerId, playerRole)) return

  actions.push(action)
  if (actions.length > 200) actions.shift()
  void persistLocal()
  renderFeed()

  if (playerRole === 'GM' && !action.isWhisper) {
    scheduleSceneSave()
  }
}

function getFilteredActions(): TableActionItem[] {
  const ordered = [...actions].sort((a, b) => a.timestamp - b.timestamp)
  const q = searchQuery.trim().toLowerCase()

  return ordered.filter((item) => {
    if (currentFilter !== 'all') {
      if (currentFilter === 'roll') {
        if (item.category !== 'roll' && item.category !== 'damage') return false
      } else if (currentFilter === 'whisper') {
        if (!item.isWhisper) return false
      } else if (currentFilter === 'full_action') {
        if (
          item.category !== 'full_action' &&
          item.category !== 'quick_action' &&
          item.category !== 'reaction' &&
          item.category !== 'protocol' &&
          item.category !== 'free_action'
        ) {
          return false
        }
      } else if (item.category !== currentFilter) {
        return false
      }
    }

    if (q) {
      const hay = `${item.senderName} ${item.title} ${item.detail || ''} ${item.targetName || ''}`.toLowerCase()
      if (!hay.includes(q)) return false
    }
    return true
  })
}

function renderFeed(): void {
  if (!feedEl) return
  const list = getFilteredActions()

  if (list.length === 0) {
    feedEl.innerHTML =
      '<div class="empty">Nenhuma ação ou mensagem encontrada.<br/>Dica: use <code>/r 1d20+2 +1acc</code> ou <code>/w gm ...</code></div>'
    return
  }

  feedEl.innerHTML = list
    .map((item) => {
      const whisperPill = item.isWhisper
        ? `<span class="whisper-pill">Privado${item.whisperLabel ? ` → ${escapeHtml(item.whisperLabel)}` : ''}</span>`
        : ''
      const targetHtml = item.targetName
        ? `<div class="card-target">Alvo: <strong>${escapeHtml(item.targetName)}</strong></div>`
        : ''
      const detailText = item.detail ? stripTags(item.detail) : ''
      const detailHtml = detailText
        ? `<div class="card-detail">${escapeHtml(detailText)}</div>`
        : ''
      const rollHtml = item.roll
        ? `<div class="roll-box">
             <span class="roll-formula">${escapeHtml(item.roll.formula || 'Resultado')}</span>
             <span class="roll-total ${item.roll.isCrit ? 'crit' : ''}">${escapeHtml(String(item.roll.total))}${item.roll.isCrit ? ' CRIT!' : ''}</span>
           </div>`
        : ''
      const tagsHtml =
        item.tags && item.tags.length
          ? `<div class="tags">${item.tags.map((t) => `<span class="tag">${escapeHtml(t)}</span>`).join('')}</div>`
          : ''

      return `<article class="card cat-${escapeHtml(item.category)}${item.isWhisper ? ' whisper' : ''}">
        <div class="card-head">
          <span class="sender">${escapeHtml(item.senderName || 'Jogador')}</span>
          <span class="meta">${whisperPill}<span>${escapeHtml(categoryLabel(item.category))}</span><span>${escapeHtml(formatTime(item.timestamp))}</span></span>
        </div>
        <div class="card-title">${escapeHtml(item.title)}</div>
        ${targetHtml}
        ${detailHtml}
        ${rollHtml}
        ${tagsHtml}
      </article>`
    })
    .join('')

  feedEl.scrollTop = feedEl.scrollHeight
}

const transport = new TableChatTransport({
  onAction: (action) => void handleIncomingAction(action),
  onSyncBatch: (batch) => mergeBatch(batch),
  onClear: () => {
    actions = []
    void persistLocal()
    renderFeed()
  },
  getLocalActions: () => actions,
  getRole: () => playerRole,
  getPlayerId: () => playerId,
})

async function sendText(raw: string): Promise<void> {
  const parsed = parseChatCommand(raw)
  if (parsed.kind === 'clear') {
    await clearChat()
    return
  }

  let newAction: TableActionItem | null = null
  const base = {
    id: `act_${Date.now()}_${Math.random().toString(36).slice(2, 7)}`,
    timestamp: Date.now(),
    senderId: playerId || undefined,
    senderName: playerName,
    actorType: (playerRole === 'GM' ? 'gm' : 'pilot') as 'gm' | 'pilot',
  }

  if (parsed.kind === 'whisper') {
    newAction = {
      ...base,
      category: 'chat',
      title: parsed.text,
      isWhisper: true,
      whisperTo: [parsed.target],
      whisperLabel: parsed.targetLabel,
    }
  } else if (parsed.kind === 'roll') {
    newAction = {
      ...base,
      category: 'roll',
      title: parsed.label || `Rolagem (${parsed.formula})`,
      detail: parsed.roll.breakdown,
      roll: parsed.roll,
    }
  } else if (parsed.text) {
    newAction = {
      ...base,
      category: 'chat',
      title: parsed.text,
    }
  }

  if (!newAction) return

  actions.push(newAction)
  if (actions.length > 200) actions.shift()
  void persistLocal()
  renderFeed()
  await transport.sendAction(newAction)

  if (playerRole === 'GM' && !newAction.isWhisper) {
    scheduleSceneSave()
  }
}

async function clearChat(): Promise<void> {
  actions = []
  await setObrActionUnreadBadge(0)
  await persistLocal()
  renderFeed()
  if (playerRole === 'GM') {
    await saveSceneChatHistory([], 'GM')
    await transport.sendClear()
  }
}

function bindUi(): void {
  openSheetBtn?.addEventListener('click', () => {
    void openMainWindow({ restoreIfHidden: true })
  })

  openTrackerBtn?.addEventListener('click', () => {
    void openMainWindow({ restoreIfHidden: true, targetRoute: '/table-chat?tab=tracker' })
  })

  clearBtn?.addEventListener('click', () => {
    if (confirm('Limpar todas as mensagens do chat da mesa?')) {
      void clearChat()
    }
  })

  filterChipsEl?.addEventListener('click', (evt) => {
    const target = (evt.target as HTMLElement)?.closest<HTMLButtonElement>('.chip')
    if (!target) return
    currentFilter = target.dataset.filter || 'all'
    filterChipsEl.querySelectorAll('.chip').forEach((c) => c.classList.remove('active'))
    target.classList.add('active')
    renderFeed()
  })

  searchInput?.addEventListener('input', () => {
    searchQuery = searchInput.value
    renderFeed()
  })

  document.querySelectorAll<HTMLButtonElement>('.quick-btn').forEach((btn) => {
    btn.addEventListener('click', () => {
      if (btn.dataset.quick) {
        void sendText(btn.dataset.quick)
      } else if (btn.dataset.prefill && chatInput) {
        chatInput.value = btn.dataset.prefill
        chatInput.focus()
      }
    })
  })

  chatForm?.addEventListener('submit', (evt) => {
    evt.preventDefault()
    if (!chatInput) return
    const text = chatInput.value.trim()
    if (!text) return
    chatInput.value = ''
    void sendText(text)
  })
}

async function syncActionPopoverSize(): Promise<void> {
  if (!OBR.isAvailable) return
  try {
    const [obrW, obrH] = await Promise.all([
      OBR.viewport.getWidth().catch(() => 0),
      OBR.viewport.getHeight().catch(() => 0),
    ])
    const { screenW, screenH } = pickViewportSize({
      obr: { width: obrW, height: obrH },
      screen:
        typeof window !== 'undefined'
          ? {
              width: window.screen?.availWidth || window.screen?.width,
              height: window.screen?.availHeight || window.screen?.height,
            }
          : undefined,
    })
    const { width, height } = actionPopoverSize({ width: screenW, height: screenH })
    await Promise.all([
      OBR.action.setWidth(width).catch(() => {}),
      OBR.action.setHeight(height).catch(() => {}),
    ])
  } catch {
    // ignore
  }
}

async function bootstrap(): Promise<void> {
  bindUi()

  const initHub = async () => {
    if (OBR.isAvailable) {
      void syncActionPopoverSize()
      playerRole = (await OBR.player.getRole().catch(() => 'PLAYER')) as 'GM' | 'PLAYER'
      playerName = (await OBR.player.getName().catch(() => '')) || (playerRole === 'GM' ? 'Mestre' : 'Piloto')
      playerId = OBR.player.id || ''

      if (identityEl) {
        identityEl.textContent = `${playerName} · ${playerRole === 'GM' ? 'Mestre (Sync OBR)' : 'Jogador (Sync OBR)'}`
      }
      if (clearBtn) {
        clearBtn.style.display = playerRole === 'GM' ? 'inline-block' : 'none'
      }

      // Zera badge quando o popover do OBR.action é aberto (background.ts controla incrementos)
      await setObrActionUnreadBadge(0)
      OBR.action.onOpenChange((isOpen) => {
        if (isOpen) {
          void setObrActionUnreadBadge(0)
          void syncActionPopoverSize()
        }
      })

      const onOrientationChange = () => {
        setTimeout(() => {
          void syncActionPopoverSize()
        }, 150)
      }
      try {
        if (window.screen?.orientation?.addEventListener) {
          window.screen.orientation.addEventListener('change', onOrientationChange)
        } else {
          window.addEventListener('orientationchange', onOrientationChange)
        }
      } catch {
        // ignore
      }
    } else if (identityEl) {
      identityEl.textContent = 'Modo Local (sem Owlbear)'
    }

    const local = await loadLocal()
    if (local.length > 0) {
      mergeBatch(local)
    }

    transport.start()
    sheetRequestChannel.setResponsePriorityDelay(120)
    sheetRequestChannel.setLocalSheetResolver(resolveSheetFromLocalDb)
    sheetRequestChannel.start()
    await transport.hydrateFromScene()
    await transport.requestCatchUp()
    renderFeed()
  }

  if (OBR.isAvailable) {
    OBR.onReady(() => {
      void initHub()
    })
  } else {
    void initHub()
  }
}

void bootstrap()
