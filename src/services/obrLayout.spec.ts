import { describe, it, expect } from 'vitest'
import {
  ACTION_POPOVER_HEIGHT,
  ACTION_POPOVER_WIDTH,
  BAR_HEIGHT,
  BAR_LEFT,
  BAR_TOP,
  BAR_WIDTH,
  MOBILE_BAR_HEIGHT,
  MOBILE_BAR_LEFT,
  MOBILE_BAR_TOP,
  MOBILE_BAR_TOP_LANDSCAPE,
  MOBILE_BAR_WIDTH,
  MOBILE_VIEWPORT_BREAKPOINT,
  MOBILE_WINDOW_WIDTH_MAX,
  OBR_MOBILE_SAFE_MARGIN,
  OBR_SAFE_MARGIN,
  VIEWPORT_FALLBACK,
  WINDOW_HEIGHT_MIN,
  WINDOW_HEIGHT_VIEWPORT_RATIO,
  WINDOW_WIDTH_MAX,
  WINDOW_WIDTH_MIN,
  actionPopoverSize,
  clampSheetPosition,
  defaultSheetPosition,
  getSafeMargins,
  isMobileViewport,
  minimizedBarGeometry,
  pickViewportSize,
  sheetWindowHeight,
  sheetWindowWidth,
} from './obrLayout'

describe('pickViewportSize', () => {
  it('prefere o viewport do Owlbear e ignora medidas inválidas', () => {
    expect(
      pickViewportSize({
        obr: { width: 1600, height: 900 },
        inner: { width: 800, height: 600 },
        screen: { width: 2560, height: 1440 },
      })
    ).toEqual({ screenW: 1600, screenH: 900 })

    // Resposta ruim do SDK (0/NaN) não pode virar o tamanho da janela
    expect(
      pickViewportSize({
        obr: { width: 0, height: NaN },
        inner: { width: 1024, height: 768 },
      })
    ).toEqual({ screenW: 1024, screenH: 768 })
  })

  it('cai para a janela do navegador e depois para o monitor', () => {
    expect(pickViewportSize({ screen: { width: 3840, height: 2160 } })).toEqual({
      screenW: 3840,
      screenH: 2160,
    })

    expect(pickViewportSize({})).toEqual({
      screenW: VIEWPORT_FALLBACK.width,
      screenH: VIEWPORT_FALLBACK.height,
    })
  })
})

describe('sheetWindowWidth', () => {
  it('acompanha a largura real do viewport entre o piso e o teto', () => {
    expect(sheetWindowWidth(1920)).toBe(614) // 32%
    expect(sheetWindowWidth(1280)).toBe(WINDOW_WIDTH_MIN) // 410 arredondado cairia abaixo do piso
    expect(sheetWindowWidth(3840)).toBe(WINDOW_WIDTH_MAX)
    expect(sheetWindowWidth(0)).toBe(WINDOW_WIDTH_MIN)
  })
})

describe('sheetWindowHeight', () => {
  it('ocupa o espaço livre real entre o topo e a dock', () => {
    const vp = 1080
    const expected = vp - OBR_SAFE_MARGIN.TOP_RIGHT - OBR_SAFE_MARGIN.BOTTOM
    expect(sheetWindowHeight(vp)).toBe(expected)
    // O teto de 92% do viewport entra quando sobra muito espaço
    expect(sheetWindowHeight(2400)).toBe(Math.round(2400 * WINDOW_HEIGHT_VIEWPORT_RATIO))
  })

  it('nunca encolhe abaixo do piso, mesmo em viewport baixo', () => {
    expect(sheetWindowHeight(500)).toBe(WINDOW_HEIGHT_MIN)
    expect(sheetWindowHeight(0)).toBe(WINDOW_HEIGHT_MIN)
  })

  it('respeita o topo informado', () => {
    const vp = 1000
    expect(sheetWindowHeight(vp, 100)).toBe(vp - 100 - OBR_SAFE_MARGIN.BOTTOM)
  })
})

