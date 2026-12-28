import { spawn } from 'node:child_process'
import { existsSync, readFileSync } from 'node:fs'
import { Readable, Writable } from 'node:stream'
import * as acp from '@agentclientprotocol/sdk'
import { z } from 'zod'
import { osm } from '../../paths'
import type { Effort, Question } from '../../types'
import { program } from '../programs'
import type { Backend, Io, Picture, Start } from './proto'

// claude and codex speak acp through an adapter, a part of osm.ts, which finds the agent's own program in env
const agents: Record<string, { env?: string, modes: Record<string, string> }> = {
    claude: { env: 'CLAUDE_CODE_EXECUTABLE', modes: { auto: 'auto', bypass: 'bypassPermissions', ask: 'default' } },
    codex: { env: 'CODEX_PATH', modes: { auto: 'agent', bypass: 'agent-full-access', ask: 'read-only' } },
    opencode: { modes: { auto: 'build', bypass: 'build', ask: 'build' } },
}
// opencode has no permission modes; its rules come from config instead, which outranks the user's own.
// denying execute turns code mode off, so mcp tools such as ours are called by name and show as themselves
const rule = (action: string, effect: string) => ({ action, resource: '*', effect })
const rules = (...list: object[]) => ({ permissions: [...list, rule('execute', 'deny')] })
export const opencodeRules: Record<string, object> = { auto: rules(), bypass: rules(rule('*', 'allow')), ask: rules(rule('edit', 'ask'), rule('shell', 'ask')) }
export const ladder = ['none', 'minimal', 'low', 'medium', 'high', 'xhigh', 'max', 'ultra']
// a picked level stays across model switches: the same level when the new model has it, else the nearest one it does
export function nearestEffort(values: string[], wanted: string, fallback?: string) {
    if (values.includes(wanted)) return wanted
    const at = ladder.indexOf(wanted), supported = values.filter(value => ladder.includes(value))
    if (at < 0 || !supported.length) return fallback !== undefined && values.includes(fallback) ? fallback : supported[0] ?? values[0]
    const distance = (value: string) => Math.abs(ladder.indexOf(value) - at)
    return supported.reduce((a, b) => distance(b) < distance(a) ? b : a)
}
type CodexMeta = {
    threadStatus?: { type: string }
}

