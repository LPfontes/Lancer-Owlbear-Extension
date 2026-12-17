import { describe, it, expect } from 'vitest'
import { evaluateRollExpression, parseChatCommand } from './chatCommands'

describe('chatCommands', () => {
  it('avalia rolagens padrão e modificadores de Accuracy/Difficulty do Lancer', () => {
    // rng determinístico: 0.9 -> d20=19, d6=6
    const fixedRng = () => 0.9
    const res = evaluateRollExpression('1d20 + 2 + 1acc', fixedRng)
    expect(res).not.toBeNull()
    expect(res!.roll.total).toBe(19 + 2 + 6)
    expect(res!.roll.isCrit).toBe(true)
    expect(res!.roll.accuracy).toBe(1)
    expect(res!.roll.breakdown).toContain('Acc')
  })

  it('interpreta /r com comentário, /w gm, /gm e /clear', () => {
    const cmdRoll = parseChatCommand('/r 1d20+1 # Ataque de Rifle', () => 0.5)
    expect(cmdRoll.kind).toBe('roll')
    if (cmdRoll.kind === 'roll') {
      expect(cmdRoll.label).toBe('Ataque de Rifle')
      expect(cmdRoll.roll.total).toBe(12)
    }

    const cmdWhisper = parseChatCommand('/w gm Posso hackear o terminal?')
    expect(cmdWhisper).toEqual({
      kind: 'whisper',
      target: 'GM',
      targetLabel: 'GM',
      text: 'Posso hackear o terminal?',
    })

    const cmdGm = parseChatCommand('/gm Mensagem secreta')
    expect(cmdGm.kind).toBe('whisper')

    expect(parseChatCommand('/clear')).toEqual({ kind: 'clear' })
    expect(parseChatCommand('Olá pilotos')).toEqual({ kind: 'chat', text: 'Olá pilotos' })
  })

  it('retorna mensagem normal se /r tiver sintaxe inválida', () => {
    expect(parseChatCommand('/r texto invalido')).toEqual({
      kind: 'chat',
      text: '/r texto invalido',
    })
  })
})
