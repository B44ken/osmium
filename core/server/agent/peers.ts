// agents talking to agents: one JSON action, shared by the endpoint and the agent tool
import { resolve } from 'node:path'
import type { Chats } from './chats'
import type { Client, Session } from './session'

const pool = ['luna', 'nova', 'iris', 'milo', 'otto', 'juno', 'remy', 'cleo', 'hugo', 'vera', 'finn', 'opal', 'ezra', 'wren', 'theo', 'maya', 'arlo', 'jade', 'enzo', 'ruby', 'kai', 'thea', 'nico', 'lark']
const week = 7 * 24 * 60 * 60 * 1000

export const ACTIONS = ['list', 'read', 'message', 'start', 'rename', 'end_loop', 'stop'] as const
export type Action = typeof ACTIONS[number]
export type Caller = { id?: string; name?: string }
export type Outcome = { status: number; body: any }
export type Act = (input: unknown, caller?: Caller) => Promise<Outcome>

export const actionsHint = `actions: ${ACTIONS.join(', ')}`
const bad = (error: string): Outcome => ({ status: 400, body: { error: `${error}; ${actionsHint}` } })
const plain = (value: unknown): value is Record<string, unknown> => typeof value === 'object' && value !== null && !Array.isArray(value)

// an agent nobody is watching keeps going; this only says whether it is in the middle of something
export const busy = (session: Session) => session.status !== 'exited'
    && (session.status === 'working' || session.state.loop || session.state.queued.length > 0 || !!session.state.ask || !!session.state.askq)

// derived from the chat id, so a reopened chat normally keeps its name
export function nameFor(id: string, taken: Set<string>) {
    const start = Number(Bun.hash(id) as bigint % BigInt(pool.length))
    for (let i = 0; ; i++) {
        const round = Math.floor(i / pool.length), name = pool[(start + i) % pool.length]! + (round ? round + 1 : '')
        if (!taken.has(name)) return name
    }
}

// goes in front of the first message each agent process gets; the page never shows it
export const primer = (name: string, url: string, loop = true) => `<osmium>
You are agent "${name}" in osmium, alongside other agents that may run on other providers. Use osmium's own agent tool to list, read, message, start, rename and stop them: osmium_agent, not a built-in tool of a similar name. A message joins the receiver's running turn after its current tool call; when: queue waits for that turn to end, when: interrupt cancels it; messaging a stopped agent reopens it; replies arrive as new messages, so end your turn instead of polling.
Scripts can do the same with curl and JSON: curl -s ${url}/agents -d '{"action":"list"}'
To show the user a picture (png, jpeg, gif or webp), such as a screenshot, copy it to ~/.osm/chats/images/NAME.png, where NAME is letters, digits, - and _, and write ![what it shows](/images/NAME.png) in your reply.
If your shell tool takes a description, always give one: a short plain summary of what the command does. The user sees it in place of the command.
${loop ? `End your loop with that tool, action end_loop, at the end of a turn once nothing is left to do, or you are woken later to continue.\n` : ''}
if you are a root-level agent, try not to do much work yourself. i prefer the root thread not be blocked for more than 1-2 minutes. if you are a subagent, you can still create subagents. i expect a handful of direct children depending on task. as for picking a model, i think about things in 3 tiers, below. bias slightly towards using tier 3, but anyone can spawn anything, however deep.
1. expensive models that can do basically anything. needed for anything that requires "taste". **claude/opus**
2. the next tier down. they can do a lot of things, but can make silly mistakes. **claude/sonnet**
3. cheap grunt work models. these write passable code given instructions with clear contracts. **opencode/deepseek-v4.1-flash**

</osmium>

`

type Create = (id: string, cwd: string, spec?: string, parent?: string, replace?: Session) => Promise<Session>
type Spawn = (session: Session, parent?: { id: string }, sender?: { id: string }) => void
type Deps = { sessions: Map<string, Promise<Session>>; create: Create; chats: Chats; stop: (id: string) => Promise<Session | undefined>; onSpawn?: Spawn }

// a rename, or else the title the chat saves from its first message
const defaultTitle = (rows: { kind: string; text: string }[], queued?: { text: string }[]) => {
    const first = rows.find(row => row.kind === 'user' || row.kind === 'peer') ?? queued?.[0]
    return first ? Array.from(first.text || '[image]').slice(0, 80).join('') : ''
}

