import { expect, mock, test } from 'bun:test'
import * as childProcess from 'node:child_process'
import { mkdir, mkdtemp, rm } from 'node:fs/promises'
import { tmpdir } from 'node:os'
import { dirname, join } from 'node:path'
import { fileURLToPath } from 'node:url'
import { elicit, fiveHour, nearestEffort, start, toolEvents } from './acp'
import { launch, type Launch } from './launch'
import { Chats, toolLine } from './web/chats'
import { Session } from './web/session'
import type { Io, msgIn, Question } from './proto'
import type { CreateElicitationRequest } from '@agentclientprotocol/sdk'

const form: CreateElicitationRequest = {
    mode: 'form', sessionId: 'test', message: 'choose the settings',
    requestedSchema: {
        type: 'object', required: ['choice', 'many', 'enabled', 'count'],
        properties: {
            choice: { type: 'string', title: 'which color?', description: 'color', oneOf: [{ const: 'violet', title: 'violet label' }] },
            many: { type: 'array', items: { anyOf: [{ const: 'a, b', title: 'first' }, { const: 'c', title: 'second' }] } },
            enabled: { type: 'boolean' }, count: { type: 'integer', minimum: 0 },
            note: { type: 'string' }, omitted: { type: 'string' },
        },
    },
}

test('form fields retain ids, labels, arrays, free text, and scalar types', async () => {
    let questions: Question[] = []
    const io = { ask: async (request: any) => {
        expect(request.title).toBe('codex: choose the settings')
        questions = request.questions
        return { choice: ['violet'], many: ['a, b', 'c'], enabled: ['false'], count: ['0'], note: ['free text'] }
    } } as unknown as Io
    expect(await elicit(form, io, new AbortController().signal, 'codex')).toEqual({
        action: 'accept', content: { choice: 'violet', many: ['a, b', 'c'], enabled: false, count: 0, note: 'free text' },
    })
    expect(questions[0]).toMatchObject({ id: 'choice', question: 'which color?', header: 'color', required: true,
        options: [{ value: 'violet', label: 'violet label' }] })
    expect(questions.find(q => q.id === 'note')?.required).toBe(false)
})

test('declining and cancelling a form return distinct protocol actions', async () => {
    for (const [answer, action] of [[null, 'decline'], [undefined, 'cancel']] as const) {
        expect(await elicit(form, { ask: async () => answer } as unknown as Io, new AbortController().signal, 'codex')).toEqual({ action })
    }
})

test('invalid form answers surface a schema error', async () => {
    await expect(elicit(form, { ask: async () => ({ choice: ['not an option'] }) } as unknown as Io,
        new AbortController().signal, 'codex')).rejects.toThrow()
})

// the rows a provider's reports leave behind: a later report of a call replaces its line
function toolRows(provider: string, updates: object[]) {
    const tool = toolEvents(provider), rows = new Map<string, string>()
    for (const update of updates) {
        const event = tool(update as any)
        if (event) rows.set(event.id, toolLine(event.name, event.input))
    }
    return [...rows.values()]
}
const call = (toolCallId: string, fields: object) => ({ sessionUpdate: 'tool_call', toolCallId, ...fields })
const later = (toolCallId: string, fields: object) => ({ sessionUpdate: 'tool_call_update', toolCallId, ...fields })

test('claude arguments follow their call, and calls made at once each keep their own', () => {
    const started = [call('a', { name: 'PowerShell', kind: 'execute', rawInput: {} }), call('b', { name: 'Grep', kind: 'search', rawInput: {} })]
    expect(toolRows('claude', started)).toEqual(['PowerShell', 'Grep'])
    expect(toolRows('claude', [...started,
        later('b', { rawInput: { pattern: 'needle' } }), later('b', { rawInput: { pattern: 'needle', path: 'src' } }),
        later('a', { rawInput: { command: 'git status', description: 'look' } }),
        later('a', { status: 'completed', rawOutput: 'clean' }), later('unseen', { rawInput: { command: 'x' } }),
    ])).toEqual(['[PowerShell] look', '[Grep] needle'])
})

test('codex and opencode calls name their tool and arguments in their own shapes', () => {
    expect(toolRows('codex', [
        call('1', { kind: 'execute', title: 'npm test', rawInput: { command: 'npm test', cwd: '/repo' } }),
        call('2', { kind: 'read', title: "Read file 'a.ts'", locations: [{ path: 'a.ts' }] }),
        call('3', { kind: 'edit', title: 'Editing files', content: [{ type: 'diff', path: 'a.ts' }, { type: 'diff', path: 'b.ts' }] }),
        call('4', { kind: 'search', title: "Search for 'needle'" }),
        call('5', { kind: 'execute', title: 'mcp.docs.read', _meta: { is_mcp_tool_call: true }, rawInput: { server: 'docs', tool: 'read', arguments: { id: 7 } } }),
        call('6', { kind: 'search', title: 'Web search', rawInput: { type: 'webSearch', id: '6', query: '', action: null } }),
        later('6', { rawInput: { type: 'webSearch', id: '6', query: 'bun test', action: { type: 'search' } } }),
        call('7', { kind: 'think', title: 'Compact conversation' }),
    ])).toEqual(['[execute] npm test', '[read] a.ts', '[edit] a.ts, b.ts', "[search] Search for 'needle'", '[mcp.docs.read] id: 7', '[search] bun test', 'Compact conversation'])
    expect(toolRows('opencode', [
        call('1', { kind: 'execute', title: 'bash', rawInput: {} }), call('2', { kind: 'other', title: 'todowrite', rawInput: {} }),
        later('1', { kind: 'execute', title: 'ls -a', rawInput: { command: 'ls -a' } }),
        call('3', { kind: 'execute', title: 'git log', rawInput: { command: 'git log' } }),
        call('4', { kind: 'read', title: 'read', rawInput: {} }), later('4', { rawInput: { filePath: '/repo/a.ts' } }),
    ])).toEqual(['[bash] ls -a', 'todowrite', '[bash] git log', '[read] /repo/a.ts'])
})