// both adapters express built-in questions and mcp forms as json schema.
// codex's async questions come the same way, marked in _meta, and the adapter sends the answer back itself.
export async function elicit(params: acp.CreateElicitationRequest, io: Io, signal: AbortSignal, provider: string,
    turnActive: () => boolean = () => true): Promise<acp.CreateElicitationResponse> {
    if (!acp.CreateElicitationRequest.isForm(params)) throw new Error('unsupported elicitation mode')
    const properties = Object.entries(params.requestedSchema.properties ?? {})
    // opencode puts the typed answer to a question in a second field, KEY_custom. here it is one question that also takes text
    const custom = (id: string) => properties.some(([other]) => other === `${id}_custom`) ? `${id}_custom` : undefined
    const questions: Question[] = properties.filter(([id]) => !(id.endsWith('_custom') && custom(id.slice(0, -7)))).map(([id, field]) => {
        let options: Question['options'] = []
        if (acp.ElicitationPropertySchema.isString(field)) {
            options = field.oneOf?.map(o => ({ label: o.title, value: o.const, description: o.description ?? undefined }))
                ?? field.enum?.map(value => ({ label: value, value })) ?? []
        } else if (acp.ElicitationPropertySchema.isArray(field)) {
            options = acp.MultiSelectItems.isTitled(field.items)
                ? field.items.anyOf.map(o => ({ label: o.title, value: o.const, description: o.description ?? undefined }))
                : (field.items as acp.StringMultiSelectItems).enum.map(value => ({ label: value, value }))
        } else if (acp.ElicitationPropertySchema.isBoolean(field)) {
            options = [{ label: 'yes', value: 'true' }, { label: 'no', value: 'false' }]
        }
        // opencode's title is the short header and its description the question
        const [question, header] = provider === 'opencode' && field.description ? [field.description, field.title] : [field.title ?? id, field.description]
        return { id, question: String(question), header: header ? String(header) : undefined, options,
            multiSelect: field.type === 'array', required: params.requestedSchema.required?.includes(id) ?? false, ...(custom(id) ? { freeform: true } : {}) }
    })
    const answers = await io.ask({ t: 'askq', title: `${provider}: ${params.message}`, questions }, signal)
    const asyncQuestion = ((params._meta as { codex?: { delivery?: string } } | undefined)?.codex)?.delivery === 'async'
    if (asyncQuestion && answers !== undefined && (answers !== null || turnActive())) {
        const list = (value: string | string[] | undefined) => value === undefined ? [] : Array.isArray(value) ? value : [value]
        const noteId = (id: string) => properties.find(([, field]) => {
            const codex = (field as any)._meta?.codex
            return codex?.role === 'user_note' && codex?.questionId === id
        })?.[0]
        const parts = properties.flatMap(([id, field]) => {
            if ((field as any)._meta?.codex?.role === 'user_note') return []
            const title = String(field.title ?? id)
            if (answers === null) return [`${title}\n(skipped)`]
            const note = noteId(id)
            const values = [...list(answers[id]), ...note ? list(answers[note]) : []].filter(value => value !== 'None of the above')
            return values.length ? [`${title}\n${values.join(', ')}`] : []
        })
        if (parts.length) io.chat({ t: 'reply', text: parts.join('\n\n') })
    }
    if (answers === undefined) return { action: 'cancel' }
    if (answers === null) return { action: 'decline' }
    const content = Object.fromEntries(properties.filter(([id]) => answers[id]?.length).flatMap(([id, field]) => {
        const answer = answers[id]!
        let values = typeof answer === 'string' ? [answer] : answer
        const other = custom(id), options = questions.find(q => q.id === id)?.options
        const typed = other ? values.filter(value => !options?.some(o => o.value === value)) : []
        values = values.filter(value => !typed.includes(value))
        const value = field.type === 'array' ? values : field.type === 'boolean' ? values[0] === 'true'
            : field.type === 'number' || field.type === 'integer' ? Number(values[0]) : values[0]
        return [...values.length ? [[id, value]] : [], ...typed.length ? [[other!, typed.join(', ')]] : []]
    }))
    z.fromJSONSchema(params.requestedSchema as z.core.JSONSchema.JSONSchema).parse(content)
    return { action: 'accept', content }
}

type ToolUpdate = Extract<acp.SessionUpdate, { sessionUpdate: 'tool_call' | 'tool_call_update' }>
// opencode titles a first report with the tool's name, or a shell's with its command. codex's kind stands in for a name, except where the title says more
const toolName = (provider: string, { name, kind, title, _meta }: acp.ToolCall) =>
    name ?? (provider === 'opencode' ? kind === 'execute' ? 'bash' : title
        : _meta?.is_mcp_tool_call || kind === 'other' || kind === 'think' ? title : kind ?? title)
// codex wraps some arguments, and for reads and edits sends none, only paths or a title
function toolInput(provider: string, name: string, { rawInput, locations, content, title }: ToolUpdate) {
    if (rawInput === undefined) {
        const files = [...locations ?? [], ...content?.filter(c => c.type === 'diff') ?? []]
        return [...new Set(files.map(f => f.path))].join(', ') || (title === name ? undefined : title)
    }
    const input = rawInput as any
    if (provider !== 'codex') return input
    if (input?.type === 'webSearch') return { query: input.query || input.action?.url || input.action?.query || input.action?.queries?.join(', ') }
    return input?.arguments !== undefined && !input.command ? input.arguments : input
}
// claude reports a call before it has written the arguments. later reports of it carry the same id here, to fill in its row
export function toolEvents(provider: string, calls = new Map<string, { id: string, name: string }>()) {
    return (update: ToolUpdate) => {
        if (update.sessionUpdate === 'tool_call') calls.set(update.toolCallId, { id: crypto.randomUUID(), name: toolName(provider, update) })
        else if (update.rawInput === undefined) return
        const call = calls.get(update.toolCallId)
        return call && { t: 'tool' as const, ...call, input: toolInput(provider, call.name, update) }
    }
}

