<template>
  <div class="table-chat-window fill-height d-flex flex-column bg-grey-darken-4 text-white">
    <!-- Abas de Navegação Superior: Tracker de Combate, Token Trackers e Armazenamento -->
    <div class="d-flex align-center border-b border-grey-darken-3 bg-grey-darken-4 flex-shrink-0">
      <v-tabs
        v-model="currentTab"
        density="compact"
        color="accent"
        bg-color="grey-darken-4"
        class="flex-grow-1"
      >
        <v-tab
          value="tracker"
          class="font-weight-bold"
          style="letter-spacing: 0.5px; font-size: 0.78rem;"
          title="Tracker de Combate"
        >
          <v-icon icon="cc:encounter" size="18" />
          <v-chip
            v-if="encounterRound"
            size="x-small"
            color="accent"
            class="ml-1 px-1 font-weight-bold text-black"
            style="height: 16px; font-size: 9.5px;"
          >
            R{{ encounterRound }}
          </v-chip>
        </v-tab>
        <v-tab
          value="trackers"
          class="font-weight-bold"
          style="letter-spacing: 0.5px; font-size: 0.78rem;"
          :title="t('active.tokenTrackers.tab')"
        >
          <v-icon icon="mdi-shield-sun-outline" size="18" />
        </v-tab>
        <v-tab
          value="storage"
          class="font-weight-bold"
          style="letter-spacing: 0.5px; font-size: 0.78rem;"
          title="Armazenamento & Stores"
        >
          <v-icon icon="mdi-database-outline" size="18" />
        </v-tab>
      </v-tabs>
    </div>

    <!-- Aba 1: Tracker de Combate -->
    <div
      v-show="currentTab === 'tracker'"
      class="flex-grow-1 overflow-hidden flex-column"
      :class="currentTab === 'tracker' ? 'd-flex' : 'd-none'"
    >
      <CombatTrackerTab
        :active-filter="trackerActiveFilter"
        @update:side-filters="trackerSideFilters = $event"
        @update:active-filter="trackerActiveFilter = $event"
      />
    </div>

    <!-- Aba 2: Trackers dos Tokens (PV, Blindagem, Calor, Movimento, Estrutura, Estresse) -->
    <div
      v-show="currentTab === 'trackers'"
      class="flex-grow-1 overflow-y-auto"
    >
      <TokenTrackerPanel v-if="currentTab === 'trackers'" />
    </div>

    <!-- Aba 3: Gerenciador de Armazenamento e Stores -->
    <div
      v-show="currentTab === 'storage'"
      class="flex-grow-1 overflow-hidden flex-column"
      :class="currentTab === 'storage' ? 'd-flex' : 'd-none'"
    >
      <StorageManagerTab v-if="currentTab === 'storage'" />
    </div>
  </div>
</template>

<script setup lang="ts">
import { ref, computed, watch, onMounted } from 'vue'
import { useRoute } from 'vue-router'
import { useI18n } from 'vue-i18n'
import { useTableActionStore } from '@/stores/tableActionStore'
import { EncounterStore } from '@/stores'
import CombatTrackerTab from '@/ui/components/TableActionDrawer/CombatTrackerTab.vue'
import TokenTrackerPanel from '@/ui/components/TokenTrackers/TokenTrackerPanel.vue'
import StorageManagerTab from '@/ui/components/TableActionDrawer/StorageManagerTab.vue'

type TrackerViewTab = 'tracker' | 'trackers' | 'storage'
const VALID_TABS: TrackerViewTab[] = ['tracker', 'trackers', 'storage']

const { t } = useI18n()
const route = useRoute()

const tableActionStore = useTableActionStore()
const encounterStore = EncounterStore()

const initialTab = route.query.tab as TrackerViewTab
const currentTab = ref<TrackerViewTab>(
  initialTab && VALID_TABS.includes(initialTab) ? initialTab : 'tracker'
)

watch(
  () => route.query.tab,
  (newTab) => {
    if (newTab && VALID_TABS.includes(newTab as TrackerViewTab)) {
      currentTab.value = newTab as TrackerViewTab
    }
  }
)

const trackerSideFilters = ref<{ label: string; value: string; count: number }[]>([])
const trackerActiveFilter = ref<'all' | 'enemy' | 'ally' | 'neutral' | 'pending'>('all')

const encounterRound = computed(() => {
  if (encounterStore.CurrentActiveID) {
    const enc = encounterStore.getActiveEncounter(encounterStore.CurrentActiveID)
    if (enc) return enc.Round
  }
  if (encounterStore.ActiveEncounters?.length > 0) {
    return encounterStore.ActiveEncounters[0].Round
  }
  return null
})

onMounted(async () => {
  try {
    await tableActionStore.init()
    await encounterStore.LoadEncounters().catch(() => {})
  } catch (e) {
    console.warn('[TableChatView] Erro ao inicializar store:', e)
  }
})
</script>

<style scoped>
.table-chat-window {
  width: 100%;
  height: 100%;
  min-height: 0;
  flex: 1 1 auto;
  overflow: hidden;
  background: rgba(14, 18, 24, 0.98) !important;
  display: flex;
  flex-direction: column;
}

.table-chat-window > .flex-grow-1 {
  min-height: 0;
}
</style>