test('a tool line is one bounded line: the telling argument alone, else every argument, else just the name', () => {
    expect(toolLine('Bash', { command: 'one\r\ntwo\n\n\tthree' })).toBe('[Bash] one two three')
    expect(toolLine('Bash', { command: 'wc -l a.ts', description: 'Count lines' })).toBe('[Bash] Count lines')
    expect(toolLine('Grep', { path: 'src', pattern: 'needle' })).toBe('[Grep] needle')
    expect(toolLine('Agent', { description: 'find it', prompt: 'long', subagent_type: 'Explore' })).toBe('[Agent] find it')
    expect(toolLine('SendMessage', { to: 'nova', message: 'hi', urgent: false, tags: ['a'] })).toBe('[SendMessage] to: nova, message: hi, urgent: false, tags: ["a"]')
    expect(toolLine('mcp__docs__read', { ref: { id: 'x' } })).toBe('[mcp__docs__read] ref: {"id":"x"}')
    for (const name of ['mcp__osmium__agent', 'osmium_agent', 'mcp.osmium.agent'])
        expect(toolLine(name, { action: 'message', name: 'luna', text: 'the text' })).toBe('[agent] message luna: the text')
    expect(toolLine('mcp__osmium__agent', { action: 'start', model: 'opencode/deepseek-v4.1-flash', text: 'the prompt' })).toBe('[agent] start opencode/deepseek-v4.1-flash: the prompt')
    expect(toolLine('osmium_agent', { action: 'list' })).toBe('[agent] list')
    expect(toolLine('mcp__osmium__agent', { action: 'read', name: 'luna', last: 5 })).toBe('[agent] read luna last 5')
    expect(toolLine('mcp__osmium__agent', { action: 'message', name: 'luna', text: 'now', interrupt: true })).toBe('[agent] message luna (interrupt): now')
    expect(toolLine('mcp__osmium__agent', { action: 'rename', name: 'luna', text: 'New' })).toBe('[agent] rename luna: New')
    expect(toolLine('mcp__osmium__agent', { action: 'end_loop', name: 'luna' })).toBe('[agent] end_loop luna')
    expect(toolLine('mcp__osmium__agent', {})).toBe('[agent]')
    expect(toolLine('run', 'raw\narguments')).toBe('[run] raw arguments')
    for (const nothing of [undefined, null, {}, '', { query: '' }]) expect(toolLine('EnterPlanMode', nothing)).toBe('EnterPlanMode')
    const long = toolLine('Write', { content: '😀'.repeat(1000) })
    expect([Array.from(long).length, long.endsWith('😀...')]).toEqual([500, true])
})

// stands in for claude's adapter, failing in the ways the real one does
const adapter = `
const reply = (id, body) => process.stdout.write(JSON.stringify({ jsonrpc: '2.0', id, ...body }) + '\\n')
for await (const line of console) {
    const { id, method, params } = JSON.parse(line)
    if (method === 'session/cancel') process.exit(1)
    if (method !== 'session/prompt') { reply(id, { result: method === 'initialize' ? { protocolVersion: 1 } : { sessionId: 'fake', configOptions: [] } }); continue }
    const text = params.prompt[0].text
    if (text.endsWith('lose')) reply(id, { error: { code: -32603, message: 'Internal error: The Claude Agent process exited unexpectedly. Please start a new session.' } })
    if (text.endsWith('gone')) reply(id, { error: { code: -32002, message: 'Resource not found' } })
}`

test('a dead adapter or a lost session ends the agent, with the queue kept rather than sent into it', async () => {
    const real = { ...childProcess }, home = await mkdtemp(join(tmpdir(), 'osmium-acp-test-'))
    mock.module('node:child_process', () => ({ ...real, spawn: (_: string, __: string[], options: childProcess.SpawnOptions) => real.spawn(process.execPath, ['-e', adapter], options) }))
    try {
        // hang: the adapter dies mid-turn, on being told to stop
        for (const [how, reason] of [['hang', 'claude adapter exited (1)'], ['lose', 'start a new session'], ['gone', 'Resource not found']] as const) {
            // not run in the folder that is removed below: windows holds on to a process's directory
            const session = await new Session(crypto.randomUUID(), tmpdir(), new Chats(home), 'fake').start((options, emit) =>
                launch({ ...options, spec: 'claude', config: { permissions: 'auto', effort: 'low', model: '', loop: 0 } }, emit))
            const viewer = { data: { viewing: false } } as any
            session.command({ t: 'say', text: how }, viewer)
            session.receive('nova', 'next')
            if (how === 'hang') session.command({ t: 'stop' }, viewer)
            await session.agent.exited
            expect(session.state.queued.map(message => message.text)).toEqual(['next'])
            expect(session.state.rows.map(row => row.kind)).toEqual(['user', 'error'])
            expect(session.state.rows.at(-1)!.text).toContain(reason)
            await session.close()
        }
    } finally {
        mock.module('node:child_process', () => real)
        await rm(home, { recursive: true, force: true })
    }
}, 30_000)

test('claude quota answers pick the plan five_hour meter and skip anything missing', () => {
    const at = '2026-12-25T08:00:00.000Z'
    expect(fiveHour({ pools: [{ poolId: 'plan', meters: [
        { meterId: 'seven_day', usedPercent: 90, resetsAt: at }, { meterId: 'five_hour', usedPercent: 42.5, resetsAt: at },
    ] }] })).toEqual({ percent: 42.5, resets: Date.parse(at) })
    expect(fiveHour({ pools: [{ poolId: 'other', meters: [{ meterId: 'five_hour', usedPercent: 42.5, resetsAt: at }] }] })).toBeUndefined()
    expect(fiveHour({ pools: [{ poolId: 'plan', meters: [{ meterId: 'five_hour', usedPercent: 42.5 }] }] })).toBeUndefined()
    expect(fiveHour({ pools: [{ poolId: 'plan', meters: [] }] })).toBeUndefined()
    expect(fiveHour(undefined)).toBeUndefined()
})

const quotaAdapter = `
let asked = 0
const reply = (id, body) => process.stdout.write(JSON.stringify({ jsonrpc: '2.0', id, ...body }) + '\\n')
const notify = params => process.stdout.write(JSON.stringify({ jsonrpc: '2.0', method: 'quota/status_update', params }) + '\\n')
const pool = percent => ({ pools: [{ poolId: 'plan', meters: [{ meterId: 'five_hour', usedPercent: percent, resetsAt: '2026-12-25T08:00:00.000Z' }] }] })
for await (const line of console) {
    const { id, method, params } = JSON.parse(line)
    if (method === 'initialize') { reply(id, { result: { protocolVersion: 1 } }); continue }
    if (method === 'quota/status') {
        asked++
        if (asked === 2) { reply(id, { error: { code: -32603, message: 'usage unavailable' } }); continue }
        reply(id, { result: pool(asked === 1 ? 42.5 : 30) })
        if (asked === 1) notify(pool(60))
        continue
    }
    if (method === 'session/prompt') { reply(id, { result: { stopReason: 'end_turn' } }); continue }
    reply(id, { result: method === 'session/new' ? { sessionId: 'fake', configOptions: [] } : { configOptions: [] } })
}`

test('claude quota status is read on ready, pushed on updates, refreshed after turns, and a failure is only logged', async () => {
    const real = { ...childProcess }
    mock.module('node:child_process', () => ({ ...real, spawn: (_: string, __: string[], options: childProcess.SpawnOptions) => real.spawn(process.execPath, ['-e', quotaAdapter], options) }))
    try {
        const events: any[] = [], logs: any[] = []
        const io = { chat: (event: any) => events.push(event), log: (...args: any[]) => logs.push(args), ask: async () => undefined } as unknown as Io
        const backend = await start({ cwd: tmpdir(), spec: 'claude/haiku', config: { permissions: 'auto', effort: 'low', model: '', loop: 0 }, stderr: () => {} }, io)
        const until = async (check: () => boolean) => {
            for (let i = 0; i < 300; i++) { if (check()) return; await Bun.sleep(10) }
            throw new Error('timed out waiting for quota events')
        }
        const usage = () => events.filter(event => event.t === 'usage')
        await until(() => usage().length === 2)
        expect(usage()[0]).toEqual({ t: 'usage', provider: 'claude', percent: 42.5, resets: Date.parse('2026-12-25T08:00:00.000Z') })
        expect(usage()[1]).toEqual({ t: 'usage', provider: 'claude', percent: 60, resets: Date.parse('2026-12-25T08:00:00.000Z') })

        await backend.say('one', [])
        await until(() => logs.some(args => args[0] === 'quota error'))
        expect(usage()).toHaveLength(2)
        expect(events.filter(event => event.t === 'end').at(-1)).toEqual({ t: 'end', error: false, message: 'end_turn' })

        await backend.say('two', [])
        await until(() => usage().length === 3)
        expect(usage()[2]).toEqual({ t: 'usage', provider: 'claude', percent: 30, resets: Date.parse('2026-12-25T08:00:00.000Z') })
        await backend.close()
    } finally {
        mock.module('node:child_process', () => real)
    }
}, 20_000)

