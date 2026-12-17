/**
 * Geometria da janela da ficha: fonte única das margens e dos tamanhos.
 *
 * Existe porque dois módulos precisam responder "que tamanho e onde fica a
 * janela?" — `windowManager` (posiciona/redimensiona) e `mainWindow` (cria, oculta
 * e reexibe o popover) — e cada um tinha a própria cópia das margens e das
 * dimensões, já divergentes (LEFT 84 × 70, largura 520 × 500, teto de altura
 * 840 × 900, altura padrão 720 × 800). Um módulo sem dependências resolve isso sem
 * criar ciclo de importação (`windowManager` já importa `mainWindow`).
 *
 * Regra de ouro desta geometria: **posição só existe na criação do popover**. O
 * SDK não tem `setPosition`/`getPosition`: `anchorPosition` no `OBR.popover.open`
 * é a única forma de colocar a janela na tela, e um arrasto manual do usuário não
 * pode ser lido de volta pelo app.
 */

/** Id do popover persistente da ficha (`windowManager` e `mainWindow` usam o mesmo). */
export const OBR_POPOVER_ID = 'com.compcon.activemode.floating'

/**
 * Margens de segurança para não sobrepor a interface nativa do Owlbear Rodeo:
 * - LEFT/RIGHT: barra de ferramentas vertical (esquerda) e menu lateral (direita)
 * - TOP_LEFT: barra superior esquerda (logo Home, Players, extensões)
 * - TOP_RIGHT: margem limpa quando a janela está encostada na direita
 * - BOTTOM: dock inferior (tokens/cenas, botão de grid de 1m e extras)
 */
export const OBR_SAFE_MARGIN = {
  LEFT: 70,
  TOP_LEFT: 64,
  TOP_RIGHT: 16,
  BOTTOM: 96,
  RIGHT: 70,
} as const

/**
 * Breakpoint de largura (px) até o qual a geometria usa regras mobile.
 * Cobre celulares em retrato/paisagem e tablets estreitos.
 */
export const MOBILE_VIEWPORT_BREAKPOINT = 768

/**
 * Altura máxima (px) em que um viewport em modo paisagem (ex.: celular deitado
 * 844×390) também ativa as regras mobile para impedir estouro vertical.
 */
export const MOBILE_SHORT_HEIGHT_BREAKPOINT = 460

/**
 * Margens seguras compactas para o layout mobile do Owlbear Rodeo:
 * - LEFT: sem barra lateral esquerda (8px)
 * - RIGHT: barra vertical de ferramentas mobile fica na direita (~64px)
 * - TOP: pílula superior (Home/Players/Layers/Extensões) e botão recolher
 * - BOTTOM: barra inferior (Assets, Cenas, Busca)
 */
export const OBR_MOBILE_SAFE_MARGIN = {
  LEFT: 8,
  RIGHT: 64,
  TOP: 56,
  TOP_LANDSCAPE: 12,
  BOTTOM: 68,
  BOTTOM_LANDSCAPE: 56,
} as const

/** Largura mínima (preferencial) e teto da janela em telas mobile (px). */
export const MOBILE_WINDOW_WIDTH_MIN = 260
export const MOBILE_WINDOW_WIDTH_MAX = 480

/** Dimensões padrão do popover `OBR.action` (Chat da Mesa em `manifest.json`). */
export const ACTION_POPOVER_WIDTH = 380
export const ACTION_POPOVER_HEIGHT = 580
export const ACTION_POPOVER_MIN_WIDTH = 240
export const ACTION_POPOVER_MIN_HEIGHT = 220

/** Altura mínima (preferencial) e teto proporcional da janela em telas mobile. */
export const MOBILE_WINDOW_HEIGHT_MIN = 220
export const MOBILE_WINDOW_HEIGHT_VIEWPORT_RATIO = 0.88

export interface ObrSafeMargins {
  left: number
  right: number
  topLeft: number
  topRight: number
  bottom: number
  topDefault: number
}

/** Topo usado quando a janela é criada sem posição salva (encostada na direita).
 * É mais folgado que `TOP_RIGHT` de propósito: a criação acontece com a interface
 * do Owlbear em estado inicial, quando a barra superior costuma estar expandida.
 */
export const OBR_TOP_DEFAULT = 50

/**
 * Janela cheia: proporcional ao viewport real, nunca um tamanho fixo.
 *
 * Quem limita a janela é o **viewport do Owlbear** (a área do VTT, que é a própria
 * janela do navegador), não o monitor: `window.screen.availWidth` pode ser bem maior
 * que a janela do navegador e, como o SDK não tem `setPosition`, uma largura chutada
 * deixaria a ficha fora da área visível até ser fechada e reaberta.
 */
