import type { DiceRollDetail } from '@/types/table-actions'

export type ParsedChatCommand =
  | { kind: 'chat'; text: string }
  | { kind: 'whisper'; target: 'GM' | string; targetLabel: string; text: string }
  | { kind: 'roll'; formula: string; roll: DiceRollDetail; label?: string }
  | { kind: 'clear' }

type RngFn = () => number

function rollDie(sides: number, rng: RngFn): number {
  return Math.floor(rng() * sides) + 1
}

/**
 * Avalia uma expressão de rolagem no formato de mesa/Lancer:
 * - Suporta termos `NdS`, constantes `+N`/`-N` e modificadores de Lancer `+Nacc` / `-Ndiff` / `Nacc` / `Ndiff`.
 * - Limita número de dados (<= 50) e lados (<= 1000) para evitar abuso.
 */
export function evaluateRollExpression(
  rawExpr: string,
  rng: RngFn = Math.random
): { roll: DiceRollDetail; formula: string } | null {
  const cleaned = rawExpr.trim()
  if (!cleaned) return null

  const tokenRegex = /([+-]?)\s*(?:(\d+)d(\d+)|(\d+)\s*(acc|diff)|(\d+))/gi
  let match: RegExpExecArray | null
  let total = 0
  let accuracyNet = 0
  let hasD20 = false
  let matchedAny = false
  const parts: string[] = []
  const formulaParts: string[] = []

  // Valida que só há tokens reconhecidos e espaços
  const stripped = cleaned.replace(tokenRegex, '').trim()
  if (stripped.length > 0) return null

  tokenRegex.lastIndex = 0
  while ((match = tokenRegex.exec(cleaned)) !== null) {
    matchedAny = true
    const signStr = match[1] === '-' ? '-' : '+'
    const sign = signStr === '-' ? -1 : 1
    const prefix = parts.length === 0 ? (sign < 0 ? '-' : '') : ` ${signStr} `
    const fPrefix = formulaParts.length === 0 ? (sign < 0 ? '-' : '') : ` ${signStr} `

    if (match[2] && match[3]) {
      const count = Math.min(50, Math.max(1, Number(match[2])))
      const sides = Math.min(1000, Math.max(2, Number(match[3])))
      const rolls: number[] = []
      let sum = 0
      for (let i = 0; i < count; i++) {
        const val = rollDie(sides, rng)
        rolls.push(val)
        sum += val
      }
      if (sides === 20) hasD20 = true
      total += sign * sum
      parts.push(`${prefix}[${rolls.join(', ')}]`)
      formulaParts.push(`${fPrefix}${count}d${sides}`)
    } else if (match[4] && match[5]) {
      const count = Math.min(20, Math.max(1, Number(match[4])))
      const kind = match[5].toLowerCase()
      const delta = kind === 'acc' ? count * sign : -count * sign
      accuracyNet += delta
      formulaParts.push(`${fPrefix}${count}${kind}`)
    } else if (match[6]) {
      const num = Number(match[6])
      total += sign * num
      parts.push(`${prefix}${num}`)
      formulaParts.push(`${fPrefix}${num}`)
    }
  }

  if (!matchedAny) return null

  if (accuracyNet !== 0) {
    const absAcc = Math.min(20, Math.abs(accuracyNet))
    const accRolls: number[] = []
    for (let i = 0; i < absAcc; i++) {
      accRolls.push(rollDie(6, rng))
    }
    const highest = Math.max(...accRolls)
    const accSign = accuracyNet > 0 ? 1 : -1
    total += accSign * highest
    const label = accuracyNet > 0 ? 'Acc' : 'Diff'
    parts.push(` ${accSign > 0 ? '+' : '-'} ${highest} (${label}: [${accRolls.join(', ')}])`)
  }

  const formula = formulaParts.join('').trim()
  const breakdown = parts.join('').trim()
  const isCrit = hasD20 && total >= 20

  return {
    formula,
    roll: {
      formula,
      total,
      breakdown,
      isCrit,
      accuracy: accuracyNet !== 0 ? accuracyNet : undefined,
    },
  }
}

/**
 * Interpreta uma linha digitada no chat:
 * - `/r <expr> [# comentário]` ou `/roll <expr>` → rolagem (suporta `+1acc`, `-2diff`)
 * - `/gm <msg>` ou `/w gm <msg>` → sussurro privado para o Mestre
 * - `/clear` → limpa o histórico
 * - Qualquer outro texto → mensagem normal de chat
 */
export function parseChatCommand(rawInput: string, rng: RngFn = Math.random): ParsedChatCommand {
  const trimmed = rawInput.trim()
  if (!trimmed) return { kind: 'chat', text: '' }

  if (/^\/clear$/i.test(trimmed)) {
    return { kind: 'clear' }
  }

  const gmWhisper = trimmed.match(/^\/(?:gm|w\s+gm|whisper\s+gm)\s+(.+)$/i)
  if (gmWhisper) {
    return {
      kind: 'whisper',
      target: 'GM',
      targetLabel: 'GM',
      text: gmWhisper[1].trim(),
    }
  }

  const rollMatch = trimmed.match(/^\/(?:r|roll)\s+(.+)$/i)
  if (rollMatch) {
    const rest = rollMatch[1].trim()
    const [exprPart, ...labelParts] = rest.split('#')
    const evaluated = evaluateRollExpression(exprPart, rng)
    if (evaluated) {
      const label = labelParts.join('#').trim() || undefined
      return {
        kind: 'roll',
        formula: evaluated.formula,
        roll: evaluated.roll,
        label,
      }
    }
  }

  return { kind: 'chat', text: trimmed }
}