export function actions({ sessions, create, chats, stop, onSpawn }: Deps): Act {
    return async (input, caller) => {
        if (!plain(input)) return bad('body: must be a JSON object')
        const action = input.action
        if (typeof action !== 'string') return bad('action: must be a string')
        if (!(ACTIONS as readonly string[]).includes(action)) return bad(`action: unknown action ${JSON.stringify(action)}`)
        if (!caller && input.from !== undefined && typeof input.from !== 'string') return bad('from: must be a string')

        // by id it is a tab being closed, which does not wait for other agents to start
        if (action === 'stop' && typeof input.name === 'string' && input.name !== caller?.id) {
            const session = await stop(input.name)
            if (session) return { status: 200, body: { name: session.name, status: 'stopped' } }
        }

        const all = (await Promise.allSettled(sessions.values())).flatMap(result => result.status === 'fulfilled' ? [result.value] : [])
        const recent = await chats.agents(Date.now() - week)
        const stoppedList = recent.filter(chat => !all.some(session => session.id === chat.id))
        const callerSession = caller ? all.find(session => session.id === caller.id) : undefined
        const from = caller ? callerSession?.name ?? caller.name ?? 'a script' : (typeof input.from === 'string' && input.from) || 'a script'
        const senderSession = caller ? callerSession : all.find(session => session.name === from)
        const senderRef = caller ? senderSession ?? (caller.id ? { id: caller.id } : undefined) : senderSession
        const runningTitle = (session: Session) => session.state.title || defaultTitle(session.state.rows, session.state.queued)
        const stoppedTitle = (chat: { renamed?: string; title: string }) => chat.renamed || chat.title
        const parentName = async (id?: string) => id
            ? all.find(session => session.id === id)?.name ?? recent.find(chat => chat.id === id)?.name ?? (await chats.stored(id))?.name
            : undefined
        const lookup = (name: string) => {
            const key = name.toLowerCase()
            const running = all.find(session => session.name.toLowerCase() === key || session.id === name)
                ?? all.find(session => runningTitle(session).toLowerCase() === key)
            const stopped = !running ? recent.find(chat => chat.name === key || chat.id === name || stoppedTitle(chat).toLowerCase() === key) : undefined
            return { running, stopped }
        }
        const unknown = (name: string): Outcome => ({ status: 404, body: {
            error: `no agent named ${name}; agents: ${[...all.map(session => session.name), ...stoppedList.slice(0, 20).map(chat => chat.name)].join(', ')}`,
        } })

        if (action === 'list') {
            const running = await Promise.all(all.map(async session => {
                const parent = await parentName(session.parent)
                return { id: session.id, name: session.name, title: runningTitle(session), status: session.status, busy: busy(session), model: session.spec || 'default model', cwd: session.cwd, loop: session.state.loop, ...(parent ? { parent } : {}), ...(session.parent ? { parentId: session.parent } : {}) }
            }))
            const stopped = await Promise.all(stoppedList.slice(0, 20).map(async chat => {
                const parent = await parentName(chat.parent)
                return { id: chat.id, name: chat.name, title: stoppedTitle(chat), status: 'stopped', busy: false, model: chat.spec || 'default model', cwd: chat.cwd, loop: !!chat.loop, ...(parent ? { parent } : {}), ...(chat.parent ? { parentId: chat.parent } : {}) }
            }))
            return { status: 200, body: { agents: [...running, ...stopped] } }
        }

        if (action === 'read') {
            if (typeof input.name !== 'string' || !input.name.trim()) return bad('name: must be a non-empty string')
            let last = 20
            if (input.last !== undefined) {
                if (typeof input.last !== 'number' || !Number.isInteger(input.last) || input.last < 0) return bad('last: must be a non-negative integer')
                last = input.last
            }
            const name = input.name, { running, stopped } = lookup(name)
            if (!running && !stopped) return unknown(name)
            const rows = running ? running.state.rows : stopped!.rows
            return { status: 200, body: {
                name: running ? running.name : stopped!.name,
                title: running ? runningTitle(running) : stoppedTitle(stopped!),
                status: running ? running.status : 'stopped',
                loop: running ? running.state.loop : !!stopped!.loop,
                total: rows.length,
                rows: (last ? rows.slice(-last) : []).map(row => ({ kind: row.kind, text: row.text, ...(row.images?.length ? { images: row.images.length } : {}) })),
            } }
        }

        if (action === 'message') {
            if (typeof input.name !== 'string' || !input.name.trim()) return bad('name: must be a non-empty string')
            if (typeof input.text !== 'string') return bad('text: must be a string')
            const text = input.text.trim()
            if (!text) return bad('text: must not be empty')
            const { when, name } = input
            if (when !== undefined && when !== 'queue' && when !== 'interrupt') return bad('when: must be queue or interrupt')
            const { running, stopped } = lookup(name)
            if (!running && !stopped) return unknown(name)
            if (running && running.status !== 'exited') {
                const result = running.receive(from, text, when)
                return { status: 200, body: { name: running.name, status: result.startsWith('queued') ? 'queued' : 'delivered' } }
            }
            const parentOf = (id?: string) => id ? all.find(session => session.id === id) ?? { id } : undefined
            const reopen = async (id: string, cwd: string, spec: string, parent?: string, clients: Client[] = [], replace?: Session): Promise<Outcome> => {
                const session = await create(id, cwd, spec, parent, replace)
                for (const client of clients) { client.data.session = session; session.clients.add(client) }
                session.publish()
                session.receive(from, text)
                onSpawn?.(session, parentOf(parent), senderRef)
                return { status: 200, body: { name: session.name, status: 'reopened' } }
            }
            try {
                if (running) {
                    const clients = [...running.clients]
                    running.clients.clear()
                    return await reopen(running.id, running.cwd, running.spec, running.parent, clients, running)
                }
                return await reopen(stopped!.id, stopped!.cwd, stopped!.spec, stopped!.parent)
            } catch (error) { return { status: 400, body: { error: String(error) } } }
        }

        if (action === 'start') {
            if (typeof input.text !== 'string') return bad('text: must be a string')
            const text = input.text.trim()
            if (!text) return bad('text: must not be empty')
            if (input.model !== undefined && typeof input.model !== 'string') return bad('model: must be a string')
            if (input.cwd !== undefined && typeof input.cwd !== 'string') return bad('cwd: must be a string')
            const model = (input.model as string | undefined) ?? ''
            const cwd = resolve(senderSession?.cwd ?? process.cwd(), (input.cwd as string | undefined) || '.')
            try {
                const session = await create(crypto.randomUUID(), cwd, model, senderRef?.id)
                session.receive(from, senderRef ? `${text}\n\nWhen finished, message the result to ${from}.` : text)
                onSpawn?.(session, senderRef, senderRef)
                return { status: 200, body: { name: session.name } }
            } catch (error) { return { status: 400, body: { error: String(error) } } }
        }

        if (action === 'rename') {
            let name = input.name
            if (name === undefined && caller) name = callerSession?.name ?? caller.name
            if (typeof name !== 'string' || !name.trim()) return bad('name: must be a non-empty string')
            if (typeof input.text !== 'string') return bad('text: must be a string')
            const title = input.text.trim().replace(/\s+/g, ' '), { running, stopped } = lookup(name)
            if (!running && !stopped) return unknown(name)
            if (running) running.rename(title)
            else await chats.amend(stopped!.id, { renamed: title })
            return { status: 200, body: { name: running ? running.name : stopped!.name, title: running ? runningTitle(running) : title || stopped!.title } }
        }

        if (action === 'end_loop') {
            let name = input.name
            if (name === undefined && caller) name = callerSession?.name ?? caller.name
            if (typeof name !== 'string' || !name.trim()) return bad('name: must be a non-empty string')
            const { running, stopped } = lookup(name)
            if (!running && !stopped) return unknown(name)
            if (running) running.endLoop()
            else await chats.amend(stopped!.id, { loop: false })
            return { status: 200, body: { name: running ? running.name : stopped!.name, loop: false } }
        }

        if (action === 'stop') {
            if (typeof input.name !== 'string' || !input.name.trim()) return bad('name: must be a non-empty string')
            const { running, stopped } = lookup(input.name)
            if (!running && !stopped) return unknown(input.name)
            // its own answer would never reach it
            if (running && running.id === caller?.id) return bad('name: you cannot stop yourself; end your turn instead')
            if (running) await stop(running.id)
            return { status: 200, body: { name: running ? running.name : stopped!.name, status: 'stopped' } }
        }
        return bad(`action: unknown action ${JSON.stringify(action)}`)
    }
}

export async function peers(request: Request, url: URL, act: Act): Promise<Response> {
    if (url.pathname !== '/agents' || request.method !== 'POST')
        return Response.json({ error: 'POST JSON to /agents' }, { status: 405 })
    let body: unknown
    try { body = await request.json() } catch { return Response.json({ error: `body: invalid JSON; ${actionsHint}` }, { status: 400 }) }
    const outcome = await act(body)
    return Response.json(outcome.body, { status: outcome.status })
}
