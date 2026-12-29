import { existsSync, readFileSync } from 'node:fs'
import { join } from 'node:path'
import * as acp from '@agentclientprotocol/sdk'
import { z } from 'zod'
import type { Effort, Question } from '../../types'
import { program } from '../programs'
import { logServer, type Backend, type Io, type Picture, type Start } from './proto'
import { modelFor, specFor } from './specs'
import { openWire, runFolder, running as alive, type KeptWire } from './wire'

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
// built-in questions and mcp forms both come as json schema
export async function elicit(params: acp.CreateElicitationRequest, io: Io, signal: AbortSignal): Promise<acp.CreateElicitationResponse> {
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
        const [question, header] = field.description ? [field.description, field.title] : [field.title ?? id, undefined]
        return { id, question: String(question), header: header ? String(header) : undefined, options,
            multiSelect: field.type === 'array', required: params.requestedSchema.required?.includes(id) ?? false, ...(custom(id) ? { freeform: true } : {}) }
    })
    const answers = await io.ask({ t: 'askq', questions }, signal)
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
// a call is reported before its arguments are written. later reports of it carry the same id here, to fill in its row
export function toolEvents(calls = new Map<string, { id: string, name: string }>()) {
    return (update: ToolUpdate) => {
        if (update.sessionUpdate === 'tool_call') calls.set(update.toolCallId, { id: crypto.randomUUID(), name: update.name ?? update.title })
        else if (update.rawInput === undefined) return
        const call = calls.get(update.toolCallId)
        return call && { t: 'tool' as const, ...call, input: update.rawInput }
    }
}

// what a tool produced, as plain text: messages, edits as -/+ lines, minus markdown fences around output.
// ponytail: an edit shows every old line then every new one, not a real unified diff; fine for the snippets agents edit.
export const toolOutput = (content: acp.ToolCallContent[]) => content.map(c => {
    if (c.type === 'diff') return [`${c.path}`, ...(c.oldText?.split('\n') ?? []).map(l => `- ${l}`), ...c.newText.split('\n').map(l => `+ ${l}`)].join('\n')
    if (c.type === 'content' && c.content.type === 'text') return c.content.text.replace(/^```[\w-]*\n([\s\S]*?)\n?```$/, '$1')
    return ''
}).filter(Boolean).join('\n\n')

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

type Client = { update(update: acp.SessionUpdate): void; permission(params: acp.RequestPermissionRequest, signal: AbortSignal): Promise<acp.RequestPermissionResponse>; elicit(params: acp.CreateElicitationRequest, signal: AbortSignal): Promise<acp.CreateElicitationResponse> }
// one opencode runs every agent, each as a session of its own. its rules are fixed when it starts, so other permissions get another one
const shared = new Map<string, ReturnType<typeof run>>()
const closings = new Map<string, Promise<unknown>>()   // a chat opened again at once waits, or its old close would end the new session
type About = { key: string; path: string; permissions: string; at: string }
export type KeptOpencode = About & { wire: KeptWire; capabilities?: acp.AgentCapabilities }
export type KeptAgent = { opencode: string; session: string; options: acp.SessionConfigOption[]; takesImages?: boolean; effort: string; calls: [string, { id: string; name: string }][]; running: string[]; unprompted: boolean }
function run(about: About, kept?: KeptOpencode) {
    const { key, path, permissions, at } = about
    // its acp runs a private server of its own, which ends with it.
    // the opencode that runs here is the user's own or the pinned one, and neither is osmium's to update
    const env = { ...process.env, OPENCODE_CONFIG_CONTENT: JSON.stringify(opencodeRules[permissions]), OPENCODE_DISABLE_AUTOUPDATE: '1' }
    const wire = openWire([path, 'acp'], env, at, kept?.wire)
    let closing = false, users = 0
    const forget = () => { if (shared.get(key) === self) shared.delete(key) }   // the next agent starts another
    const { promise: died, reject: die } = Promise.withResolvers<never>()
    died.catch(() => {})
    const exited = wire.exited.then(reason => { if (!closing) { forget(); die(new Error(`opencode exited (${reason}). ~/.osm/log.txt may say why`)) } })
    const clients = new Map<string, Client>(), early = new Map<string, acp.SessionUpdate[]>()
    const client = (id: unknown) => {
        const found = clients.get(String(id))
        if (!found) throw new Error('no such session')
        return found
    }
    const connection = acp.client({ name: 'osmium' })
        .onNotification(acp.methods.client.session.update, ({ params: { sessionId, update } }) => {
            const found = clients.get(sessionId)
            if (found) found.update(update)
            else if (starting) early.set(sessionId, [...early.get(sessionId) ?? [], update])   // a new session can speak before its id is known here
        })
        .onRequest(acp.methods.client.session.requestPermission, ({ params, signal }) => client(params.sessionId).permission(params, signal))
        .onRequest(acp.methods.client.elicitation.create, ({ params, signal }) => client('sessionId' in params && params.sessionId).elicit(params, signal))
        .connect(wire.stream)
    if (!kept) wire.begin()
    const ready = kept ? Promise.resolve({ agentCapabilities: kept.capabilities }) : Promise.race([died, connection.agent.request(acp.methods.agent.initialize, {
        protocolVersion: acp.PROTOCOL_VERSION, clientInfo: { name: 'osmium', version: '0.1' },
        clientCapabilities: { elicitation: { form: {} }, session: { compaction: {} } },
    })])
    let capabilities = kept?.capabilities
    ready.then(reply => { capabilities = reply.agentCapabilities }, () => {})
    let starting = 0
    const self = {
        connection, died, exited, ready, turns: wire.turns, begin: wire.begin, used: () => users > 0,
        async keep(): Promise<KeptOpencode | undefined> {
            closing = true   // its line going quiet is not its end
            try { return { ...about, wire: await wire.keep(), capabilities } }
            catch (error) { logServer(`restart: can not leave opencode running: ${error}`) }
        },
        join() { users++; starting++ },
        // what a session said before now is told first
        listen(id: string, found: Client) { clients.set(id, found); for (const update of early.get(id) ?? []) found.update(update); early.delete(id) },
        started() { if (!--starting) early.clear() },
        // the last agent to leave ends it
        async leave(id?: string) {
            if (id) clients.delete(id)
            if (--users) return
            closing = true
            forget()
            await wire.end()
            connection.close()
        },
    }
    return self
}