test('a session passes usage events up without changing its rows or saved chat, and reports turn ends', async () => {
    const home = await mkdtemp(join(tmpdir(), 'osmium-session-usage-'))
    try {
        const usages: any[] = [], turns: string[] = []
        let emit: (event: any) => void = () => {}
        const fake: Launch = (_options, send) => {
            emit = send
            return { alive: true, exited: new Promise<never>(() => {}), send: () => {}, close: async () => {} }
        }
        const session = await new Session(crypto.randomUUID(), home, new Chats(home), 'usage', 0, undefined, usage => usages.push(usage), s => turns.push(s.spec)).start(fake)
        emit({ t: 'ready' })
        const resets = Date.now() + 60_000
        emit({ t: 'usage', provider: 'claude', percent: 42, resets })
        expect(usages).toEqual([{ t: 'usage', provider: 'claude', percent: 42, resets }])
        expect(session.state.rows).toEqual([])
        expect(session.state.queued).toEqual([])
        emit({ t: 'session', id: 's', spec: 'opencode/big-pickle' })
        emit({ t: 'end', error: false })
        expect(turns).toEqual(['opencode/big-pickle'])
        await session.close()
    } finally {
        await rm(home, { recursive: true, force: true })
    }
})

const steeringAdapter = `
const reply = (id, body) => process.stdout.write(JSON.stringify({ jsonrpc: '2.0', id, ...body }) + '\\n')
const update = update => process.stdout.write(JSON.stringify({ jsonrpc: '2.0', method: 'session/update', params: { sessionId: 'fake', update } }) + '\\n')
const held = new Map()
const finish = () => { for (const [pid] of held) reply(pid, { result: { stopReason: 'end_turn' } }); held.clear() }
for await (const line of console) {
    const { id, method, params } = JSON.parse(line)
    if (method === 'initialize') { reply(id, { result: { protocolVersion: 1 } }); continue }
    if (method === 'quota/status') { reply(id, { result: {} }); continue }
    if (method !== 'session/prompt' && method !== '_session/steering') { reply(id, { result: method === 'session/new' ? { sessionId: 'fake', configOptions: [] } : { configOptions: [] } }); continue }
    const text = params.prompt[0].text
    const meta = params._meta?.steering?.idleBehavior === 'promptRequired'
    if (method === '_session/steering') {
        if (text === 'injected') { reply(id, { result: { outcome: meta ? 'injected' : 'failed' } }); setTimeout(finish, 15); continue }
        if (text === 'codexinjected') { reply(id, { result: { outcome: meta ? 'injected' : 'failed' } }); setTimeout(finish, 15); continue }
        if (text === 'failed' || text === 'codexfailed') { reply(id, { result: { outcome: 'failed' } }); setTimeout(finish, 15); continue }
        if (text === 'promptRequired') { reply(id, { result: { outcome: meta ? 'promptRequired' : 'failed' } }); setTimeout(finish, 15); continue }
        reply(id, { result: { outcome: 'failed' } }); continue
    }
    held.set(id, text)
}
`

const opencodeAdapter = `
const reply = (id, body) => process.stdout.write(JSON.stringify({ jsonrpc: '2.0', id, ...body }) + '\\n')
const held = []
for await (const line of console) {
    const { id, method, params } = JSON.parse(line)
    if (method === 'initialize') { reply(id, { result: { protocolVersion: 1 } }); continue }
    if (method === 'quota/status') { reply(id, { result: {} }); continue }
    if (method === '_session/steering') { reply(id, { error: { code: -32601, message: 'Method not found' } }); continue }
    if (method !== 'session/prompt') { reply(id, { result: method === 'session/new' ? { sessionId: 'fake', configOptions: [] } : { configOptions: [] } }); continue }
    held.push(id)
    if (held.length === 2) for (const pending of held.splice(0)) reply(pending, { result: { stopReason: 'end_turn' } })
}
`

test('steered prompts use each provider path and report each turn end once', async () => {
    const real = { ...childProcess }
    let script = steeringAdapter
    mock.module('node:child_process', () => ({ ...real, spawn: (_: string, __: string[], options: childProcess.SpawnOptions) => real.spawn(process.execPath, ['-e', script], options) }))
    const open = async (spec: string) => {
        const events: any[] = []
        const io = { chat: (event: any) => events.push(event), log: () => {}, ask: async () => undefined } as unknown as Io
        const backend = await start({ cwd: tmpdir(), spec, config: { permissions: 'auto', effort: 'low', model: '', loop: 0 }, stderr: () => {} }, io)
        return { backend, events, ends: () => events.filter(event => event.t === 'end') }
    }
    const until = async (check: () => boolean, label: string) => {
        for (let i = 0; i < 300; i++) { if (check()) return; await Bun.sleep(10) }
        throw new Error('timed out: ' + label)
    }
    try {
        {
            const { backend, ends } = await open('claude/haiku')
            const first = backend.say('first', [])
            await backend.say('injected', [], true)
            await first
            await until(() => ends().length === 1, 'claude injected end')
            expect(ends()).toEqual([{ t: 'end', error: false, message: 'end_turn' }])
            await backend.close()
        }
        {
            const { backend, ends } = await open('claude/haiku')
            const first = backend.say('first', [])
            await expect(backend.say('promptRequired', [], true)).rejects.toMatchObject({ steer: true })
            await first
            await until(() => ends().length === 1, 'claude promptRequired end')
            await backend.close()
        }
        {
            const { backend, ends } = await open('claude/haiku')
            const first = backend.say('first', [])
            await expect(backend.say('failed', [], true)).rejects.toMatchObject({ steer: true })
            await first
            await until(() => ends().length === 1, 'claude failed end')
            await backend.close()
        }
        {
            const { backend, ends } = await open('codex/gpt')
            const first = backend.say('first', [])
            await backend.say('codexinjected', [], true)
            await first
            await until(() => ends().length === 1, 'codex injected end')
            await backend.close()
        }
        {
            const { backend, ends } = await open('codex/gpt')
            const first = backend.say('first', [])
            await expect(backend.say('promptRequired', [], true)).rejects.toMatchObject({ steer: true })
            await first
            await until(() => ends().length === 1, 'codex promptRequired end')
            await backend.close()
        }
        {
            const { backend, ends } = await open('codex/gpt')
            const first = backend.say('first', [])
            await expect(backend.say('codexfailed', [], true)).rejects.toMatchObject({ steer: true })
            await first
            await until(() => ends().length === 1, 'codex failed end')
            await backend.close()
        }
        script = opencodeAdapter
        {
            const { backend, ends } = await open('opencode/big-pickle')
            const first = backend.say('first', [])
            const second = backend.say('second', [], true)
            await Promise.all([first, second])
            await until(() => ends().length === 1, 'opencode one end')
            await Bun.sleep(50)
            expect(ends()).toEqual([{ t: 'end', error: false, message: 'end_turn' }])
            await backend.close()
        }
    } finally {
        mock.module('node:child_process', () => real)
    }
}, 30_000)

