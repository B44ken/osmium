import { expect, mock, test } from 'bun:test'
import * as childProcess from 'node:child_process'
import { mkdtemp, rm } from 'node:fs/promises'
import { tmpdir } from 'node:os'
import { join } from 'node:path'
import { elicit, fiveHour, start, toolEvents } from './acp'
import { launch, type Launch } from './launch'
import { Chats, toolLine } from './web/chats'
import { Session } from './web/session'
import type { Io, Question } from './proto'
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
        if (text === 'codexinjected') { reply(id, { result: { outcome: params._meta === undefined ? 'injected' : 'failed' } }); setTimeout(finish, 15); continue }
        if (text === 'failed' || text === 'codexfailed') { reply(id, { result: { outcome: 'failed' } }); setTimeout(finish, 15); continue }
        if (text === 'promptRequired') { reply(id, { result: { outcome: meta ? 'promptRequired' : 'failed' } }); setTimeout(finish, 15); continue }
        if (text === 'newturn') {
            update({ sessionUpdate: 'agent_message_chunk', content: { type: 'text', text: '' }, _meta: { codex: { threadStatus: { type: 'active' } } } })
            reply(id, { result: { outcome: 'startedNewTurn' } })
            finish()
            setTimeout(() => update({ sessionUpdate: 'agent_message_chunk', content: { type: 'text', text: '' }, _meta: { codex: { threadStatus: { type: 'idle' } } } }), 20)
            continue
        }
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
            await backend.say('newturn', [], true)
            await first
            await until(() => ends().length === 2, 'codex startedNewTurn ends')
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
