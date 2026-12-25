// agents talking to agents, as plain rest: anything that can run curl can take part
import { resolve } from 'node:path'
import type { Chats } from './chats'
import type { Client, Session } from './session'

const pool = ['luna', 'nova', 'iris', 'milo', 'otto', 'juno', 'remy', 'cleo', 'hugo', 'vera', 'finn', 'opal', 'ezra', 'wren', 'theo', 'maya', 'arlo', 'jade', 'enzo', 'ruby', 'kai', 'thea', 'nico', 'lark']
const week = 7 * 24 * 60 * 60 * 1000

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
You are agent "${name}" in osmium, alongside other agents that may run on other providers. Reach them over http with curl ${url}:
GET /agents - list agents
GET /agents/NAME - their status and transcript
POST /agents/NAME?from=${name} - message an agent, text in body. add &interrupt=true to stop its current turn and deliver right away
PUT /agents/NAME - retitle an agent to the body
${loop ? `DELETE /agents/${name}/loop - end your loop. do this at the end of a turn once nothing is left to do, or you are woken later to continue\n` : ''}POST /agents?from=${name}&model=PROVIDER/MODEL&cwd=DIR - start an agent, prompt in body. model and cwd are optional. providers: claude, codex, opencode, such as claude/sonnet or opencode/big-pickle; a provider alone uses its default model
Messaging a stopped agent reopens it.
Otherwise messages are delivered when the recipient is idle. Replies reach you as new messages, so end your turn instead of polling.

if you are a root-level agent, try not to do much work yourself. i prefer the root thread not be blocked for more than 1-2 minutes. if you are a subagent, you can still create subagents. i expect a handful of direct children depending on task. as for picking a model, i think about things in 3 tiers, below. bias slightly towards using tier 3, but anyone can spawn anything, however deep.
1. expensive models that can do basically anything. needed for anything that requires "taste". **claude/opus**
2. the next tier down. they can do a lot of things, but can make silly mistakes. **claude/sonnet**
3. cheap grunt work models. these write passable code given instructions with clear contracts. **opencode/deepseek-v4.1-flash**

</osmium>

`

type Create = (id: string, cwd: string, spec?: string, parent?: string, replace?: Session) => Promise<Session>
type Spawn = (session: Session, parent?: { id: string }, sender?: { id: string }) => void

export async function peers(request: Request, url: URL, sessions: Map<string, Promise<Session>>, create: Create, chats: Chats, onSpawn?: Spawn): Promise<Response> {
    const all = (await Promise.allSettled(sessions.values())).flatMap(r => r.status === 'fulfilled' ? [r.value] : [])
    const reply = (text: string, status = 200) => new Response(`${text}\n`, { status })
    const name = decodeURIComponent(url.pathname.split('/')[2] ?? ''), from = url.searchParams.get('from') || 'a script'   // '' would pass for the person
    const loop = (s: Session) => `loop ${s.state.loop ? 'on' : 'off'}`
    const running = all.find(s => s.name === name.toLowerCase() || s.id === name) ?? (name ? all.find(s => s.state.title.toLowerCase() === name.toLowerCase()) : undefined)
    const recent = await chats.agents(Date.now() - week)
    const stopped = !running && name
        ? recent.find(chat => chat.name === name.toLowerCase() || chat.id === name || (chat.renamed || chat.title).toLowerCase() === name.toLowerCase())
        : undefined
    const stoppedList = recent.filter(chat => !all.some(s => s.id === chat.id))
    if (name && !running && !stopped)
        return reply(`no agent named ${name}; agents: ${[...all.map(s => s.name), ...stoppedList.slice(0, 20).map(c => c.name)].join(', ')}`, 404)

    if (request.method === 'GET') return reply(running
        ? `${running.name} is ${running.status}, ${loop(running)}\n\n${running.state.rows.map(r => `${r.kind}: ${'[image] '.repeat(r.images?.length ?? 0)}${r.text}`).join('\n\n')}`
        : stopped
            ? `${stopped.name} is stopped, loop ${stopped.loop ? 'on' : 'off'}\n\n${stopped.rows.map(r => `${r.kind}: ${'[image] '.repeat(r.images?.length ?? 0)}${r.text}`).join('\n\n')}`
            : [...all.map(s => `${s.name}${s.state.title && ` (${s.state.title})`}: ${s.status}, ${s.spec || 'default model'}, ${s.cwd}, ${loop(s)}`),
                ...stoppedList.slice(0, 20).map(chat => `${chat.name} (${chat.renamed || chat.title}): stopped, ${chat.spec || 'default model'}, ${chat.cwd}`)].join('\n'))
    if (request.method === 'PUT') {
        if (!running && !stopped) return reply('use GET, POST or PUT', 405)
        const title = (await request.text()).trim().replace(/\s+/g, ' ')
        if (running) running.rename(title)
        else await chats.amend(stopped!.id, { renamed: title })
        return reply('ok')
    }
    if (request.method === 'DELETE' && running && url.pathname.split('/')[3] === 'loop') { running.endLoop(); return reply('ok') }
    if (request.method !== 'POST') return reply('use GET, POST or PUT', 405)

    const text = (await request.text()).trim()
    if (!text) return reply('the request body is empty', 400)
    if (running && running.status !== 'exited') return reply(running.receive(from, text, url.searchParams.get('interrupt') === 'true'))

    const sender = all.find(s => s.name === from)
    const parentOf = (id?: string) => id ? all.find(s => s.id === id) ?? { id } : undefined
    const reopen = async (id: string, cwd: string, spec: string, parent?: string, clients: Client[] = [], replace?: Session) => {
        const session = await create(id, cwd, spec, parent, replace)
        for (const client of clients) { client.data.session = session; session.clients.add(client) }
        session.publish()
        session.receive(from, text)
        onSpawn?.(session, parentOf(parent), sender)
        return reply(`reopened ${session.name}`)
    }
    try {
        if (running) {
            const clients = [...running.clients]
            running.clients.clear()
            return await reopen(running.id, running.cwd, running.spec, running.parent, clients, running)
        }
        if (stopped) return await reopen(stopped.id, stopped.cwd, stopped.spec, stopped.parent)
        const cwd = resolve(sender?.cwd ?? process.cwd(), url.searchParams.get('cwd') || '.')
        const session = await create(crypto.randomUUID(), cwd, url.searchParams.get('model') ?? '', sender?.id)
        session.receive(from, sender ? `${text}\n\nWhen finished, message the result to ${from}.` : text)
        onSpawn?.(session, sender, sender)
        return reply(`started ${session.name}`)
    } catch (error) { return reply(String(error), 400) }
}