describe('clampSheetPosition', () => {
  const viewport = { width: 1920, height: 1080 }

  it('reencaixa nas margens uma posição salva com a largura antiga', () => {
    const width = sheetWindowWidth(viewport.width) // 614, antes eram 500 fixos
    const savedLeft = viewport.width - 500 - OBR_SAFE_MARGIN.RIGHT // posição gravada com 500

    const clamped = clampSheetPosition(
      { left: savedLeft, top: 16 },
      { width, height: 900 },
      viewport
    )

    expect(clamped.left).toBe(viewport.width - width - OBR_SAFE_MARGIN.RIGHT)
    expect(clamped.left + width + OBR_SAFE_MARGIN.RIGHT).toBeLessThanOrEqual(viewport.width)
  })

  it('usa o topo folgado quando a janela fica no lado esquerdo', () => {
    expect(clampSheetPosition({ left: 0, top: 0 }, { width: 500, height: 700 }, viewport)).toEqual({
      left: OBR_SAFE_MARGIN.LEFT,
      top: OBR_SAFE_MARGIN.TOP_LEFT,
    })
  })

  it('não deixa a janela passar da dock inferior', () => {
    const height = sheetWindowHeight(viewport.height)
    const clamped = clampSheetPosition({ left: 900, top: 9999 }, { width: 500, height }, viewport)

    expect(clamped.top + height).toBeLessThanOrEqual(viewport.height)
  })
})