export const WINDOW_WIDTH_RATIO = 0.32

/** Piso da largura: abaixo disto a ficha deixa de ser utilizável em telas estreitas. */
export const WINDOW_WIDTH_MIN = 420

/** Teto da largura: em telas muito largas uma ficha gigante só afasta o mapa. */
export const WINDOW_WIDTH_MAX = 820

/** Teto da altura, como fração do viewport (o resto fica de mapa visível). */
export const WINDOW_HEIGHT_VIEWPORT_RATIO = 0.92

/**
 * Piso da altura. Num viewport baixo o piso vence o espaço livre — a janela prefere
 * estourar a dock inferior a ficar com poucas linhas visíveis.
 */
export const WINDOW_HEIGHT_MIN = 480

/**
 * Último recurso quando nem o SDK nem o DOM respondem uma medida (SSR, testes sem
 * viewport): é um valor de emergência, não o tamanho esperado da janela.
 */
export const VIEWPORT_FALLBACK = { width: 1280, height: 720 } as const

function clamp(value: number, min: number, max: number): number {
  return Math.min(Math.max(value, min), max)
}

function isUsable(size?: { width?: number; height?: number }): boolean {
  return (
    !!size &&
    typeof size.width === 'number' &&
    typeof size.height === 'number' &&
    Number.isFinite(size.width) &&
    Number.isFinite(size.height) &&
    size.width > 0 &&
    size.height > 0
  )
}

/**
 * Escolhe a medida real da área útil entre as fontes disponíveis, em ordem de
 * confiança: viewport do Owlbear → janela do navegador → monitor.
 *
 * Puro de propósito (a leitura do SDK/DOM fica nos serviços) e sem valores fixos no
 * meio do caminho: um 1920×1080 "chutado" só era substituído se o viewport passasse
 * de 500px, então num viewport estreito a geometria usava um tamanho inventado.
 */
export function pickViewportSize(sources: {
  obr?: { width?: number; height?: number }
  inner?: { width?: number; height?: number }
  screen?: { width?: number; height?: number }
}): { screenW: number; screenH: number } {
  if (isUsable(sources.obr)) return { screenW: sources.obr!.width!, screenH: sources.obr!.height! }
  if (isUsable(sources.inner)) {
    return { screenW: sources.inner!.width!, screenH: sources.inner!.height! }
  }
  if (isUsable(sources.screen)) {
    return { screenW: sources.screen!.width!, screenH: sources.screen!.height! }
  }
  return { screenW: VIEWPORT_FALLBACK.width, screenH: VIEWPORT_FALLBACK.height }
}

/**
 * Indica se a altura corresponde a uma tela muito baixa (ex.: celular em paisagem).
 */
export function isShortMobileHeight(viewportH?: number): boolean {
  return (
    viewportH !== undefined &&
    Number.isFinite(viewportH) &&
    viewportH > 0 &&
    viewportH <= MOBILE_SHORT_HEIGHT_BREAKPOINT
  )
}

/**
 * Indica se o viewport real deve usar regras mobile de geometria da janela.
 * Ativa em larguras até `MOBILE_VIEWPORT_BREAKPOINT` (768px) ou alturas curtas
 * de celular em paisagem (`<= MOBILE_SHORT_HEIGHT_BREAKPOINT`).
 */
export function isMobileViewport(viewportW: number, viewportH?: number): boolean {
  const narrowWidth =
    Number.isFinite(viewportW) && viewportW > 0 && viewportW <= MOBILE_VIEWPORT_BREAKPOINT
  return narrowWidth || isShortMobileHeight(viewportH)
}

/**
 * Retorna as margens seguras adequadas ao viewport (desktop ou mobile retrato/paisagem).
 */
export function getSafeMargins(viewport: { width: number; height?: number }): ObrSafeMargins {
  if (isMobileViewport(viewport.width, viewport.height)) {
    const shortLandscape = isShortMobileHeight(viewport.height)
    const top = shortLandscape ? OBR_MOBILE_SAFE_MARGIN.TOP_LANDSCAPE : OBR_MOBILE_SAFE_MARGIN.TOP
    const bottom = shortLandscape
      ? OBR_MOBILE_SAFE_MARGIN.BOTTOM_LANDSCAPE
      : OBR_MOBILE_SAFE_MARGIN.BOTTOM
    return {
      left: OBR_MOBILE_SAFE_MARGIN.LEFT,
      right: OBR_MOBILE_SAFE_MARGIN.RIGHT,
      topLeft: top,
      topRight: top,
      bottom,
      topDefault: top,
    }
  }

  return {
    left: OBR_SAFE_MARGIN.LEFT,
    right: OBR_SAFE_MARGIN.RIGHT,
    topLeft: OBR_SAFE_MARGIN.TOP_LEFT,
    topRight: OBR_SAFE_MARGIN.TOP_RIGHT,
    bottom: OBR_SAFE_MARGIN.BOTTOM,
    topDefault: OBR_TOP_DEFAULT,
  }
}