// what a tool produced, as plain text: messages, edits as -/+ lines, minus the markdown fences adapters wrap output in.
// ponytail: an edit shows every old line then every new one, not a real unified diff; fine for the snippets agents edit.
export const toolOutput = (content: acp.ToolCallContent[]) => content.map(c => {
    if (c.type === 'diff') return [`${c.path}`, ...(c.oldText?.split('\n') ?? []).map(l => `- ${l}`), ...c.newText.split('\n').map(l => `+ ${l}`)].join('\n')
    if (c.type === 'content' && c.content.type === 'text') return c.content.text.replace(/^```[\w-]*\n([\s\S]*?)\n?```$/, '$1')
    return ''
}).filter(Boolean).join('\n\n')

// the five-hour plan window of claude's quota snapshot, in the shape the sidebar shows
export function fiveHour(status: any): { percent: number, resets: number } | undefined {
    const meter = status?.pools?.find((p: any) => p?.poolId === 'plan')?.meters?.find((m: any) => m?.meterId === 'five_hour')
    const percent = meter?.usedPercent, resets = typeof meter?.resetsAt === 'string' ? Date.parse(meter.resetsAt) : NaN
    return typeof percent === 'number' && Number.isFinite(percent) && Number.isFinite(resets) ? { percent, resets } : undefined
}

// text and images take turns, so each image stays with the words it came with. a text block of only spaces is refused
export function promptContent(text: string, images: Picture[]) {
    const content: acp.ContentBlock[] = []
    let from = 0
    for (const { at, path, mimeType } of images) {
        const before = text.slice(from, at)
        if (before.trim()) content.push({ type: 'text', text: before })
        content.push({ type: 'image', data: readFileSync(path, 'base64'), mimeType })
        from = at
    }
    const rest = text.slice(from)
    if (rest.trim() || !content.length) content.push({ type: 'text', text: rest })
    return content
}

