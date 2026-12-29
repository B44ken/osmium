import { mkdirSync, readFileSync, readdirSync, rmSync, writeFileSync } from "node:fs"
import { homedir } from "node:os"
import { join } from "node:path"
import { load } from "../../config"
import type { Settings } from "../../types"
import { atomicWrite } from "../files"
import { Chats } from "./chats"
import { Session, type KeptSession } from "./session"
import { adoptAll, beginAll, keepAll, type KeptOpencode } from "./acp"
import { endStale, runFolder } from "./wire"
import { launch as launchAgent } from "./launch"
import { logServer } from "./proto"
import { actions, nameFor, peers } from "./peers"
import { tool } from "./tool"
import { Models } from "./models"
import index from "../../client/agent/index.html"
import model from "../../client/editor/model.html"

// lets the all-in-one shell add its own pages and sockets behind the same origin checks
export type Handler = { open?(ws: any): void; message?(ws: any, message: string | Buffer): void; close?(ws: any): void }
export type Extend = (request: Request, url: URL, server: Bun.Server<any>) => Promise<Response | undefined | 'upgraded'>

export function serveAgent({ port, extend, home = homedir(), launch = launchAgent, onSpawn, onSession, loop }: { port: number; extend: Extend; home?: string; launch?: typeof launchAgent; onSpawn?: (session: Session, parent?: { id: string }, sender?: { id: string }) => void; onSession?: (session: Session) => void; loop?: number }) {
    const chats = new Chats(home)
    const modelList = new Models({ home, ids: () => load().agent.models ?? [] })
    const sessions = new Map<string, Promise<Session>>(), names = new Map<string, string>()
    const ended = new WeakSet<Session>(), owners = new WeakMap<Session, Promise<Session>>()
    let closing = false
    const stopSession = async (session: Session, code = 4000) => {
        ended.add(session)
        const clients = [...session.clients]
        session.clients.clear()
        for (const client of clients) client.close(code, code === 4000 ? 'agent stopped' : 'server stopping')
        names.delete(session.id)
        await session.close()
    }
    let naming: Promise<unknown> = Promise.resolve()
    const create = (id: string, cwd: string, spec = '', parent?: string, replace?: Session, kept?: KeptSession): Promise<Session> => {
        const existing = sessions.get(id)
        if (existing && (!replace || existing !== owners.get(replace))) return existing
        let stale: Promise<void> | undefined
        if (existing) {
            sessions.delete(id)
            stale = replace!.close().then(() => {}, () => {})
        }
        const started: Promise<Session> = naming.then(async () => {
            if (stale) await stale
            const saved = await chats.stored(id)
            const taken = new Set([...names].filter(([other]) => sessions.has(other)).map(([, name]) => name))
            for (const chat of await chats.agents(Date.now() - 7 * 24 * 60 * 60 * 1000)) taken.add(chat.name!)
            const name = saved?.name ?? kept?.state.name ?? names.get(id) ?? nameFor(id, taken)
            names.set(id, name)
            const session: Session = new Session(id, cwd, chats, name, loop, parent ?? saved?.parent, next => {
                const clients = [...session.clients]
                session.clients.clear()
                void create(id, cwd, next, session.parent, session).then(fresh => {
                    for (const client of clients) { client.data.session = fresh; fresh.clients.add(client) }
                    fresh.publish()
                }, () => {})
            }, replace?.effort)
            session.spec = spec
            return session.start(launch, `http://127.0.0.1:${server.port}`, kept)
        })
        naming = started.then(() => {}, () => {})
        sessions.set(id, started)
        started.catch(() => { if (sessions.get(id) === started) sessions.delete(id) })
        started.then(session => { owners.set(session, started); onSession?.(session) }, () => {})
        void started.then(() => chats.touch(id), () => {})
        return started
    }
    const stopOne = async (id: string) => {
        const session = await sessions.get(id)
        if (session) { sessions.delete(id); await stopSession(session) }
        return session
    }
    const act = actions({ sessions, create, chats, stop: stopOne, onSpawn })
    const stop = async () => {
        closing = true
        await Promise.all([...sessions.values()].map(async session => stopSession(await session, 1012)))
        await server.stop(true)
    }
    // a restart: every agent goes on working, and is found again by the next server through this file
    type Left = { opencodes: KeptOpencode[]; agents: { id: string; cwd: string; spec: string; parent?: string; working: boolean; kept?: KeptSession }[] }
    const leftAt = join(runFolder, `${port}.json`)
    const leave = async () => {
        closing = true
        const live = (await Promise.allSettled(sessions.values())).flatMap(r => r.status === 'fulfilled' && r.value.status !== 'exited' ? [r.value] : [])
        logServer(`restart: ${live.length} agents to leave running`)
        for (const session of live) { for (const client of session.clients) client.close(1012, 'server restarting'); session.clients.clear() }
        const opencodes = await keepAll(), agents: Left['agents'] = []
        for (const session of live) {
            const working = session.status === 'working' && !session.stopping, own = await session.keep()
            const kept = opencodes.some(one => one.key === own?.agent.opencode) ? own : undefined
            if (!kept) void session.close().catch(() => {})   // it begins again from its chat
            agents.push({ id: session.id, cwd: session.cwd, spec: session.spec, parent: session.parent, working, kept })
        }
        mkdirSync(runFolder, { recursive: true, mode: 0o700 })
        writeFileSync(leftAt, JSON.stringify({ opencodes, agents } satisfies Left), { mode: 0o600 })
        logServer(`restart: left ${agents.filter(agent => agent.kept).length} of ${agents.length} agents running`)
        await server.stop(true)
    }
    const takeOver = async () => {
        let left: Left | undefined
        try { left = JSON.parse(readFileSync(leftAt, 'utf8')) } catch {}
        rmSync(leftAt, { force: true })   // good for once
        const found = adoptAll(left?.opencodes ?? []), taken = new Set(left?.opencodes.filter(one => found(one.key)).map(one => one.at))
        try { for (const name of readdirSync(runFolder)) if (name.startsWith(`opencode-${port}-`) && name.endsWith('.json') && !taken.has(join(runFolder, name.slice(0, -5)))) endStale(join(runFolder, name.slice(0, -5))) } catch {}
        const agents = (left?.agents ?? []).map(agent => ({ ...agent, kept: agent.kept && found(agent.kept.agent.opencode) ? agent.kept : undefined }))
        await Promise.allSettled(agents.map(async ({ id, cwd, spec, parent, working, kept }) => {
            const session = await create(id, cwd, spec, parent, undefined, kept)
            // what waits in its queue sets it going too
            if (working && !kept && !session.state.queued.length) session.receive('osmium', 'A restart of osmium cut your turn off. Continue where you were.')
        }))
        beginAll()
        if (left) logServer(`took over ${agents.filter(agent => agent.kept).length} agents. ${agents.filter(agent => !agent.kept).length} begin again from their chats`)
    }
    const server = Bun.serve({
        hostname: '127.0.0.1', port,
        routes: { '/agent': index, '/model': model },
        async fetch(request, server) {
            const url = new URL(request.url)
            // local means this machine, whichever port a tunnel or proxy put in front of it; other names stop dns rebinding.
            const origin = request.headers.get('origin')
            const local = url.hostname === '127.0.0.1' || url.hostname === 'localhost'
            if (!local || (origin && origin !== url.origin)) return new Response('forbidden', { status: 403 })
            const response = await extend(request, url, server)
            if (response === 'upgraded') return
            if (response) return response
            // whatever began now would be cut off within seconds; pages keep trying until the next server is up
            if (closing) return new Response('stopping', { status: 503 })
            if (url.pathname === '/models') return Response.json(modelList.groups())
            if (url.pathname === '/settings') {
                const { font } = load()
                return Response.json({ mono: font.mono, size: font.sizes.agent ?? font.size } satisfies Pick<Settings, 'mono' | 'size'>)
            }
            if (url.pathname === '/font' && request.method === 'POST') {
                const { size, type = 'agent' } = await request.json()
                if (!['agent', 'edit', 'term'].includes(type)) return new Response('bad type', { status: 400 })
                const file = Bun.file(`${home}/.osm/osm.yaml`)
                const config: any = await file.exists() ? Bun.YAML.parse(await file.text()) ?? {} : {}
                config.font ??= {}; config.font.sizes ??= {}
                config.font.sizes[type] = Math.min(48, Math.max(6, Math.round(size)))
                await atomicWrite(file.name!, Bun.YAML.stringify(config, null, 2) + '\n')
                return Response.json({ size: config.font.sizes[type] })
            }
            if (url.pathname === '/agents' || url.pathname.startsWith('/agents/')) return peers(request, url, act)
            if (url.pathname === '/mcp') return tool(request, act, async opencode => {
                const live = (await Promise.allSettled(sessions.values())).flatMap(r => r.status === 'fulfilled' ? [r.value] : [])
                return live.find(session => session.session === opencode)
            })
            if (url.pathname === '/chats') return Response.json(await chats.list(url.searchParams.get('cwd') ?? process.cwd()))
            if (url.pathname.startsWith('/images/')) {
                const name = url.pathname.slice('/images/'.length), file = Bun.file(chats.image(name))
                return /^[\w-]+\.\w+$/.test(name) && await file.exists() ? new Response(file) : new Response('not found', { status: 404 })
            }
            if (url.pathname === '/session') {
                const id = url.searchParams.get('id')!, cwd = chats.cwd(url.searchParams.get('cwd') ?? process.cwd())
                // only a socket opens an agent, so a DELETE from an older page does not start one
                if (request.headers.get('upgrade')?.toLowerCase() !== 'websocket') return new Response('websocket required', { status: 400 })
                if (!sessions.has(id)) void create(id, cwd, url.searchParams.get('spec') ?? '')
                const session = await sessions.get(id)!
                if (server.upgrade(request, { data: { session, viewing: false } as any })) return
                return new Response('websocket required', { status: 400 })
            }
            return new Response('not found', { status: 404 })
        },
        websocket: {
            maxPayloadLength: 1 << 28,   // a message carries its images, and the default closes the socket at 16 MB
            open(client: any) {
                if (client.data.handler) return client.data.handler.open?.(client)
                const session = client.data.session
                session.clients.add(client)
                session.publish()
            },
            message(client: any, message: string | Buffer) { if (client.data.handler) return client.data.handler.message?.(client, message); client.data.session.command(JSON.parse(message.toString()), client) },
            // a page leaving stops nothing: only closing its tab (`stop` in peers.ts) does
            close(client: any) {
                if (client.data.handler) return client.data.handler.close?.(client)
                const session = client.data.session
                session.clients.delete(client)
                session.detach(client)
            },
        },
    })
    void takeOver()
    return { server, chats, sessions, stop, leave }
}

// agents share this process, so one agent's stray error must not take the others down
export const surviveErrors = () => {
    for (const event of ['uncaughtException', 'unhandledRejection']) process.on(event, error => console.error(event, error))
}
