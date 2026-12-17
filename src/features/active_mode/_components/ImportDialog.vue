<template>
  <v-dialog v-model="isOpen" max-width="650px" persistent>
    <v-card class="bg-grey-darken-4 border-accent">
      <v-card-title class="d-flex justify-space-between align-center text-h6 text-accent pa-4 border-b border-grey-darken-3">
        <div class="d-flex align-center ga-2">
          <v-icon icon="mdi-file-import-outline" color="accent" />
          <span>Importar Piloto, NPC ou Encontro</span>
        </div>
        <v-btn icon="mdi-close" variant="text" size="small" @click="close" />
      </v-card-title>

      <v-card-text class="pa-4">
        <v-tabs v-model="activeTab" color="accent" grow class="mb-4">
          <v-tab value="sharecode" prepend-icon="mdi-link-variant">ShareCode</v-tab>
          <v-tab value="json" prepend-icon="mdi-code-json">JSON</v-tab>
        </v-tabs>

        <v-window v-model="activeTab">
          <!-- ShareCode Tab -->
          <v-window-item value="sharecode">
            <div class="text-caption text-grey mb-3">
              Cole abaixo o ShareCode gerado pelo COMP/CON (ex: <code>a1b2-c3d4-e5f6</code>) ou o link completo do piloto, NPC ou encontro:
            </div>
            <v-text-field
              v-model="shareCodeInput"
              label="ShareCode ou URL do COMP/CON"
              placeholder="ex: 1234-abcd-5678"
              variant="outlined"
              density="comfortable"
              prepend-inner-icon="mdi-cloud-download-outline"
              clearable
              :error-messages="errorMessage"
              @keyup.enter="handleShareCodeImport"
            />
            <v-btn
              color="accent"
              block
              size="large"
              :loading="isLoading"
              :disabled="!shareCodeInput?.trim()"
              prepend-icon="mdi-download"
              class="mt-2"
              @click="handleShareCodeImport"
            >
              Baixar e Importar via ShareCode
            </v-btn>
          </v-window-item>

          <!-- JSON Tab -->
          <v-window-item value="json">
            <div class="text-caption text-grey mb-3">
              Selecione um arquivo <code>.json</code> exportado do COMP/CON ou cole o conteúdo JSON diretamente abaixo:
            </div>

            <!-- File Upload -->
            <v-file-input
              v-model="fileInput"
              label="Selecionar Arquivo .json"
              accept=".json,application/json"
              variant="outlined"
              density="compact"
              prepend-icon="mdi-paperclip"
              show-size
              clearable
              class="mb-3"
              @change="handleFileUpload"
            />

            <div class="text-caption text-grey mb-1">Ou cole o JSON aqui:</div>
            <v-textarea
              v-model="jsonTextInput"
              rows="6"
              variant="outlined"
              density="compact"
              placeholder='{ "itemType": "Encounter", ... } ou { "callsign": "SPECTER", ... }'
              clearable
              :error-messages="errorMessage"
            />

            <v-btn
              color="accent"
              block
              size="large"
              :loading="isLoading"
              :disabled="!jsonTextInput?.trim() && !fileInput"
              prepend-icon="mdi-file-document-check-outline"
              class="mt-2"
              @click="handleJsonImport"
            >
              Processar e Criar no Active Mode
            </v-btn>
          </v-window-item>
        </v-window>
      </v-card-text>

      <v-card-actions class="pa-4 pt-0 justify-end">
        <v-btn color="grey" variant="text" @click="close">Cancelar</v-btn>
      </v-card-actions>
    </v-card>
  </v-dialog>
</template>

<script setup lang="ts">
import { ref, watch } from 'vue'
import { useRouter } from 'vue-router'
import { PilotStore, PilotSheetStore, NpcStore, EncounterStore } from '@/stores'
import { Pilot } from '@/classes/pilot/Pilot'
import { Unit } from '@/classes/npc/unit/Unit'
import { Doodad } from '@/classes/npc/doodad/Doodad'
import { Eidolon } from '@/classes/npc/eidolon/Eidolon'
import PilotSheet from '@/features/pilot_management/store/PilotSheet'
import { loadEncounterFromJsonOrSharecode } from '@/util/encounterLoader'
import { trackerSyncService } from '@/services/trackerSync'
import { notify } from '@/util/notify.js'

