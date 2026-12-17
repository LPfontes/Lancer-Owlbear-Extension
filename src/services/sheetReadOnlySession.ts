import { ref } from 'vue'

/**
 * Sessão de LEITURA da ficha (`pilot-runner?readonly=1`) desta janela.
 *
 * Mantido como `ref` reativo para que `computed(() => isSheetReadOnlySession())`
 * nos painéis reutilizados invalide imediatamente ao sair do modo leitura.
 */
export const sheetReadOnlySession = ref(false)

export function setSheetReadOnlySession(value: boolean): void {
  sheetReadOnlySession.value = !!value
}

export function isSheetReadOnlySession(): boolean {
  return sheetReadOnlySession.value
}