/** Largura da janela cheia para um viewport real (px). */
export function sheetWindowWidth(viewportW: number, viewportH?: number): number {
  if (!Number.isFinite(viewportW) || viewportW <= 0) return WINDOW_WIDTH_MIN
  if (isMobileViewport(viewportW, viewportH)) {
    const margins = getSafeMargins({ width: viewportW, height: viewportH })
    const available = Math.max(1, viewportW - margins.left - margins.right)
    const floor = Math.min(MOBILE_WINDOW_WIDTH_MIN, available)
    return Math.round(clamp(available, floor, MOBILE_WINDOW_WIDTH_MAX))
  }
  return Math.round(clamp(viewportW * WINDOW_WIDTH_RATIO, WINDOW_WIDTH_MIN, WINDOW_WIDTH_MAX))
}

/**
 * Mantém a janela dentro das margens seguras do Owlbear.
 *
 * Mesma regra para **criar** (`mainWindow.computeGeometry`) e para **redimensionar**
 * (`windowManager`): sem isto, uma posição salva quando a janela era mais estreita
 * passaria da borda direita assim que a largura proporcional aumentasse.
 */
export function clampSheetPosition(
  pos: { left: number; top: number },
  size: { width: number; height: number },
  viewport: { width: number; height: number }
): { left: number; top: number } {
  const mobile = isMobileViewport(viewport.width, viewport.height)
  const margins = getSafeMargins(viewport)

  const minLeft = margins.left
  const maxLeft = Math.max(minLeft, viewport.width - size.width - margins.right)
  const left = Math.max(minLeft, Math.min(pos.left, maxLeft))

  // No desktop, o lado esquerdo abriga a barra de ferramentas e o logo/jogadores:
  // ali o topo precisa começar abaixo deles. No mobile, o topo seguro é uniforme.
  const minTop = mobile
    ? margins.topLeft
    : left < LEFT_SIDE_THRESHOLD
      ? margins.topLeft
      : margins.topRight
  const maxTop = Math.max(minTop, viewport.height - size.height - margins.bottom)
  const top = Math.max(minTop, Math.min(pos.top, maxTop))

  return { left: Math.round(left), top: Math.round(top) }
}

/**
 * Posição padrão da janela cheia para um viewport real:
 * - Em celulares estreitos, centraliza automaticamente com margens laterais simétricas.
 * - Em tablets, paisagem larga e desktop, ancora na lateral direita.
 */
export function defaultSheetPosition(
  size: { width: number; height: number },
  viewport: { width: number; height: number },
  topDefault?: number
): { left: number; top: number } {
  const margins = getSafeMargins(viewport)
  const rawLeft = Math.max(margins.left, viewport.width - size.width - margins.right)
  const rawTop = topDefault ?? margins.topDefault
  return clampSheetPosition({ left: rawLeft, top: rawTop }, size, viewport)
}

/**
 * Altura da janela cheia para um viewport real: ocupa o espaço livre entre `top` e a
 * dock inferior, sem passar do teto proporcional do viewport.
 */
export function sheetWindowHeight(
  viewportH: number,
  top?: number,
  viewportW?: number
): number {
  const mobile =
    (viewportW !== undefined && isMobileViewport(viewportW, viewportH)) ||
    isShortMobileHeight(viewportH)

  if (!Number.isFinite(viewportH) || viewportH <= 0) {
    return mobile ? MOBILE_WINDOW_HEIGHT_MIN : WINDOW_HEIGHT_MIN
  }

  if (mobile) {
    const margins = getSafeMargins({
      width: viewportW ?? MOBILE_VIEWPORT_BREAKPOINT,
      height: viewportH,
    })
    const effectiveTop = top ?? margins.topDefault
    const free = Math.max(1, viewportH - effectiveTop - margins.bottom)
    const cap = viewportH * MOBILE_WINDOW_HEIGHT_VIEWPORT_RATIO
    const maxAllowed = Math.max(1, viewportH - effectiveTop - 8)
    const target = Math.min(cap, free)
    const floor = Math.min(MOBILE_WINDOW_HEIGHT_MIN, maxAllowed)
    return Math.round(Math.min(maxAllowed, Math.max(floor, target)))
  }

  const effectiveTop = top ?? OBR_SAFE_MARGIN.TOP_RIGHT
  const free = viewportH - effectiveTop - OBR_SAFE_MARGIN.BOTTOM
  const cap = viewportH * WINDOW_HEIGHT_VIEWPORT_RATIO
  return Math.round(Math.max(WINDOW_HEIGHT_MIN, Math.min(cap, free)))
}