const props = withDefaults(defineProps<{
  modelValue: boolean
  redirect?: boolean
}>(), {
  redirect: true,
})

const emit = defineEmits<{
  (e: 'update:modelValue', value: boolean): void
  (e: 'imported', payload: { type: 'pilot' | 'npc' | 'encounter'; id: string; sheetId?: string }): void
}>()

const router = useRouter()
const isOpen = ref(false)
const activeTab = ref('sharecode')
const shareCodeInput = ref('')
const jsonTextInput = ref('')
const fileInput = ref<File | null>(null)
const isLoading = ref(false)
const errorMessage = ref('')

watch(() => props.modelValue, (val) => {
  isOpen.value = val
  if (val) {
    errorMessage.value = ''
    shareCodeInput.value = ''
    jsonTextInput.value = ''
    fileInput.value = null
  }
})

function close() {
  isOpen.value = false
  emit('update:modelValue', false)
}

function handleFileUpload(e: Event) {
  const target = e.target as HTMLInputElement
  if (target.files && target.files.length > 0) {
    const file = target.files[0]
    const reader = new FileReader()
    reader.onload = (event) => {
      if (event.target?.result) {
        jsonTextInput.value = event.target.result as string
      }
    }
    reader.readAsText(file)
  }
}

async function handleShareCodeImport() {
  if (!shareCodeInput.value.trim()) return
  isLoading.value = true
  errorMessage.value = ''

  try {
    // Limpa a URL caso o usuário cole o link completo (piloto, NPC ou encontro)
    let code = shareCodeInput.value.trim()
    const linkMatch = code.match(/\/link\/[^/]+\/([^/?#]+)/i)
    if (linkMatch?.[1]) {
      code = linkMatch[1]
    }
    code = code.replace(/[^a-zA-Z0-9]/g, '').toUpperCase()

    let jsonPayload: any = null

    // Chama o Proxy Backend local/integrado do dev server
    try {
      const response = await fetch(`/api/share/${code}`)
      if (response.ok) {
        const text = await response.text()
        try {
          jsonPayload = JSON.parse(text)
        } catch {
          // Não é JSON
        }
      }
    } catch (fetchErr) {
      console.warn(`Fetch via proxy /api/share/${code} falhou:`, fetchErr)
    }

    if (!jsonPayload || jsonPayload.error) {
      throw new Error(
        jsonPayload?.error ||
        'Não foi possível encontrar este ShareCode na nuvem do COMP/CON. Certifique-se de que o código está correto e sincronizado na nuvem, ou utilize a aba "JSON" ao lado.'
      )
    }

    await processImportPayload(jsonPayload)
  } catch (err: any) {
    console.error('Erro ao importar por ShareCode:', err)
    errorMessage.value = err.message || 'Erro ao consultar ShareCode.'
  } finally {
    isLoading.value = false
  }
}

async function handleJsonImport() {
  if (!jsonTextInput.value.trim()) return
  isLoading.value = true
  errorMessage.value = ''

  try {
    const parsed = JSON.parse(jsonTextInput.value.trim())
    await processImportPayload(parsed)
  } catch (err: any) {
    console.error('Erro ao importar JSON:', err)
    errorMessage.value = 'Formato JSON inválido ou incompatível.'
  } finally {
    isLoading.value = false
  }
}

async function processImportPayload(data: any) {
  // Se os dados vierem encapsulados no payload de nuvem
  const payload = data.data || data.payload || data

  // 0. Tenta tratar como Encontro do COMP/CON (itemType === 'Encounter' ou combatants + sitrep/environment)
  const isEncounterPayload =
    String(payload?.itemType || '').toLowerCase() === 'encounter' ||
    (Array.isArray(payload?.combatants) &&
      (payload?.sitrep !== undefined || payload?.environment !== undefined))

  if (isEncounterPayload) {
    const result = await loadEncounterFromJsonOrSharecode(JSON.stringify(payload), {
      navigate: false,
    })

    const encStore = EncounterStore()
    if (
      result.encounter &&
      !encStore.Encounters.some((e: any) => e?.ID === result.encounter.ID)
    ) {
      await encStore.AddEncounter(result.encounter).catch(() => {})
    }

    trackerSyncService.publish(result.instance, null, true)
    if (typeof window !== 'undefined') {
      window.dispatchEvent(new CustomEvent('compcon-encounters-reloaded'))
    }

    emit('imported', { type: 'encounter', id: result.instance.ID })
    close()
    const combatantsCount = result.instance.Combatants?.length ?? 0
    notify({
      type: 'success',
      text: `Encontro "${result.encounter.Name || 'Sem nome'}" importado com sucesso! (${combatantsCount} combatente(s))`,
    })
    if (props.redirect) {
      router.push('/table-chat?tab=tracker')
    }
    return
  }

  // 1. Tenta tratar como PilotSheet (Ficha exportada do Active Mode)
  if (payload.combatant && (payload.combatant.actor || payload.combatant.id)) {
    try {
      const sheet = PilotSheet.Deserialize(payload)
      await PilotSheetStore().ImportPilotSheet(sheet)
      const actor: any = sheet.Combatant?.actor
      let targetId = sheet.ID
      if (actor) {
        const pilotStore = PilotStore()
        targetId = actor.ID || actor.id || sheet.ID
        const existingIdx = pilotStore.Pilots.findIndex((p: any) => (p.ID || p.id) === targetId)
        if (existingIdx === -1 && actor.Callsign) {
          await pilotStore.AddPilot(actor as Pilot)
        }
      }
      emit('imported', { type: 'pilot', id: targetId, sheetId: sheet.ID })
      close()
      notify({ type: 'success', text: `Ficha ${sheet.Name || ''} importada com sucesso!` })
      if (props.redirect) {
        router.push(`/active-mode/pilot-runner/${sheet.ID}`)
      }
      return
    } catch (e) {
      console.log('Não é um PilotSheet válido...', e)
    }
  }

  // 2. Tenta tratar como NPC / Unidade (antes de Piloto quando trouxer discriminador de NPC)
  const isExplicitNpc =
    Boolean(payload.npcType || payload.npcClass || payload.NpcClass || payload.class?.id) ||
    (Array.isArray(payload.features) && !payload.callsign && !payload.mechs)

  if (isExplicitNpc) {
    try {
      const npcType = String(payload.npcType || 'unit').toLowerCase()
      const npc =
        npcType === 'doodad'
          ? Doodad.Deserialize(payload)
          : npcType === 'eidolon'
            ? Eidolon.Deserialize(payload)
            : Unit.Deserialize(payload)
      await NpcStore().AddNpc(npc)
      const unitId = npc.ID || (npc as any).id

      emit('imported', { type: 'npc', id: unitId })
      close()
      notify({ type: 'success', text: `NPC ${npc.Name || ''} importado com sucesso!` })
      if (props.redirect) {
        router.push('/active-mode/npcs')
      }
      return
    } catch (e) {
      console.log('Não é um NPC válido...', e)
    }
  }

  // 3. Tenta tratar como Piloto do COMP/CON
  if (payload.callsign || payload.mechs || payload.ID || payload.id) {
    try {
      const pilot = Pilot.Deserialize(payload)
      if (pilot.Mechs && pilot.Mechs.length > 0 && !pilot.ActiveMech) {
        pilot.ActiveMech = pilot.FavoriteMech || pilot.Mechs[0]
      }
      await PilotStore().AddPilot(pilot)
      await PilotSheetStore().AddPilotSheet(pilot)
      const sheetId = PilotSheetStore().CurrentActiveID
      const pilotId = pilot.ID || (pilot as any).id

      emit('imported', { type: 'pilot', id: pilotId, sheetId })
      close()
      notify({ type: 'success', text: `Ficha de ${pilot.Callsign || pilot.Name} importada com sucesso!` })
      if (props.redirect) {
        router.push(`/active-mode/pilot-runner/${sheetId}`)
      }
      return
    } catch (e) {
      console.log('Não é um piloto válido...', e)
    }
  }

  throw new Error('O JSON/ShareCode fornecido não contém uma Ficha de Piloto, NPC ou Encontro válida do COMP/CON.')
}
</script>