// stands in for codex-acp 2.18.0: async questions are ordinary form elicitations and the adapter sends the answer itself
const asyncAdapter = `
const out = value => process.stdout.write(JSON.stringify(value) + '\\n')
const reply = (id, body) => out({ jsonrpc: '2.0', id, ...body })
const update = update => out({ jsonrpc: '2.0', method: 'session/update', params: { sessionId: 'fake', update } })
const thread = type => update({ sessionUpdate: 'session_info_update', _meta: { codex: { threadStatus: { type } } } })
const text = value => update({ sessionUpdate: 'agent_message_chunk', content: { type: 'text', text: value } })
const modes = [
  { value: 'read-only', name: 'Read-only', description: 'Requires approval to edit files and access the internet.' },
  { value: 'workspace-write', name: 'Workspace access', description: 'Edit workspace files.' },
  { value: 'agent', name: 'Auto review', description: 'Only ask for actions detected as potentially unsafe' },
  { value: 'agent-full-access', name: 'Full access', description: 'Unrestricted access' },
]
let model = 'gpt-5', effort = 'medium', mode = 'agent'
const configOptions = () => [
  { id: 'model', name: 'Model', category: 'model', type: 'select', currentValue: model, options: [{ value: 'gpt-5', name: 'GPT-5' }, { value: 'gpt-5-mini', name: 'GPT-5 mini' }] },
  { id: 'reasoning_effort', name: 'Reasoning effort', category: 'thought_level', type: 'select', currentValue: effort, options: [{ value: 'low', name: 'Low' }, { value: 'medium', name: 'Medium' }, { value: 'high', name: 'High' }] },
  { id: 'mode', name: 'Mode', category: 'mode', type: 'select', currentValue: mode, options: modes },
]
let next = 1000
let pending = null
const askQuestion = (title, choices, answered) => {
  const id = next++
  const properties = {
    question_0: { title, _meta: { codex: { isOther: true, isSecret: false } }, type: 'string',
      oneOf: [...choices.map(value => ({ const: value, title: value, description: '' })), { const: 'None of the above', title: 'None of the above', description: 'Provide a different answer in the note field.' }] },
    question_0_note: { type: 'string', title: 'Additional answer or note', _meta: { codex: { questionId: 'question_0', role: 'user_note', isSecret: false } } },
  }
  pending = { id, answered }
  out({ jsonrpc: '2.0', id, method: 'elicitation/create', params: {
    sessionId: 'fake', mode: 'form', message: title,
    requestedSchema: { type: 'object', properties, description: 'Codex keeps working while you answer. Your answer continues the conversation.' },
    _meta: { codex: { delivery: 'async' } },
  } })
}
const held = new Map()
const clean = value => value.replace(/^<osmium>[\\s\\S]*?<\\/osmium>\\n\\n/, '')
for await (const line of console) {
  if (!line.trim()) continue
  const message = JSON.parse(line)
  const { id, method, params } = message
  if (!method) {
    if (pending !== null && id === pending.id) {
      const current = pending
      pending = null
      current.answered(message.result)
    }
    continue
  }
  if (method === 'initialize') {
    reply(id, { result: {
      protocolVersion: 1,
      agentInfo: { name: '@agentclientprotocol/codex-acp', title: 'Codex', version: '2.18.0' },
      agentCapabilities: { auth: { logout: {}, status: {} }, providers: {}, quota: {}, loadSession: true,
        promptCapabilities: { embeddedContext: true, image: true },
        sessionCapabilities: { resume: {}, list: {}, close: {}, delete: {}, fork: {}, options: {}, title: {}, additionalDirectories: {}, systemPrompt: {}, _meta: { ephemeral: {} } },
        mcpCapabilities: { acp: true, http: true, sse: false }, _meta: { authStatus: {} } },
      authMethods: [{ id: 'api-key', name: 'API Key', description: 'Use an API key to authenticate', _meta: { 'api-key': { provider: 'openai' } } }, { id: 'chat-gpt', name: 'ChatGPT', description: 'Use ChatGPT to authenticate' }],
      _meta: { steering: { supported: true }, sessionRead: { supported: true } },
    } })
    continue
  }
  if (method === 'session/new' || method === 'session/resume') {
    reply(id, { result: { sessionId: 'fake', configOptions: configOptions() } })
    continue
  }
  if (method === 'session/set_config_option') {
    if (params.configId === 'mode') { if (!modes.some(m => m.value === params.value)) { reply(id, { error: { code: -32602, message: 'invalid mode' } }); continue } mode = params.value }
    if (params.configId === 'model') model = params.value
    if (params.configId === 'reasoning_effort') effort = params.value
    reply(id, { result: { configOptions: configOptions() } })
    continue
  }
  if (method === 'session/cancel') {
    const had = held.size > 0
    for (const [promptId] of held) reply(promptId, { result: { stopReason: 'cancelled' } })
    held.clear()
    if (had) thread('idle')
    continue
  }
  if (method === 'session/close') { reply(id, { result: {} }); continue }
  if (method === 'session/prompt') {
    const value = clean(params.prompt[0].text)
    if (value === 'ask during') {
      held.set(id, value)
      thread('active')
      askQuestion('Which color?', ['violet', 'amber'], result => {
        if (result.action === 'accept') text('noted')
        if (result.action !== 'cancel' && held.has(id)) { reply(id, { result: { stopReason: 'end_turn' } }); held.delete(id) }
        if (result.action !== 'cancel') thread('idle')
      })
      continue
    }
    if (value === 'ask after') {
      thread('active')
      askQuestion('Which snack?', ['apple', 'cookie'], result => {
        if (result.action !== 'accept') return
        thread('active')
        text('the snack is ' + (result.content?.question_0 ?? ''))
        thread('idle')
      })
      reply(id, { result: { stopReason: 'end_turn' } })
      thread('idle')
      continue
    }
    if (value === 'hello') {
      thread('active')
      text('hello there')
      update({ sessionUpdate: 'usage_update', used: 1, size: 100 })
      reply(id, { result: { stopReason: 'end_turn' } })
      thread('idle')
      continue
    }
    reply(id, { result: { stopReason: 'end_turn' } })
    continue
  }
  if (method === '_session/steering') { reply(id, { result: { outcome: 'failed' } }); continue }
  reply(id, { error: { code: -32601, message: 'Method not found' } })
}
`

const waitFor = async (check: () => boolean, label: string) => {
    for (let i = 0; i < 300; i++) { if (check()) return; await Bun.sleep(10) }
    throw new Error('timed out: ' + label)
}