/**
 * Dimensões ideais para o popover nativo `OBR.action` (Chat da Mesa / `launcher.html`).
 * No desktop mantém o padrão 380×580 do `manifest.json`; no mobile encolhe para
 * caber entre a margem esquerda, a barra de ferramentas à direita e a dock inferior.
 */
export function actionPopoverSize(viewport: {
  width: number
  height: number
}): { width: number; height: number } {
  if (!isMobileViewport(viewport.width, viewport.height)) {
    return { width: ACTION_POPOVER_WIDTH, height: ACTION_POPOVER_HEIGHT }
  }

  const margins = getSafeMargins(viewport)
  const availableW = Math.max(1, viewport.width - margins.left - margins.right)
  const availableH = Math.max(1, viewport.height - margins.topDefault - margins.bottom)

  const widthFloor = Math.min(ACTION_POPOVER_MIN_WIDTH, availableW)
  const heightFloor = Math.min(ACTION_POPOVER_MIN_HEIGHT, availableH)

  return {
    width: Math.round(clamp(availableW, widthFloor, ACTION_POPOVER_WIDTH)),
    height: Math.round(clamp(availableH, heightFloor, ACTION_POPOVER_HEIGHT)),
  }
}

/**
 * Barra compacta (janela minimizada): 100×48 no left seguro (desktop).
 *
 * O LEFT é a razão de existir destas constantes. Como o SDK não permite mover um
 * popover vivo, o left especial só tem efeito quando o popover é **criado** já
 * minimizado — ver `mainWindow.computeGeometry`. O `BAR_TOP` fica abaixo da barra
 * superior esquerda do Owlbear (o mesmo `TOP_LEFT` acima).
 */
export const BAR_WIDTH = 100
export const BAR_HEIGHT = 48
export const BAR_LEFT = 90
export const BAR_TOP = 64

/** Barra compacta (janela minimizada) em telas mobile. */
export const MOBILE_BAR_WIDTH = 96
export const MOBILE_BAR_HEIGHT = 44
export const MOBILE_BAR_LEFT = 12
export const MOBILE_BAR_TOP = 56
export const MOBILE_BAR_TOP_LANDSCAPE = 12

/**
 * Geometria completa da barra minimizada adaptada ao viewport (desktop ou mobile),
 * sempre clamped dentro da área visível.
 */
export function minimizedBarGeometry(
  viewport: { width: number; height: number },
  savedTop?: number
): { left: number; top: number; width: number; height: number } {
  if (isMobileViewport(viewport.width, viewport.height)) {
    const shortLandscape = isShortMobileHeight(viewport.height)
    const width = Math.min(
      MOBILE_BAR_WIDTH,
      Math.max(64, viewport.width - OBR_MOBILE_SAFE_MARGIN.LEFT * 2)
    )
    const height = MOBILE_BAR_HEIGHT
    const minTop = shortLandscape ? MOBILE_BAR_TOP_LANDSCAPE : MOBILE_BAR_TOP
    const bottomMargin = shortLandscape
      ? OBR_MOBILE_SAFE_MARGIN.BOTTOM_LANDSCAPE
      : OBR_MOBILE_SAFE_MARGIN.BOTTOM
    const maxTop = Math.max(minTop, viewport.height - height - bottomMargin)
    const rawTop = savedTop ?? minTop
    const left = Math.min(
      MOBILE_BAR_LEFT,
      Math.max(0, viewport.width - width - OBR_MOBILE_SAFE_MARGIN.RIGHT)
    )
    return {
      left: Math.round(left),
      top: Math.round(clamp(rawTop, minTop, maxTop)),
      width: Math.round(width),
      height,
    }
  }

  const maxTop = Math.max(BAR_TOP, viewport.height - BAR_HEIGHT - OBR_SAFE_MARGIN.BOTTOM)
  const rawTop = Math.max(BAR_TOP, savedTop ?? OBR_TOP_DEFAULT)
  return {
    left: BAR_LEFT,
    top: Math.round(Math.min(rawTop, maxTop)),
    width: BAR_WIDTH,
    height: BAR_HEIGHT,
  }
}

/**
 * A partir de que `left` a janela é considerada "do lado esquerdo" da tela — onde
 * vivem a barra de ferramentas e o logo/players, exigindo `TOP_LEFT` em vez de
 * `TOP_RIGHT` (ver `windowManager.clampPosition`).
 */
export const LEFT_SIDE_THRESHOLD = 450