describe('regras mobile de geometria da janela', () => {
  it('detecta viewports mobile por largura estreita ou altura curta em paisagem', () => {
    expect(isMobileViewport(390, 844)).toBe(true)
    expect(isMobileViewport(MOBILE_VIEWPORT_BREAKPOINT, 1024)).toBe(true)
    expect(isMobileViewport(844, 390)).toBe(true) // celular deitado
    expect(isMobileViewport(1280, 720)).toBe(false)
    expect(isMobileViewport(1920, 1080)).toBe(false)
    expect(isMobileViewport(1280, 500)).toBe(false)
  })

  it('usa margens compactas em mobile retrato e ainda menores em paisagem curta', () => {
    expect(getSafeMargins({ width: 390, height: 844 })).toEqual({
      left: OBR_MOBILE_SAFE_MARGIN.LEFT,
      right: OBR_MOBILE_SAFE_MARGIN.RIGHT,
      topLeft: OBR_MOBILE_SAFE_MARGIN.TOP,
      topRight: OBR_MOBILE_SAFE_MARGIN.TOP,
      bottom: OBR_MOBILE_SAFE_MARGIN.BOTTOM,
      topDefault: OBR_MOBILE_SAFE_MARGIN.TOP,
    })

    expect(getSafeMargins({ width: 844, height: 390 })).toEqual({
      left: OBR_MOBILE_SAFE_MARGIN.LEFT,
      right: OBR_MOBILE_SAFE_MARGIN.RIGHT,
      topLeft: OBR_MOBILE_SAFE_MARGIN.TOP_LANDSCAPE,
      topRight: OBR_MOBILE_SAFE_MARGIN.TOP_LANDSCAPE,
      bottom: OBR_MOBILE_SAFE_MARGIN.BOTTOM_LANDSCAPE,
      topDefault: OBR_MOBILE_SAFE_MARGIN.TOP_LANDSCAPE,
    })
  })

  it('adapta largura mobile para preencher celulares sem estourar e limitar em tablets/paisagem', () => {
    expect(sheetWindowWidth(360, 800)).toBe(360 - OBR_MOBILE_SAFE_MARGIN.LEFT - OBR_MOBILE_SAFE_MARGIN.RIGHT)
    expect(sheetWindowWidth(390, 844)).toBe(390 - OBR_MOBILE_SAFE_MARGIN.LEFT - OBR_MOBILE_SAFE_MARGIN.RIGHT)
    expect(sheetWindowWidth(240, 480)).toBe(240 - OBR_MOBILE_SAFE_MARGIN.LEFT - OBR_MOBILE_SAFE_MARGIN.RIGHT)
    expect(sheetWindowWidth(768, 1024)).toBe(MOBILE_WINDOW_WIDTH_MAX)
    expect(sheetWindowWidth(844, 390)).toBe(MOBILE_WINDOW_WIDTH_MAX)
  })

  it('adapta altura mobile em retrato e paisagem sem vazar do viewport', () => {
    const portraitH = sheetWindowHeight(844, undefined, 390)
    expect(portraitH).toBe(844 - OBR_MOBILE_SAFE_MARGIN.TOP - OBR_MOBILE_SAFE_MARGIN.BOTTOM)
    expect(OBR_MOBILE_SAFE_MARGIN.TOP + portraitH).toBeLessThanOrEqual(844)

    const landscapeH = sheetWindowHeight(390, undefined, 844)
    expect(landscapeH).toBe(390 - OBR_MOBILE_SAFE_MARGIN.TOP_LANDSCAPE - OBR_MOBILE_SAFE_MARGIN.BOTTOM_LANDSCAPE)
    expect(OBR_MOBILE_SAFE_MARGIN.TOP_LANDSCAPE + landscapeH).toBeLessThanOrEqual(390)

    const tinyH = sheetWindowHeight(320, undefined, 568)
    expect(tinyH).toBe(320 - OBR_MOBILE_SAFE_MARGIN.TOP_LANDSCAPE - OBR_MOBILE_SAFE_MARGIN.BOTTOM_LANDSCAPE)
    expect(OBR_MOBILE_SAFE_MARGIN.TOP_LANDSCAPE + tinyH).toBeLessThanOrEqual(320)
  })

  it('posiciona e reencaixa posições salvas do desktop dentro das margens mobile', () => {
    const phone = { width: 390, height: 844 }
    const width = sheetWindowWidth(phone.width, phone.height)
    const height = sheetWindowHeight(phone.height, undefined, phone.width)

    expect(defaultSheetPosition({ width, height }, phone)).toEqual({
      left: OBR_MOBILE_SAFE_MARGIN.LEFT,
      top: OBR_MOBILE_SAFE_MARGIN.TOP,
    })

    // Posição salva em desktop (ex.: left=1200, top=400) é trazida para dentro da tela do celular
    const clamped = clampSheetPosition({ left: 1200, top: 400 }, { width, height }, phone)
    expect(clamped).toEqual({
      left: OBR_MOBILE_SAFE_MARGIN.LEFT,
      top: OBR_MOBILE_SAFE_MARGIN.TOP,
    })
    expect(clamped.left + width + OBR_MOBILE_SAFE_MARGIN.RIGHT).toBeLessThanOrEqual(phone.width)
    expect(clamped.top + height + OBR_MOBILE_SAFE_MARGIN.BOTTOM).toBeLessThanOrEqual(phone.height)
  })

  it('calcula geometria da barra minimizada para desktop e mobile sem sair da tela', () => {
    expect(minimizedBarGeometry({ width: 1920, height: 1080 })).toEqual({
      left: BAR_LEFT,
      top: BAR_TOP,
      width: BAR_WIDTH,
      height: BAR_HEIGHT,
    })

    expect(minimizedBarGeometry({ width: 390, height: 844 })).toEqual({
      left: MOBILE_BAR_LEFT,
      top: MOBILE_BAR_TOP,
      width: MOBILE_BAR_WIDTH,
      height: MOBILE_BAR_HEIGHT,
    })

    const landscapeBar = minimizedBarGeometry({ width: 844, height: 390 }, 999)
    expect(landscapeBar.left).toBe(MOBILE_BAR_LEFT)
    expect(landscapeBar.width).toBe(MOBILE_BAR_WIDTH)
    expect(landscapeBar.height).toBe(MOBILE_BAR_HEIGHT)
    expect(landscapeBar.top).toBeGreaterThanOrEqual(MOBILE_BAR_TOP_LANDSCAPE)
    expect(landscapeBar.top + landscapeBar.height).toBeLessThanOrEqual(390)
  })

  it('ajusta o tamanho do popover OBR.action (Chat) no mobile respeitando a barra lateral direita', () => {
    expect(actionPopoverSize({ width: 1920, height: 1080 })).toEqual({
      width: ACTION_POPOVER_WIDTH,
      height: ACTION_POPOVER_HEIGHT,
    })

    // Celular 384×827: 384 - 8 (esq) - 64 (barra direita) = 312px de largura
    expect(actionPopoverSize({ width: 384, height: 827 })).toEqual({
      width: 312,
      height: ACTION_POPOVER_HEIGHT,
    })

    // Celular deitado 844×390: altura reduz para caber entre topo (12) e dock (56)
    expect(actionPopoverSize({ width: 844, height: 390 })).toEqual({
      width: ACTION_POPOVER_WIDTH,
      height: 390 - OBR_MOBILE_SAFE_MARGIN.TOP_LANDSCAPE - OBR_MOBILE_SAFE_MARGIN.BOTTOM_LANDSCAPE,
    })
  })
})