const openCodex = async () => {
    const events: any[] = [], asked: any[] = []
    let reply: ((value: any) => void) | undefined
    const io = {
        chat: (event: any) => events.push(event), log: () => {},
        ask: (request: any) => { asked.push(request); return new Promise(resolve => { reply = resolve }) },
    } as unknown as Io
    const backend = await start({ cwd: tmpdir(), spec: 'codex/gpt', config: { permissions: 'auto', effort: 'low', model: '', loop: 0 }, stderr: () => {} }, io)
    return { backend, events, asked, reply: (value: any) => reply!(value),
        ends: () => events.filter(event => event.t === 'end'), replies: () => events.filter(event => event.t === 'reply') }
}

test('an async question answered during the turn is steered in and ends once', async () => {
    const real = { ...childProcess }
    mock.module('node:child_process', () => ({ ...real, spawn: (_: string, __: string[], options: childProcess.SpawnOptions) => real.spawn(process.execPath, ['-e', asyncAdapter], options) }))
    try {
        const { backend, asked, reply, ends, replies } = await openCodex()
        const turn = backend.say('ask during', [])
        await waitFor(() => asked.length === 1, 'async question')
        expect(asked[0].title).toBe('codex: Which color?')
        expect(asked[0].questions[0]).toMatchObject({ id: 'question_0', question: 'Which color?' })
        expect(asked[0].questions[0].options.map((option: any) => option.value)).toEqual(['violet', 'amber', 'None of the above'])
        reply({ question_0: ['violet'], question_0_note: ['teal'] })
        await turn
        await waitFor(() => ends().length === 1, 'single end')
        await Bun.sleep(60)
        expect(ends()).toEqual([{ t: 'end', error: false, message: 'end_turn' }])
        expect(replies()).toEqual([{ t: 'reply', text: 'Which color?\nviolet, teal' }])
        await backend.close()
    } finally {
        mock.module('node:child_process', () => real)
    }
}, 30_000)

test('an async answer after the turn ended starts a new turn that ends once', async () => {
    const real = { ...childProcess }
    mock.module('node:child_process', () => ({ ...real, spawn: (_: string, __: string[], options: childProcess.SpawnOptions) => real.spawn(process.execPath, ['-e', asyncAdapter], options) }))
    try {
        const { backend, events, asked, reply, ends, replies } = await openCodex()
        await backend.say('ask after', [])
        await waitFor(() => ends().length === 1 && asked.length === 1, 'question after end')
        expect(ends()).toEqual([{ t: 'end', error: false, message: 'end_turn' }])
        reply({ question_0: ['cookie'] })
        await waitFor(() => ends().length === 2, 'new turn end')
        await Bun.sleep(80)
        expect(ends()).toEqual([{ t: 'end', error: false, message: 'end_turn' }, { t: 'end', error: false }])
        expect(replies()).toEqual([{ t: 'reply', text: 'Which snack?\ncookie' }])
        expect(events.filter(event => event.t === 'delta').map(event => event.response ?? '').join('')).toContain('the snack is cookie')
        await backend.close()
    } finally {
        mock.module('node:child_process', () => real)
    }
}, 30_000)

test('ordinary codex prompts report one end despite thread status notifications', async () => {
    const real = { ...childProcess }
    mock.module('node:child_process', () => ({ ...real, spawn: (_: string, __: string[], options: childProcess.SpawnOptions) => real.spawn(process.execPath, ['-e', asyncAdapter], options) }))
    try {
        const { backend, events, ends } = await openCodex()
        await backend.say('hello', [])
        await waitFor(() => ends().length === 1, 'hello end')
        await Bun.sleep(60)
        expect(ends()).toEqual([{ t: 'end', error: false, message: 'end_turn' }])
        expect(events.filter(event => event.t === 'delta').map(event => event.response ?? '').join('')).toContain('hello there')
        await backend.close()
    } finally {
        mock.module('node:child_process', () => real)
    }
}, 30_000)

test('a question left open after a turn ends stays idle when skipped or cancelled', async () => {
    const real = { ...childProcess }, home = await mkdtemp(join(tmpdir(), 'osmium-codex-ask-'))
    mock.module('node:child_process', () => ({ ...real, spawn: (_: string, __: string[], options: childProcess.SpawnOptions) => real.spawn(process.execPath, ['-e', asyncAdapter], options) }))
    try {
        const session = await new Session(crypto.randomUUID(), tmpdir(), new Chats(home), 'fake').start((options, emit) =>
            launch({ ...options, spec: 'codex/gpt', config: { permissions: 'auto', effort: 'low', model: '', loop: 0 } }, emit))
        const viewer = { data: { viewing: false } } as any
        session.command({ t: 'say', text: 'ask after' }, viewer)
        await waitFor(() => session.state.askq !== null && session.status === 'idle', 'question open after end')
        expect(session.state.askq!.questions.map(question => question.question)).toEqual(['Which snack?', 'Additional answer or note'])
        expect(session.state.buttonState).toBe('send')
        session.command({ t: 'answer', id: session.state.askq!.id, answers: null }, viewer)
        await waitFor(() => session.state.askq === null, 'skipped question closed')
        await Bun.sleep(80)
        expect([session.state.buttonState, session.status]).toEqual(['send', 'idle'])
        expect(session.state.rows.filter(row => row.kind === 'user').map(row => row.text)).toEqual(['ask after'])

        session.command({ t: 'say', text: 'ask after' }, viewer)
        await waitFor(() => session.state.askq !== null && session.status === 'idle', 'second question open after end')
        session.command({ t: 'cancel' }, viewer)
        await waitFor(() => session.state.askq === null, 'cancelled question closed')
        await Bun.sleep(80)
        expect([session.state.buttonState, session.status]).toEqual(['send', 'idle'])
        await session.close()
    } finally {
        mock.module('node:child_process', () => real)
        await rm(home, { recursive: true, force: true })
    }
}, 30_000)

test('stopping a turn or closing the agent dismisses an open async question', async () => {
    const real = { ...childProcess }
    mock.module('node:child_process', () => ({ ...real, spawn: (_: string, __: string[], options: childProcess.SpawnOptions) => real.spawn(process.execPath, ['-e', asyncAdapter], options) }))
    const config = { permissions: 'auto' as const, effort: 'low' as const, model: '', loop: 0 }
    try {
        const events: any[] = []
        let agent = launch({ cwd: tmpdir(), spec: 'codex/gpt', config }, event => events.push(event))
        await waitFor(() => events.some(event => event.t === 'ready'), 'ready')
        agent.send({ t: 'say', text: 'ask during' })
        await waitFor(() => events.some(event => event.t === 'askq'), 'open question')
        const ask = events.find(event => event.t === 'askq')
        agent.send({ t: 'stop' })
        await waitFor(() => events.some(event => event.t === 'dismiss' && event.id === ask.id), 'dismissed on stop')
        await waitFor(() => events.some(event => event.t === 'end'), 'cancelled end')
        await Bun.sleep(60)
        expect(events.filter(event => event.t === 'end')).toEqual([{ t: 'end', error: false, message: 'cancelled' }])
        expect(events.filter(event => event.t === 'reply')).toHaveLength(0)
        await agent.close()

        events.length = 0
        agent = launch({ cwd: tmpdir(), spec: 'codex/gpt', config }, event => events.push(event))
        await waitFor(() => events.some(event => event.t === 'ready'), 'second ready')
        agent.send({ t: 'say', text: 'ask during' })
        await waitFor(() => events.some(event => event.t === 'askq'), 'second open question')
        const second = events.find(event => event.t === 'askq')
        await agent.close()
        expect(events.some(event => event.t === 'dismiss' && event.id === second.id)).toBe(true)
    } finally {
        mock.module('node:child_process', () => real)
    }
}, 30_000)