export const start: Start = async ({ cwd, spec, resume, config, stderr, url }, io) => {
    const [provider, ...rest] = spec.split('/'), model = rest.join('/')   // opencode's own model ids contain slashes
    const agent = agents[provider!]
    if (!agent) throw new Error(`unsupported agent: ${provider}; use claude/model, codex/model or opencode/model`)
    const mode = agent.modes[config.permissions]
    if (mode === undefined) throw new Error('agent.permissions must be auto, ask, or bypass')
    if (!existsSync(cwd)) throw new Error(`no such directory: ${cwd}`)
    const path = agent.env && process.env[agent.env] || await program(provider!, text => io.chat({ t: 'note', id: 'download', text }))
    // opencode's acp runs a private server of its own, which ends when this closes its input
    const command = agent.env ? osm(`acp-${provider}`) : [path, 'acp']
    // the opencode that runs here is the user's own or the pinned one, and neither is osmium's to update
    const env = agent.env ? { [agent.env]: path } : { OPENCODE_CONFIG_CONTENT: JSON.stringify(opencodeRules[config.permissions]), OPENCODE_DISABLE_AUTOUPDATE: '1' }
    const proc = spawn(command[0]!, command.slice(1), { windowsHide: true, env: { ...process.env, ...env }, stdio: 'pipe', cwd })
    proc.stderr.setEncoding('utf8').on('data', stderr)
    proc.stdin.on('error', () => {})   // a dead adapter is reported by its exit
    let closing = false
    const { promise: died, reject: die } = Promise.withResolvers<never>()
    died.catch(() => {})
    // close follows exit once stderr has drained, so its last words are included
    const exited = new Promise<void>(resolve => {
        proc.once('error', error => { die(error); resolve() })
        proc.once('close', (code, signal) => { if (!closing) die(new Error(`${provider} adapter exited (${signal ?? code})`)); resolve() })
    })
    const shutdown = async () => {
        closing = true
        clearTimeout(quiet)
        proc.stdin.end()
        // opencode ignores a polite kill while it sets itself up on its first run, which takes half a minute
        const ask = setTimeout(() => proc.kill(), 3000), force = setTimeout(() => proc.kill('SIGKILL'), 4000) // under a quit's 8s
        await exited
        clearTimeout(ask)
        clearTimeout(force)
        connection.close()
    }
    let prompts = 0, detached = false
    let unprompted = false   // claude starts turns by itself, such as when a background command finishes; no prompt reports their end
    let compacting = ''   // the call for compacting a chat left idle, which claude also starts by itself. nothing but the call reports its end
    const calls = new Map<string, { id: string, name: string }>(), tool = toolEvents(provider!, calls)
    // opencode wakes a session by itself too, when a background job finishes, and nothing marks that turn's end
    // ponytail: ten quiet seconds with no tool running count as the end; use a real one once its acp sends it
    let quiet: ReturnType<typeof setTimeout> | undefined
    const running = new Set<string>()
    const settle = () => {
        clearTimeout(quiet)
        if (provider !== 'opencode' || !unprompted || prompts || running.size) return
        quiet = setTimeout(() => { unprompted = false; io.chat({ t: 'end', error: false }) }, 10_000)
    }
    const connection = acp.client({ name: 'osmium' })
        .onNotification(acp.methods.client.session.update, ({ params: { update } }) => {
            // of opencode's own subagents only the tool calls belong in this chat: their words and context are theirs
            if (update._meta?.['opencode/child-session'] && !update.sessionUpdate.startsWith('tool_call')) return
            if (update.sessionUpdate === 'tool_call' || update.sessionUpdate === 'tool_call_update') {
                if (update.status === 'completed' || update.status === 'failed') running.delete(update.toolCallId)
                else running.add(update.toolCallId)
            }
            const meta = update._meta?.codex as CodexMeta | undefined
            if (meta?.threadStatus) {
                const type = meta.threadStatus.type
                // an active thread with no prompt of ours is a turn the adapter started, such as from an async answer
                if (type === 'active' && !prompts) detached = true
                if (detached && type === 'idle') {
                    detached = false
                    io.chat({ t: 'end', error: false }); void quota()
                }
            }
            const idle = !(prompts || detached || unprompted)
            if (!(prompts || detached) && ['agent_message_chunk', 'agent_thought_chunk', 'tool_call'].includes(update.sessionUpdate)) unprompted = true
            switch (update.sessionUpdate) {
                case 'usage_update':   // only the one that closes a turn has a cost
                    io.chat({ t: 'context', used: update.used, size: update.size })
                    if (!unprompted || prompts || detached || !update.cost) break
                    unprompted = false
                    io.chat({ t: 'end', error: false }); void quota()
                    break
                case 'agent_message_chunk':
                case 'agent_thought_chunk':
                    if (update.content.type === 'text') io.chat({ t: 'delta',
                        id: update.messageId ? `${update.sessionUpdate}:${update.messageId}` : undefined,
                        [update.sessionUpdate === 'agent_message_chunk' ? 'response' : 'think']: update.content.text })
                    break
                case 'tool_call':
                case 'tool_call_update': {
                    const event = tool(update), made = (update._meta?.claudeCode as { toolName?: string } | undefined)?.toolName
                    if (event) io.chat(event)
                    const call = calls.get(update.toolCallId), output = update.content?.length ? toolOutput(update.content) : undefined
                    if (call && (update.status || output !== undefined)) io.chat({ t: 'toolResult', id: call.id, status: update.status ?? undefined, output })
                    if (idle && made === 'compact') compacting = update.toolCallId
                    if (compacting !== update.toolCallId || !['completed', 'failed'].includes(update.status ?? '')) break
                    compacting = ''
                    if (prompts || detached) break
                    unprompted = false
                    io.chat({ t: 'end', error: false })
                    break
                }
                case 'plan': io.chat({ t: 'plan', entries: update.entries.map(({ content, status }) => ({ content, status })) }); break
                case 'notice': io.chat({ t: 'note', text: [update.title, update.description].filter(Boolean).join(': ') }); break
                case 'compaction_update': io.chat({ t: 'note', id: update.compactionId, text: update.status === 'in_progress' ? 'compacting context…'
                    : update.status === 'completed' ? 'context compacted' : `compaction ${update.status}${update.error ? `: ${update.error}` : ''}` }); break
                case 'session_info_update': if (update.title) io.chat({ t: 'title', text: update.title }); break
                case 'available_commands_update': io.chat({ t: 'commands', commands: update.availableCommands.map(({ name, description }) => ({ name, description })) }); break
            }
            settle()
        })
        .onNotification('quota/status_update', (params: unknown) => params, ({ params }) => {
            if (provider !== 'claude') return
            const value = fiveHour(params)
            if (value) io.chat({ t: 'usage', provider: 'claude', ...value })
        })
        .onRequest(acp.methods.client.session.requestPermission, async ({ params, signal }) => {
            const name = params.toolCall.title ?? 'tool', bypass = config.permissions === 'bypass'
            // claude asks about some calls even in bypass mode, and an agent nobody is watching would wait for good
            if (bypass) io.log('allowed, permissions are bypass:', name.slice(0, 300))
            const allow = bypass || await io.ask({ t: 'ask', name, input: params.toolCall.rawInput }, signal)
            if (allow === undefined) return { outcome: { outcome: 'cancelled' } }
            // approving a plan also picks the mode after it, and a plain yes would leave ours
            const option = (allow ? params.options.find(o => o.optionId === `exit-plan-${config.permissions}`) : undefined)
                ?? params.options.find(o => o.kind === (allow ? 'allow_once' : 'reject_once'))
                ?? params.options.find(o => o.kind === (allow ? 'allow_always' : 'reject_always'))!
            return { outcome: { outcome: 'selected', optionId: option.optionId } }
        })
        .onRequest(acp.methods.client.elicitation.create, ({ params, signal }) =>
            elicit(params, io, signal, provider!, () => prompts > 0 || detached))
        .connect(acp.ndJsonStream(Writable.toWeb(proc.stdin), Readable.toWeb(proc.stdout) as unknown as ReadableStream<Uint8Array>))
    const remote = connection.agent
    // a failed quota read only costs the bar its freshness; it must never disturb the turn
    const quota = async () => {
        if (provider !== 'claude') return
        try {
            const value = fiveHour(await remote.request<unknown>('quota/status', {}))
            if (value) io.chat({ t: 'usage', provider: 'claude', ...value })
        } catch (error) { io.log('quota error', String(error)) }
    }
    // a request cut off because the agent is gone is not a failed turn: the next queued message would follow it in and be lost. died reports it
    const orDied = <T>(request: Promise<T>) => request.catch(error => {
        // claude's adapter outlives the claude process under it, but that session is gone for good
        if (error.code === -32002 || /start a new session/.test(error.message)) { die(error); proc.kill() }
        else if (!connection.signal.aborted) throw error
        return died
    })
    // the pipe can close before the exit is known. one with no exit to follow is reported anyway
    void connection.closed.then(() => { if (!closing) setTimeout(() => { die(new Error(`${provider} adapter closed its connection`)); proc.kill() }, 3000) })
    let sessionId: string, takesImages: boolean | undefined, wanted = config.effort
    const steerFailed = (error: unknown) => Object.assign(new Error(error instanceof Error ? error.message : String(error)), { steer: true })
    const once = async (params: acp.PromptRequest) => {
        prompts++; unprompted = false
        clearTimeout(quiet)
        // cleared before end goes out: its handler sends the next queued message, which must be a prompt and not a steer
        const result = await orDied(remote.request(acp.methods.agent.session.prompt, params)).finally(() => { prompts-- })
        running.clear()   // updates of a child still at work stop here, so its calls never report an end
        io.chat({ t: 'end', error: result.stopReason !== 'end_turn' && result.stopReason !== 'cancelled', message: result.stopReason })
        void quota()
    }
    const say = async (text: string, images: Picture[] = [], steer = false) => {
        if (images.length && !takesImages) throw new Error(`${provider} cannot take images, so the message was not sent`)
        const params: acp.PromptRequest = { sessionId, prompt: promptContent(text, images) }
        if (steer && (prompts || detached)) {
            const request = { ...params, _meta: { steering: { idleBehavior: 'promptRequired' } } } as acp.PromptRequest
            let result: { outcome: string }
            try { result = await orDied(remote.request<{ outcome: string }>('_session/steering', request)) }
            catch (error) { throw steerFailed(error) }
            if (result.outcome === 'injected') return
            // the turn ended just before this came. its end already went out, so the message goes back to start a turn of its own
            if (result.outcome === 'promptRequired') throw steerFailed(new Error('the turn had ended'))
            throw steerFailed(new Error('could not deliver the answer'))
        }
        return once(params)
    }
    const setup = async (): Promise<Backend> => {
        const { agentCapabilities } = await remote.request(acp.methods.agent.initialize, {
            protocolVersion: acp.PROTOCOL_VERSION, clientInfo: { name: 'osmium', version: '0.1' },
            clientCapabilities: { elicitation: { form: {} } },
        })
        takesImages = agentCapabilities?.promptCapabilities?.image
        const params: acp.NewSessionRequest = { cwd, mcpServers: url && agentCapabilities?.mcpCapabilities?.http
            ? [{ type: 'http', name: 'osmium', url, headers: [] }] : [] }
        const session = resume
            ? { ...await remote.request(acp.methods.agent.session.resume, { ...params, sessionId: resume }), sessionId: resume }
            : await remote.request(acp.methods.agent.session.new, params)
        sessionId = session.sessionId
        let options = session.configOptions ?? []
        const set = async (configId: string, value: string) => {
            options = (await remote.request(acp.methods.agent.session.setConfigOption, { sessionId, configId, value })).configOptions
        }
        const choices = (option: acp.SessionConfigOption | undefined) => option?.type === 'select'
            ? option.options.flatMap(o => 'options' in o ? o.options : [o]) : []
        // each model publishes its own effort ladder, so this is redone whenever the model changes
        const models = choices(options.find(o => o.id === 'model'))
        // no model means the provider's default, and opencode/big-pickle is short for opencode/opencode/big-pickle
        if (model) await set('model', models.some(o => o.value === model) ? model : models.find(o => o.value.endsWith(`/${model}`))?.value ?? model)
        await set('mode', mode)
        const setEffort = async () => {
            const effort = options.find(o => o.category === 'thought_level')
            if (effort?.type !== 'select') return
            const value = nearestEffort(choices(effort).map(o => o.value), wanted, effort.currentValue)
            if (value !== undefined && value !== effort.currentValue) await set(effort.id, value)
        }
        const sendModels = () => {
            const option = options.find(o => o.id === 'model')
            if (option?.type !== 'select') return
            const thought = options.find(o => o.category === 'thought_level')
            let effort: Effort | undefined
            if (thought?.type === 'select') {
                const rank = (value: string) => { const at = ladder.indexOf(value); return at < 0 ? ladder.length : at }
                effort = { current: thought.currentValue,
                    list: choices(thought).map(({ value, name }) => ({ value, name })).sort((a, b) => rank(a.value) - rank(b.value)) }
            }
            io.chat({ t: 'models', models: { current: option.currentValue,
                list: choices(option).map(({ value, name }) => ({ value, name })), ...(effort && { effort }) } })
        }
        await setEffort()
        io.chat({ t: 'session', id: sessionId, spec })
        sendModels()
        void quota()
        return {
            died,
            say,
            model: async (value: string) => {
                await set('model', value)
                // some models lack a permission mode and drop it; restore ours once it is offered again
                const current = options.find(o => o.id === 'mode')
                if (current?.type === 'select' && current.currentValue !== mode && choices(current).some(o => o.value === mode)) await set('mode', mode)
                await setEffort()
                io.chat({ t: 'session', id: sessionId, spec: `${provider}/${value}` })
                sendModels()
            },
            effort: async (value: string) => {
                const option = options.find(o => o.category === 'thought_level')
                if (option?.type !== 'select' || !choices(option).some(o => o.value === value)) return
                await set(option.id, value)
                wanted = value
                sendModels()
            },
            stop: () => orDied(remote.notify(acp.methods.agent.session.cancel, { sessionId })),
            close: async () => {
                closing = true
                // ask politely, but never let a stuck agent hold up closing its tab
                await Promise.race([remote.request(acp.methods.agent.session.close, { sessionId }).catch(() => {}), exited, new Promise(resolve => setTimeout(resolve, 3000))])
                await shutdown()
            },
        }
    }
    try { return await Promise.race([setup(), died]) }
    catch (error) { await shutdown(); throw error }
}