// a server that restarts leaves opencode running for the next one, which gets these
export const keepAll = async () => (await Promise.all([...shared.values()].map(opencode => opencode.keep()))).filter(kept => !!kept)
export function adoptAll(kept: KeptOpencode[]) {
    for (const one of kept) try {
        if (!alive(one.wire)) throw new Error('it has ended')
        shared.set(one.key, run(one, one))
        logServer(`took over opencode ${one.wire.pid}`)
    } catch (error) { logServer(`could not take over opencode ${one.wire.pid}: ${error}`) }
    return (key: string) => shared.has(key)
}
// only once every agent listens again, so none misses what was said meanwhile
export const beginAll = () => { for (const opencode of [...shared.values()]) if (opencode.used()) opencode.begin(); else { opencode.join(); void opencode.leave() } }

export const start: Start = async ({ cwd, spec, resume, config, url, kept }, io) => {
    if (!opencodeRules[config.permissions]) throw new Error('agent.permissions must be auto, ask, or bypass')
    if (!kept && !existsSync(cwd)) throw new Error(`no such directory: ${cwd}`)
    if (resume && !kept) await closings.get(resume)
    let key = kept?.opencode ?? ''
    if (!kept) {
        const path = await program('opencode', text => io.chat({ t: 'note', id: 'download', text })), permissions = config.permissions
        key = `${permissions} ${path}`
        // the port lets the next server find it. the rest is new each time, as an old one may still be closing
        if (!shared.has(key)) shared.set(key, run({ key, path, permissions, at: join(runFolder, `opencode-${url ? new URL(url).port : process.pid}-${crypto.randomUUID().slice(0, 8)}`) }))
    }
    const opencode = shared.get(key)!, { connection, died, exited } = opencode
    opencode.join()
    let prompts = 0
    let unprompted = kept?.unprompted ?? false   // a turn opencode began by itself
    const calls = new Map<string, { id: string, name: string }>(kept?.calls), tool = toolEvents(calls)
    // opencode wakes a session by itself too, when a background job finishes, and nothing marks that turn's end
    // ponytail: ten quiet seconds with no tool running count as the end; use a real one once its acp sends it
    let quiet: ReturnType<typeof setTimeout> | undefined
    const running = new Set<string>(kept?.running)
    const settle = () => {
        clearTimeout(quiet)
        if (!unprompted || prompts || running.size) return
        quiet = setTimeout(() => { unprompted = false; io.chat({ t: 'end', error: false }) }, 10_000)
    }
    const client: Client = {
        update(update) {
            // of opencode's own subagents only the tool calls belong in this chat: their words and context are theirs
            if (update._meta?.['opencode/child-session'] && !update.sessionUpdate.startsWith('tool_call')) return
            if (update.sessionUpdate === 'tool_call' || update.sessionUpdate === 'tool_call_update') {
                if (update.status === 'completed' || update.status === 'failed') running.delete(update.toolCallId)
                else running.add(update.toolCallId)
            }
            if (!prompts && ['agent_message_chunk', 'agent_thought_chunk', 'tool_call'].includes(update.sessionUpdate)) unprompted = true
            switch (update.sessionUpdate) {
                case 'usage_update': io.chat({ t: 'context', used: update.used, size: update.size }); break
                case 'agent_message_chunk':
                case 'agent_thought_chunk':
                    if (update.content.type === 'text') io.chat({ t: 'delta',
                        id: update.messageId ? `${update.sessionUpdate}:${update.messageId}` : undefined,
                        [update.sessionUpdate === 'agent_message_chunk' ? 'response' : 'think']: update.content.text })
                    break
                case 'tool_call':
                case 'tool_call_update': {
                    const event = tool(update)
                    if (event) io.chat(event)
                    const call = calls.get(update.toolCallId), output = update.content?.length ? toolOutput(update.content) : undefined
                    if (call && (update.status || output !== undefined)) io.chat({ t: 'toolResult', id: call.id, status: update.status ?? undefined, output })
                    break
                }
                case 'plan': io.chat({ t: 'plan', entries: update.entries.map(({ content, status }) => ({ content, status })) }); break
                case 'compaction_update': io.chat({ t: 'note', id: update.compactionId, text: update.status === 'in_progress' ? 'compacting context…'
                    : update.status === 'completed' ? 'context compacted' : `compaction ${update.status}${update.error ? `: ${update.error}` : ''}` }); break
                case 'session_info_update': {
                    if (update.title) io.chat({ t: 'title', text: update.title })
                    // a failed model call waiting to be tried again would otherwise look like a hang
                    const retry = update._meta?.['opencode/retry'] as { error?: { message?: string } } | null | undefined
                    if (retry) io.chat({ t: 'note', id: 'retry', text: `retrying: ${retry.error?.message ?? 'the model call failed'}` })
                    break
                }
                case 'available_commands_update': io.chat({ t: 'commands', commands: update.availableCommands.map(({ name, description }) => ({ name, description })) }); break
            }
            settle()
        },
        async permission(params, signal) {
            const name = params.toolCall.title ?? 'tool', bypass = config.permissions === 'bypass'
            // a user's own rules may still ask in bypass mode, and an agent nobody is watching would wait for good
            if (bypass) io.log('allowed, permissions are bypass:', name.slice(0, 300))
            const allow = bypass || await io.ask({ t: 'ask', name, input: params.toolCall.rawInput }, signal)
            if (allow === undefined) return { outcome: { outcome: 'cancelled' } }
            const option = params.options.find(o => o.kind === (allow ? 'allow_once' : 'reject_once'))
                ?? params.options.find(o => o.kind === (allow ? 'allow_always' : 'reject_always'))!
            return { outcome: { outcome: 'selected', optionId: option.optionId } }
        },
        elicit: (params, signal) => elicit(params, io, signal),
    }
    const remote = connection.agent
    // a request cut off because the agent is gone is not a failed turn: the next queued message would follow it in and be lost. died reports it
    const orDied = <T>(request: Promise<T>) => request.catch(error => {
        if (!connection.signal.aborted) throw error
        return died
    })
    let sessionId = '', takesImages: boolean | undefined, wanted = kept?.effort ?? config.effort
    const steerFailed = (error: unknown) => Object.assign(new Error(error instanceof Error ? error.message : String(error)), { steer: true })
    const turn = async (request: Promise<acp.PromptResponse>) => {
        prompts++; unprompted = false
        clearTimeout(quiet)
        // cleared before end goes out: its handler sends the next queued message, which must be a prompt and not a steer
        const result = await orDied(request).finally(() => { prompts-- })
        running.clear()   // updates of a child still at work stop here, so its calls never report an end
        io.chat({ t: 'end', error: result.stopReason !== 'end_turn' && result.stopReason !== 'cancelled', message: result.stopReason })
    }
    const say = async (text: string, images: Picture[] = [], steer = false) => {
        if (images.length && !takesImages) throw new Error('opencode cannot take images, so the message was not sent')
        const params: acp.PromptRequest = { sessionId, prompt: promptContent(text, images) }
        if (steer && prompts) {
            let result: { outcome: string }
            try { result = await orDied(remote.request<{ outcome: string }>('_session/steering', params)) }
            catch (error) { throw steerFailed(error) }
            if (result.outcome === 'injected') return
            // the turn ended just before this came. its end already went out, so the message goes back to start a turn of its own
            if (result.outcome === 'promptRequired') throw steerFailed(new Error('the turn had ended'))
            throw steerFailed(new Error('could not deliver the answer'))
        }
        return turn(remote.request(acp.methods.agent.session.prompt, params))
    }
    const setup = async (): Promise<Backend> => {
        let options: acp.SessionConfigOption[] = [], reopened = true
        const open = async () => {
            const { agentCapabilities } = await opencode.ready
            takesImages = agentCapabilities?.promptCapabilities?.image
            const params: acp.NewSessionRequest = { cwd, mcpServers: url && agentCapabilities?.mcpCapabilities?.http
                ? [{ type: 'http', name: 'osmium', url, headers: [] }] : [] }
            // a session opencode does not have, such as one of the claude or codex adapters', is begun again
            const old = resume?.startsWith('ses_') ? await orDied(remote.request(acp.methods.agent.session.resume, { ...params, sessionId: resume })).catch(error => {
                io.log('could not resume', resume, String(error))
            }) : undefined
            reopened = !!old
            const session = old ? { ...old, sessionId: resume! } : await remote.request(acp.methods.agent.session.new, params)
            sessionId = session.sessionId
            opencode.listen(sessionId, client)
            options = session.configOptions ?? []
        }
        if (kept) {
            sessionId = kept.session; options = kept.options; takesImages = kept.takesImages
            opencode.listen(sessionId, client)
            for (const ending of opencode.turns(sessionId)) void turn(ending).catch(error => io.chat({ t: 'end', error: true, message: String(error) }))
        } else await open()
        const set = async (configId: string, value: string) => {
            options = (await remote.request(acp.methods.agent.session.setConfigOption, { sessionId, configId, value })).configOptions
        }
        const choices = (option: acp.SessionConfigOption | undefined) => option?.type === 'select'
            ? option.options.flatMap(o => 'options' in o ? o.options : [o]) : []
        const models = () => choices(options.find(o => o.id === 'model')).map(o => o.value)
        const pick = async (name: string) => {
            const found = modelFor(name, models())
            if (found === undefined) throw new Error(`opencode does not offer ${name}. connect its provider with \`osm opencode auth login\`, or pick another model`)
            if (found) await set('model', found)
        }
        if (spec && !kept) await pick(spec).catch(async error => {
            if (!resume) throw error
            io.chat({ t: 'note', text: `${error.message}. using the default model` })
            await pick(config.model).catch(() => {})
        })
        if (!kept && choices(options.find(o => o.id === 'mode')).some(o => o.value === 'build')) await set('mode', 'build')
        // each model publishes its own effort ladder, so this is redone whenever the model changes
        const setEffort = async () => {
            const effort = options.find(o => o.category === 'thought_level')
            if (effort?.type !== 'select') return
            const value = nearestEffort(choices(effort).map(o => o.value), wanted, effort.currentValue)
            if (value !== undefined && value !== effort.currentValue) await set(effort.id, value)
        }
        const current = () => options.find(o => o.id === 'model')?.currentValue as string | undefined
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
            // only the model in use: the picker lists its own, and hundreds would go out with every change
            const list = choices(option).filter(o => o.value === option.currentValue)
                .map(({ value, name }) => ({ value: specFor(value), name: name.split(' / ').at(-1)! }))
            io.chat({ t: 'models', models: { current: specFor(option.currentValue), list, ...(effort && { effort }) } })
        }
        const sendSession = (fresh?: boolean) => io.chat({ t: 'session', id: sessionId, spec: specFor(current() ?? ''), ...(fresh && { fresh }) })
        if (!kept) {
            await setEffort()
            sendSession(!!resume && !reopened)
            sendModels()
        }
        return {
            died,
            say,
            model: async (value: string) => {
                await pick(value)
                await setEffort()
                sendSession()
                sendModels()
            },
            effort: async (value: string) => {
                const option = options.find(o => o.category === 'thought_level')
                if (option?.type !== 'select' || !choices(option).some(o => o.value === value)) return
                await set(option.id, value)
                wanted = value
                sendModels()
            },
            keep: () => ({ opencode: key, session: sessionId, options, takesImages, effort: wanted, calls: [...calls], running: [...running], unprompted }),
            async stop() {
                // opencode ignores this for a turn it began by itself, unless a prompt has joined that turn
                // ponytail: nothing says when it has. one cancelled within the same few ms is dropped, and that turn runs on
                const joined = !prompts && unprompted ? say('This turn was stopped.') : undefined
                if (joined) await Promise.race([joined, new Promise(resolve => setTimeout(resolve, 200))])
                await Promise.all([joined, orDied(remote.notify(acp.methods.agent.session.cancel, { sessionId }))])
            },
            close: async () => {
                clearTimeout(quiet)
                // ask politely, but never let a stuck agent hold up closing its tab
                const closed = Promise.race([remote.request(acp.methods.agent.session.close, { sessionId }).catch(() => {}), exited, new Promise(resolve => setTimeout(resolve, 3000))])
                closings.set(sessionId, closed)
                await closed
                if (closings.get(sessionId) === closed) closings.delete(sessionId)
                await opencode.leave(sessionId)
            },
        }
    }
    try { return await Promise.race([setup(), died]) }
    catch (error) {
        if (sessionId) void remote.request(acp.methods.agent.session.close, { sessionId }).catch(() => {})
        void opencode.leave(sessionId)
        throw error
    } finally { opencode.started() }
}