test('the real codex-acp 2.18.0 adapter advertises its mcp capabilities and asks for sign-in', async () => {
    const home = await mkdtemp(join(tmpdir(), 'osmium-codex-real-')), cwd = await mkdtemp(join(tmpdir(), 'osmium-codex-cwd-'))
    const env = { ...process.env, USERPROFILE: home, HOME: home, CODEX_HOME: join(home, '.codex') } as Record<string, string | undefined>
    delete env.CODEX_API_KEY
    delete env.OPENAI_API_KEY
    await mkdir(join(home, '.codex'), { recursive: true })
    const adapter = join(dirname(fileURLToPath(import.meta.resolve('@agentclientprotocol/codex-acp/package.json'))), 'dist/index.js')
    const proc = Bun.spawn(['node', adapter], { cwd, env, stdin: 'pipe', stdout: 'pipe', stderr: 'pipe' })
    const reader = proc.stdout.getReader(), decoder = new TextDecoder()
    let buffer = ''
    const send = async (message: object) => { proc.stdin.write(JSON.stringify(message) + '\n'); await proc.stdin.flush() }
    const response = async (wanted: number) => {
        for (;;) {
            const line = buffer.indexOf('\n')
            if (line >= 0) {
                const text = buffer.slice(0, line); buffer = buffer.slice(line + 1)
                if (!text.trim()) continue
                const message = JSON.parse(text)
                if (message.id === wanted) return message
                continue
            }
            const { value, done } = await reader.read()
            if (done) throw new Error('codex adapter closed: ' + await new Response(proc.stderr).text())
            buffer += decoder.decode(value, { stream: true })
        }
    }
    try {
        await send({ jsonrpc: '2.0', id: 1, method: 'initialize', params: {
            protocolVersion: 1, clientInfo: { name: 'osmium', version: '0.1' }, clientCapabilities: { elicitation: { form: {} } },
        } })
        const initialized = await response(1)
        expect(initialized.result.agentInfo.version).toBe('2.18.0')
        expect(initialized.result.agentCapabilities.mcpCapabilities).toEqual({ acp: true, http: true, sse: false })
        expect(initialized.result.agentCapabilities.promptCapabilities.image).toBe(true)
        await send({ jsonrpc: '2.0', id: 2, method: 'session/new', params: { cwd, mcpServers: [] } })
        const created = await response(2)
        expect(created.error).toMatchObject({ code: -32000, message: 'Authentication required' })
    } finally {
        reader.releaseLock()
        proc.kill()
        await proc.exited
        // windows can hold the temp home for a moment after the adapter's app-server child is gone
        for (const path of [home, cwd]) {
            for (let i = 0; i < 20; i++) {
                try { await rm(path, { recursive: true, force: true }); break }
                catch { await Bun.sleep(100) }
            }
        }
    }
}, 30_000)

test('a session passes its mcp url to launch', async () => {
    const home = await mkdtemp(join(tmpdir(), 'osmium-session-url-'))
    try {
        let seen: any
        const fake: Launch = options => {
            seen = options
            return { alive: true, exited: new Promise<never>(() => {}), send: () => {}, close: async () => {} }
        }
        const id = crypto.randomUUID()
        const session = await new Session(id, home, new Chats(home), 'mcp').start(fake, 'http://127.0.0.1:1234')
        expect(seen.url).toBe(`http://127.0.0.1:1234/mcp/${id}`)
        await session.close()
    } finally { await rm(home, { recursive: true, force: true }) }
})

const mcpAdapter = (capabilities: string) => `
import { appendFileSync } from 'node:fs'
const reply = (id, body) => process.stdout.write(JSON.stringify({ jsonrpc: '2.0', id, ...body }) + '\\n')
for await (const line of console) {
    const { id, method, params } = JSON.parse(line)
    if (method === 'initialize') { reply(id, { result: { protocolVersion: 1, agentCapabilities: { mcpCapabilities: ${capabilities} } } }); continue }
    if (method === 'session/new' || method === 'session/resume') {
        appendFileSync(FILE, JSON.stringify({ method, mcpServers: params.mcpServers }) + '\\n')
        reply(id, { result: { sessionId: 'fake', configOptions: [] } }); continue
    }
    if (method === 'session/prompt') { reply(id, { result: { stopReason: 'end_turn' } }); continue }
    reply(id, { result: { configOptions: [] } })
}`

test('acp passes the mcp server for session/new and session/resume only when the agent takes http', async () => {
    const real = { ...childProcess }
    const dir = await mkdtemp(join(tmpdir(), 'osmium-mcp-test-'))
    const file = join(dir, 'calls.jsonl')
    let script = mcpAdapter('{ http: true }').replace('FILE', JSON.stringify(file))
    mock.module('node:child_process', () => ({ ...real, spawn: (_: string, __: string[], options: childProcess.SpawnOptions) => real.spawn(process.execPath, ['-e', script], options) }))
    try {
        const config = { permissions: 'auto', effort: 'low', model: '', loop: 0 }
        const io = { chat: () => {}, log: () => {}, ask: async () => undefined } as unknown as Io
        const url = 'http://127.0.0.1:4321/mcp/agent-id'
        const expected = [{ type: 'http', name: 'osmium', url, headers: [] }]
        const last = async () => {
            for (let i = 0; i < 300; i++) {
                if (await Bun.file(file).exists()) {
                    const calls = (await Bun.file(file).text()).trim().split('\n').filter(Boolean)
                    if (calls.length) return JSON.parse(calls.at(-1)!)
                }
                await Bun.sleep(10)
            }
            throw new Error('no session call recorded')
        }
        let backend = await start({ cwd: tmpdir(), spec: 'claude/haiku', config, stderr: () => {}, url }, io)
        await backend.close()
        expect(await last()).toEqual({ method: 'session/new', mcpServers: expected })

        backend = await start({ cwd: tmpdir(), spec: 'claude/haiku', resume: 'old-session', config, stderr: () => {}, url }, io)
        await backend.close()
        expect(await last()).toEqual({ method: 'session/resume', mcpServers: expected })

        script = mcpAdapter('{}').replace('FILE', JSON.stringify(file))
        backend = await start({ cwd: tmpdir(), spec: 'claude/haiku', config, stderr: () => {}, url }, io)
        await backend.close()
        expect(await last()).toEqual({ method: 'session/new', mcpServers: [] })

        script = mcpAdapter('{ http: true }').replace('FILE', JSON.stringify(file))
        backend = await start({ cwd: tmpdir(), spec: 'claude/haiku', config, stderr: () => {} }, io)
        await backend.close()
        expect(await last()).toEqual({ method: 'session/new', mcpServers: [] })
    } finally {
        mock.module('node:child_process', () => real)
        await rm(dir, { recursive: true, force: true })
    }
}, 30_000)

