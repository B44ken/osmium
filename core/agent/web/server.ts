import { homedir } from "node:os"
import { load } from "../../config"
import { Chats, atomicWrite } from "./chats"
import { Session } from "./session"
import { launch as launchAgent } from "../launch"
import type { Usage } from "../proto"
import { actions, nameFor, peers } from "./peers"
import { tool } from "./tool"
import { Models } from "./models"
import index from "./index.html"

// lets the all-in-one shell add its own pages and sockets behind the same origin checks
export type Handler = { open?(ws: any): void; message?(ws: any, message: string | Buffer): void; close?(ws: any): void }
export type Extend = (request: Request, url: URL, server: Bun.Server<any>) => Promise<Response | undefined | 'upgraded'>

// an agent nobody is watching keeps going; this only says whether it is in the middle of something
export const busy = (session: Session) => session.status !== 'exited'
    && (session.status === 'working' || session.state.loop || session.state.queued.length > 0 || !!session.state.ask || !!session.state.askq)

export function serveAgent({ port = 7224, home = homedir(), launch = launchAgent, extend = undefined as Extend | undefined, onSpawn = undefined as ((session: Session, parent?: { id: string }, sender?: { id: string }) => void) | undefined, onUsage = undefined as ((usage: Usage) => void) | undefined, onTurn = undefined as ((session: Session) => void) | undefined, onSession = undefined as ((session: Session) => void) | undefined, loop = undefined as number | undefined, usage = undefined as (() => unknown) | undefined, models = undefined as Models | undefined } = {}) {
    const chats = new Chats(home)
    const modelList = models ?? new Models({ home, ids: () => load().agent.models ?? [] })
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
    const create = (id: string, cwd: string, spec = '', parent?: string, replace?: Session): Promise<Session> => {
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
            const name = saved?.name ?? names.get(id) ?? nameFor(id, taken)
            names.set(id, name)
            const session: Session = new Session(id, cwd, chats, name, loop, parent ?? saved?.parent, onUsage, onTurn, next => {
                const clients = [...session.clients]
                session.clients.clear()
                void create(id, cwd, next, session.parent, session).then(fresh => {
                    for (const client of clients) { client.data.session = fresh; fresh.clients.add(client) }
                    fresh.publish()
                }, () => {})
            }, replace?.effort)
            session.spec = spec
            return session.start(launch, `http://127.0.0.1:${server.port}`)
        })
        naming = started.then(() => {}, () => {})
        sessions.set(id, started)
        started.catch(() => { if (sessions.get(id) === started) sessions.delete(id) })
        started.then(session => { owners.set(session, started); onSession?.(session) }, () => {})
        void started.then(() => chats.touch(id), () => {})
        return started
    }
    const act = actions({ sessions, create, chats, onSpawn })
    const stop = async () => {
        closing = true
        await Promise.all([...sessions.values()].map(async session => stopSession(await session, 1012)))
        await server.stop(true)
    }
    const server = Bun.serve({
        hostname: '127.0.0.1', port,
        routes: (extend ? { '/agent': index } : { '/': index }) as Record<string, typeof index>,
        async fetch(request, server) {
            const url = new URL(request.url)
            // local means this machine, whichever port a tunnel or proxy put in front of it; other names stop dns rebinding.
            const origin = request.headers.get('origin')
            const local = url.hostname === '127.0.0.1' || url.hostname === 'localhost'
            if (!local || (origin && origin !== url.origin)) return new Response('forbidden', { status: 403 })
            if (extend) {
                const response = await extend(request, url, server)
                if (response === 'upgraded') return
                if (response) return response
            }
            // the standalone server (mac) quits through the same path as osm server stop
            if (!extend && url.pathname === '/quit' && request.method === 'POST') {
                if (closing) return new Response('bye')
                closing = true
                setTimeout(() => void stop().finally(() => process.exit(0)), 50)
                return new Response('bye')
            }
            // whatever began now would be cut off within seconds; pages keep trying until the next server is up
            if (closing) return new Response('stopping', { status: 503 })
            if (url.pathname === '/health') return new Response('osmium agent')
            if (url.pathname === '/models') return Response.json(modelList.groups())
            if (url.pathname === '/usage') return Response.json(usage ? usage() : {})
            if (url.pathname === '/settings') {
                const { font, window } = load()
                return Response.json({ home, cwd: process.cwd(), mono: font.mono, size: font.sizes.agent ?? font.size, sidebar: window.sidebar })
            }
            if (url.pathname === '/font' && request.method === 'POST') {
                const { size, type = 'agent' } = await request.json()
                if (!['agent', 'edit', 'term'].includes(type)) return new Response('bad type', { status: 400 })
                const file = Bun.file(`${home}/.osm/osm.yaml`)
                const config: any = await file.exists() ? Bun.YAML.parse(await file.text()) ?? {} : {}
                config.font ??= {}; config.font.sizes ??= {}
                config.font.sizes[type] = Math.min(48, Math.max(6, Math.round(size)))
                await atomicWrite(file.name!, Bun.YAML.stringify(config))
                return Response.json({ size: config.font.sizes[type] })
            }
            if (url.pathname === '/running') {
                const live = (await Promise.allSettled(sessions.values())).flatMap(r => r.status === 'fulfilled' ? [r.value] : [])
                return Response.json(live.map(s => ({ id: s.id, name: s.name, title: s.state.title, cwd: s.cwd, model: s.spec || 'default model', busy: busy(s), parent: s.parent })))
            }
            if (url.pathname === '/agents' || url.pathname.startsWith('/agents/')) return peers(request, url, act)
            if (url.pathname.startsWith('/mcp/')) return tool(request, url, act)
            if (url.pathname === '/chats') return Response.json(await chats.list(url.searchParams.get('cwd') ?? process.cwd()))
            if (url.pathname.startsWith('/images/')) {
                const name = url.pathname.slice('/images/'.length), file = Bun.file(chats.image(name))
                return /^[\w-]+\.\w+$/.test(name) && await file.exists() ? new Response(file) : new Response('not found', { status: 404 })
            }
            if (url.pathname === '/session') {
                const id = url.searchParams.get('id')!, cwd = chats.cwd(url.searchParams.get('cwd') ?? process.cwd())
                if (request.method === 'DELETE') {
                    const session = await sessions.get(id)
                    if (session) { sessions.delete(id); await stopSession(session) }
                    return new Response(null, { status: 204 })
                }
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
            // a page leaving stops nothing: only closing its tab (DELETE /session) does
            close(client: any) {
                if (client.data.handler) return client.data.handler.close?.(client)
                const session = client.data.session
                session.clients.delete(client)
                session.detach(client)
            },
        },
    })
    return { server, chats, sessions, stop }
}

// agents share this process, so one agent's stray error must not take the others down
export const surviveErrors = () => {
    for (const event of ['uncaughtException', 'unhandledRejection']) process.on(event, error => console.error(event, error))
}

if (import.meta.main) {
    surviveErrors()
    const app = serveAgent()
    console.log(`agent: ${app.server.url}`)
    process.on('SIGTERM', () => { void app.stop().then(() => process.exit(0)) })
    process.on('SIGINT', () => { void app.stop().then(() => process.exit(0)) })
}
