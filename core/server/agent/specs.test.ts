import { expect, test } from 'bun:test'
import { modelFor, specFor } from './specs'

const models = ['claude-agent/claude-opus-5-5', 'claude-agent/haiku', 'claude-agent/opus', 'cloudflare/x/deepseek-v4', 'openai/gpt-6', 'opencode/big-pickle', 'vercel/deepseek/deepseek-v4']

test('short names find opencode\'s models', () => {
    const cases: [string, string | undefined][] = [
        ['claude', 'claude-agent/opus'], ['claude/haiku', 'claude-agent/haiku'], ['claude/claude-opus-5.5', 'claude-agent/claude-opus-5-5'],
        ['claude/opus-latest', 'claude-agent/opus'], ['codex', 'openai/gpt-6'], ['openai/gpt-6', 'openai/gpt-6'], ['codex/gpt-5', undefined],
        ['vercel/deepseek/deepseek-v4', 'vercel/deepseek/deepseek-v4'], ['opencode/vercel/deepseek/deepseek-v4', 'vercel/deepseek/deepseek-v4'],
        ['opencode/deepseek-v4', 'vercel/deepseek/deepseek-v4'], ['opencode/big-pickle', 'opencode/big-pickle'], ['opencode', ''],
    ]
    for (const [spec, model] of cases) expect([spec, modelFor(spec, models)]).toEqual([spec, model])
    expect(models.map(specFor).slice(1, 5)).toEqual(['claude/haiku', 'claude/opus', 'cloudflare/x/deepseek-v4', 'codex/gpt-6'])
})