test('nearest effort keeps the picked level, else the closest one the new model has', () => {
    expect(nearestEffort(['none', 'low', 'high', 'max', 'default'], 'xhigh', 'none')).toBe('high')
    expect(nearestEffort(['low', 'high', 'max', 'default'], 'xhigh', 'low')).toBe('high')
    expect(nearestEffort(['low', 'high', 'max'], 'ultra')).toBe('max')
    expect(nearestEffort(['low', 'medium', 'high', 'xhigh', 'max', 'default'], 'xhigh')).toBe('xhigh')
    expect(nearestEffort(['low', 'high'], 'none')).toBe('low')
    expect(nearestEffort(['default', 'low'], 'default')).toBe('default')
    expect(nearestEffort(['default'], 'xhigh', 'default')).toBe('default')
    expect(nearestEffort([], 'low')).toBeUndefined()
})

const effortAdapter = `
const reply = (id, body) => process.stdout.write(JSON.stringify({ jsonrpc: '2.0', id, ...body }) + '\\n')
const levels = {
    a: [['default', 'Default'], ['low', 'Low'], ['medium', 'Medium'], ['high', 'High'], ['xhigh', 'Xhigh'], ['max', 'Max']],
    b: [['none', 'None'], ['low', 'Low'], ['high', 'High'], ['max', 'Max'], ['default', 'Default']],
}
const build = (model, effort) => {
    const out = [{ id: 'model', name: 'Model', category: 'model', type: 'select', currentValue: model,
        options: [{ value: 'a', name: 'A' }, { value: 'b', name: 'B' }, { value: 'plain', name: 'Plain' }] }]
    if (levels[model]) out.push({ id: 'effort', name: 'Effort', category: 'thought_level', type: 'select', currentValue: effort,
        options: levels[model].map(([value, name]) => ({ value, name })) })
    return out
}
let model = 'a', effort = 'default', options = build(model, effort)
for await (const line of console) {
    const { id, method, params } = JSON.parse(line)
    if (method === 'initialize') { reply(id, { result: { protocolVersion: 1 } }); continue }
    if (method === 'session/new') { reply(id, { result: { sessionId: 'fake', configOptions: options } }); continue }
    if (method === 'session/set_config_option') {
        if (params.configId === 'model') { model = params.value; effort = 'default' }
        else if (params.configId === 'effort') effort = params.value
        options = build(model, effort)
        reply(id, { result: { configOptions: options } })
        continue
    }
    if (method === 'session/prompt') { reply(id, { result: { stopReason: 'end_turn' } }); continue }
    reply(id, { result: { configOptions: options } })
}
`

test('thinking levels come from the thought_level option, lowest first, and a picked level follows the chat across models', async () => {
    const real = { ...childProcess }
    mock.module('node:child_process', () => ({ ...real, spawn: (_: string, __: string[], options: childProcess.SpawnOptions) => real.spawn(process.execPath, ['-e', effortAdapter], options) }))
    try {
        const events: any[] = []
        const io = { chat: (event: any) => events.push(event), log: () => {}, ask: async () => undefined } as unknown as Io
        const backend = await start({ cwd: tmpdir(), spec: 'claude/a', config: { permissions: 'auto', effort: 'xhigh', model: '', loop: 0 }, stderr: () => {} }, io)
        const models = () => events.filter(event => event.t === 'models').at(-1)!.models
        expect(models().effort).toEqual({ current: 'xhigh', list: [
            { value: 'low', name: 'Low' }, { value: 'medium', name: 'Medium' }, { value: 'high', name: 'High' },
            { value: 'xhigh', name: 'Xhigh' }, { value: 'max', name: 'Max' }, { value: 'default', name: 'Default' },
        ] })
        await backend.model('b')
        expect(models()).toMatchObject({ current: 'b', effort: { current: 'high', list: [
            { value: 'none', name: 'None' }, { value: 'low', name: 'Low' }, { value: 'high', name: 'High' },
            { value: 'max', name: 'Max' }, { value: 'default', name: 'Default' },
        ] } })
        await backend.effort('max')
        expect(models().effort.current).toBe('max')
        await backend.model('a')
        expect(models().effort.current).toBe('max')
        await backend.model('plain')
        expect(models().effort).toBeUndefined()
        await backend.effort('high')
        await backend.model('b')
        expect(models().effort.current).toBe('max')
        await backend.close()
    } finally {
        mock.module('node:child_process', () => real)
    }
}, 20_000)

test('a picked thinking level is saved with the chat and restored when it reopens', async () => {
    const home = await mkdtemp(join(tmpdir(), 'osmium-session-effort-'))
    try {
        const chats = new Chats(home), launched: any[] = [], sent: msgIn[] = []
        let emit: (event: any) => void = () => {}
        const fake: Launch = (options, send) => {
            launched.push(options); emit = send
            return { alive: true, exited: new Promise<never>(() => {}), send: message => sent.push(message), close: async () => {} }
        }
        const id = crypto.randomUUID(), viewer = { data: { viewing: false } } as any
        const session = await new Session(id, home, chats, 'effort', 0).start(fake)
        emit({ t: 'ready' }); emit({ t: 'session', id: 's1', spec: 'claude/opus' })
        emit({ t: 'models', models: { current: 'opus', list: [{ value: 'opus', name: 'Opus' }], effort: { current: 'xhigh',
            list: [{ value: 'low', name: 'Low' }, { value: 'xhigh', name: 'Xhigh' }] } } })
        expect(session.state.spec).toBe('claude/opus')
        session.command({ t: 'say', text: 'hi' }, viewer)
        session.command({ t: 'effort', value: 'low' }, viewer)
        expect(sent.at(-1)).toEqual({ t: 'effort', value: 'low' })
        expect(session.state.models?.effort?.current).toBe('low')
        emit({ t: 'end', error: false })
        await session.close()
        const stored = await chats.file(id).json()
        expect(stored.spec).toBe('claude/opus')
        expect(stored.effort).toBe('low')

        const again = await new Session(id, home, chats, 'effort', 0).start(fake)
        expect(launched[1].config.effort).toBe('low')
        expect(again.spec).toBe('claude/opus')
        await again.close()
    } finally {
        await rm(home, { recursive: true, force: true })
    }
})

test('switching provider is asked for only while the chat is empty', async () => {
    const home = await mkdtemp(join(tmpdir(), 'osmium-session-switch-'))
    try {
        const switches: string[] = []
        let emit: (event: any) => void = () => {}
        const fake: Launch = (_options, send) => {
            emit = send
            return { alive: true, exited: new Promise<never>(() => {}), send: () => {}, close: async () => {} }
        }
        const session = await new Session(crypto.randomUUID(), home, new Chats(home), 'switch', 0, undefined, undefined, undefined, spec => { switches.push(spec) }).start(fake)
        emit({ t: 'ready' }); emit({ t: 'session', id: 's1', spec: 'claude/opus' })
        const viewer = { data: { viewing: false } } as any
        session.command({ t: 'switch', spec: 'opencode/vercel/zai/glm-5.4' }, viewer)
        expect(switches).toEqual(['opencode/vercel/zai/glm-5.4'])
        session.command({ t: 'say', text: 'hi' }, viewer)
        session.command({ t: 'switch', spec: 'opencode/vercel/zai/glm-5.4' }, viewer)
        expect(switches).toEqual(['opencode/vercel/zai/glm-5.4'])
        await session.close()
    } finally {
        await rm(home, { recursive: true, force: true })
    }
})

const askingAdapter = (options: object[]) => `
const send = body => process.stdout.write(JSON.stringify({ jsonrpc: '2.0', ...body }) + '\\n')
let prompt
for await (const line of console) {
    const { id, method, result } = JSON.parse(line)
    if (method === 'initialize') send({ id, result: { protocolVersion: 1, agentCapabilities: {} } })
    else if (method === 'session/new') send({ id, result: { sessionId: 'fake', configOptions: [] } })
    else if (method === 'session/prompt') {
        prompt = id
        send({ id: 'ask', method: 'session/request_permission', params: { sessionId: 'fake', toolCall: { toolCallId: 'one', title: 'a long script' }, options: ${JSON.stringify(options)} } })
    }
    else if (id === 'ask') {
        send({ method: 'session/update', params: { sessionId: 'fake', update: { sessionUpdate: 'agent_message_chunk', content: { type: 'text', text: 'picked ' + (result.outcome.optionId ?? result.outcome.outcome) } } } })
        send({ id: prompt, result: { stopReason: 'end_turn' } })
    }
    else if (id !== undefined) send({ id, result: { configOptions: [] } })
}`

test('bypass answers permission requests itself, other modes ask, and a plan keeps the mode', async () => {
    const real = { ...childProcess }
    const once = { optionId: 'allow-once', name: 'Yes', kind: 'allow_once' }, no = { optionId: 'reject', name: 'No', kind: 'reject_once' }
    const always = { optionId: 'allow-with-updates', name: "Yes, and don't ask again", kind: 'allow_always' }
    const plan = [{ optionId: 'exit-plan-auto', name: 'auto', kind: 'allow_always' }, { optionId: 'exit-plan-bypass', name: 'bypass', kind: 'allow_always' },
        { optionId: 'exit-plan-default', name: 'manual', kind: 'allow_once' }, no]
    let script = ''
    mock.module('node:child_process', () => ({ ...real, spawn: (_: string, __: string[], options: childProcess.SpawnOptions) => real.spawn(process.execPath, ['-e', script], options) }))
    const picked = async (permissions: string, options: object[], answer?: boolean) => {
        script = askingAdapter(options)
        let asked = 0, text = ''
        const io = { chat: (event: { t: string; response?: string }) => { if (event.t === 'delta') text += event.response }, log: () => {}, ask: async () => { asked++; return answer } } as unknown as Io
        const backend = await start({ cwd: tmpdir(), spec: 'claude/haiku', config: { permissions, effort: 'low', model: '', loop: 0 }, stderr: () => {} }, io)
        try { await backend.say('go') } finally { await backend.close() }
        return { asked, text }
    }
    try {
        expect(await picked('bypass', [once, always, no])).toEqual({ asked: 0, text: 'picked allow-once' })
        expect(await picked('bypass', [always, no])).toEqual({ asked: 0, text: 'picked allow-with-updates' })
        expect(await picked('bypass', plan)).toEqual({ asked: 0, text: 'picked exit-plan-bypass' })
        expect(await picked('auto', plan, true)).toEqual({ asked: 1, text: 'picked exit-plan-auto' })
        expect(await picked('ask', plan, true)).toEqual({ asked: 1, text: 'picked exit-plan-default' })
        expect(await picked('auto', [once, always, no], true)).toEqual({ asked: 1, text: 'picked allow-once' })
        expect(await picked('auto', plan, false)).toEqual({ asked: 1, text: 'picked reject' })
        expect(await picked('auto', [once, no])).toEqual({ asked: 1, text: 'picked cancelled' })
    } finally { mock.module('node:child_process', () => real) }
}, 60_000)

test('claude compacting an idle chat by itself ends again, and one inside a turn does not end the turn', async () => {
    const real = { ...childProcess }
    const script = `
const send = body => process.stdout.write(JSON.stringify({ jsonrpc: '2.0', ...body }) + '\\n')
const update = update => send({ method: 'session/update', params: { sessionId: 'fake', update } })
const _meta = { claudeCode: { toolName: 'compact' } }
const compact = id => {
    update({ sessionUpdate: 'tool_call', toolCallId: id, title: 'Compact conversation', kind: 'think', status: 'in_progress', _meta })
    update({ sessionUpdate: 'tool_call_update', toolCallId: id, status: 'in_progress', _meta })
    update({ sessionUpdate: 'tool_call_update', toolCallId: id, status: 'completed', rawOutput: { trigger: 'auto' }, _meta })
}
const text = text => update({ sessionUpdate: 'agent_message_chunk', messageId: text, content: { type: 'text', text } })
for await (const line of console) {
    const { id, method, params } = JSON.parse(line)
    if (method === 'initialize') send({ id, result: { protocolVersion: 1, agentCapabilities: {} } })
    else if (method === 'session/new') send({ id, result: { sessionId: 'fake', configOptions: [] } })
    else if (method === 'session/prompt') {
        const asked = params.prompt[0].text
        if (asked === 'compact inside') { compact('inside'); text('after') }
        send({ id, result: { stopReason: 'end_turn' } })
        if (asked === 'then idle') setTimeout(() => compact('idle'), 50)
        if (asked === 'then by itself') setTimeout(() => {
            text('woke'); compact('unprompted'); text('still going')
            update({ sessionUpdate: 'usage_update', used: 1, size: 2, cost: { amount: 1, currency: 'USD' } })
        }, 50)
    }
    else if (id !== undefined) send({ id, result: { configOptions: [] } })
}`
    mock.module('node:child_process', () => ({ ...real, spawn: (_: string, __: string[], options: childProcess.SpawnOptions) => real.spawn(process.execPath, ['-e', script], options) }))
    const seen = async (prompt: string) => {
        const events: string[] = [], calls = new Set<string>()
        const io = { chat: (event: { t: string; id?: string; response?: string }) => {
            if (event.t === 'end') events.push('end')
            if (event.t === 'delta') events.push(event.response!)
            if (event.t === 'tool' && !calls.has(event.id!)) { calls.add(event.id!); events.push('compact') }
        }, log: () => {}, ask: async () => undefined } as unknown as Io
        const backend = await start({ cwd: tmpdir(), spec: 'claude/haiku', config: { permissions: 'auto', effort: 'low', model: '', loop: 0 }, stderr: () => {} }, io)
        try { await backend.say(prompt); await Bun.sleep(400) } finally { await backend.close() }
        return events
    }
    try {
        expect(await seen('then idle')).toEqual(['end', 'compact', 'end'])
        expect(await seen('compact inside')).toEqual(['compact', 'after', 'end'])
        expect(await seen('then by itself')).toEqual(['end', 'woke', 'compact', 'still going', 'end'])
    } finally { mock.module('node:child_process', () => real) }
}, 60_000)
