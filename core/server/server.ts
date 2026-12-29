// the whole app as one page on one local port: terminals, editors, web pages and agents.
import { existsSync, readlinkSync, realpathSync } from 'node:fs'
import { readdir } from 'node:fs/promises'
import { dirname, join, resolve } from 'node:path'
import { homedir } from 'node:os'
import { load } from '../config'
import { bundle, root } from '../paths'
import type { Entry, Saved, Settings, ShellMessage, ShellRequest } from '../types'
import { serveAgent, surviveErrors, type Extend, type Handler } from './agent/server'
import { busy } from './agent/peers'
import type { Session } from './agent/session'
import { editor } from './editor'
import { Tabs } from './tabs'
import { terminals, termSocket, endTerm, pruneTerminals, stopAllTerms } from './terminals'
import { watchUsage } from './usage'
import { shellPage } from './page'
import { RELAUNCH } from './daemon'
import { readStore } from './remote/password'
import { createRemote } from './remote/remote'

const windows = process.platform === 'win32'

const port = Number(process.env.OSM_PORT) || 7222
const started = Date.now()
const remote = createRemote({ port, home: homedir() })

// a second server, on another port, keeps its own
const saved = new Tabs(join(homedir(), '.osm', port === 7222 ? 'tabs.json' : `tabs-${port}.json`))
const term = termSocket(saved)
const pages = new Set<any>()
const tell = (page: any, message: ShellMessage) => page.send(JSON.stringify(message))
let queued: ShellMessage[] = []
let quitting = false, stopping = false
const usage = watchUsage(() => pages.size > 0 && !quitting, values => { for (const page of pages) tell(page, { usage: values }) })
// with remote on, quitting closes everything and the supervisor starts a fresh server with no window, so this pc
// can still be reached. `stop` ends that one too
const quit = (stop = false) => {
    stopping ||= stop
    if (quitting) return
    quitting = true
    for (const timer of leaveTimers) clearTimeout(timer)
    leaveTimers.clear()
    // pages close their windows when the server says it is quitting
    for (const page of pages) { try { tell(page, { quit: true }) } catch {} }
    stopAllTerms(1012, 'server stopping')
    usage.stop()
    // nothing holds a quit up for long: what has not stopped by then is left behind
    const shutdown = () => Promise.race([Promise.allSettled([remote.stop(), app.stop()]), Bun.sleep(8000)])
    setTimeout(() => void shutdown().finally(() => {
        const { enabled, password } = readStore(homedir())
        process.exit(!stopping && enabled && password ? RELAUNCH : 0)
    }), 150)
}

// new code without the end of anything but terminals: agents go on, and windows load themselves again
const restart = () => {
    if (quitting) return
    quitting = true
    for (const timer of leaveTimers) clearTimeout(timer)
    leaveTimers.clear()
    for (const page of pages) { try { tell(page, { restart: true }) } catch {} }
    stopAllTerms(1012, 'server restarting')
    usage.stop()
    setTimeout(() => void Promise.race([Promise.allSettled([app.leave().catch(error => console.error('could not leave the agents running', error)), remote.stop()]), Bun.sleep(12_000)]).finally(() => process.exit(RELAUNCH)), 150)
}

// a working agent always gets a background tab in the newest connected window of each kind that does not show it
const LEAVE = 5000
const dismissed = new Set<string>()   // tabs the user closed while their agent was still stopping
const leaveTimers = new Set<ReturnType<typeof setTimeout>>()
let checking: Promise<void> = Promise.resolve()
const ensureTabs = () => {
    checking = checking.then(runEnsureTabs).catch(error => console.error('could not open agent tabs', error))
    return checking
}
async function runEnsureTabs() {
    if (quitting) return
    const live = (await Promise.allSettled(app.sessions.values())).flatMap(result => result.status === 'fulfilled' ? [result.value] : [])
    for (const kind of ['phone', 'desk'] as const) {
        const windows = [...pages].filter(ws => ws.data?.kind === kind && ws.readyState === 1)
        if (!windows.length) continue
        const target = windows.at(-1)!   // newest window of this kind
        for (const session of live) {
            // check again here: a tab may have been closed while this check was waiting
            if (session.status !== 'working' || dismissed.has(session.id) || saved.shows(session.id, kind)) continue
            try { tell(target, { type: 'agent', id: session.id, path: session.cwd, parent: session.parent, name: session.name, spec: session.spec || undefined, background: true }) } catch {}
        }
    }
}
// a session starting to work is what asks for its tab; the client's family request brings its parents
const watch = (session: Session) => {
    dismissed.delete(session.id)   // a new or reopened session is not the tab the user closed
    let working = session.status === 'working'
    const publish = session.publish.bind(session)
    session.publish = (...args: Parameters<Session['publish']>) => {
        publish(...args)
        const now = session.status === 'working'
        if (now === working) return
        working = now
        dismissed.delete(session.id)
        if (now) void ensureTabs()
    }
    if (working) void ensureTabs()
}
// the agents below and above one: the ones open under it in windows since closed, and its parents
async function kin(ws: any, agent: string) {
    const above: Saved[] = [], seen = new Set([agent])
    const stored = await app.chats.stored(agent)
    const direct = stored?.parent && stored.parent !== agent ? stored.parent : undefined
    let up = direct
    while (up && !seen.has(up)) {
        const chat = await app.chats.stored(up)
        if (!chat) break
        seen.add(up)
        // a parent open in another window stays there
        const page = saved.showing(up)
        if (page && page !== ws) break
        const next = chat.parent
        above.push({ id: up, type: 'agent', path: chat.cwd, name: chat.name, label: chat.renamed || undefined, spec: chat.spec || undefined,
            at: saved.places[up]?.at ?? Date.now(), parent: next && !seen.has(next) ? next : undefined })
        up = next
    }
    tell(ws, { family: saved.family(agent), above, parent: direct, id: agent })
}

const events: Handler = {
    open(ws: any) {
        pages.add(ws)
        const { window, layout } = saved.claim(ws, ws.data.window ?? '', ws.data.held, ws.data.kind, ws.data.page)
        tell(ws, { window, layout, places: saved.places, running: layout.tabs.filter(tab => app.sessions.has(tab.id)).map(tab => tab.id) })
        usage.check()
        tell(ws, { usage: usage.values() })
        for (const item of queued.splice(0)) tell(ws, item)
        void ensureTabs()
    },
    message(ws: any, raw) {
        const { save, family } = JSON.parse(raw.toString()) as ShellRequest
        if (save) {
            const before = saved.agentIds(ws)
            saved.save(ws, save)
            const after = new Set<string>((save.tabs ?? []).filter(tab => tab.type === 'agent').map(tab => tab.id))
            for (const id of before) if (!after.has(id)) dismissed.add(id)
            for (const id of after) dismissed.delete(id)
            pruneTerminals(saved)
        }
        if (family) void kin(ws, family).catch(error => {
            console.error('could not find the family', error)
            tell(ws, { family: [], above: [], id: family })
        })
    },
    // the window leaving stops nothing; its tabs stay saved for the next window
    close(ws: any) {
        pages.delete(ws); saved.release(ws); pruneTerminals(saved)
        // wait a moment: a reload comes back as a new page and must not look like a closed window
        const timer = setTimeout(() => { leaveTimers.delete(timer); void ensureTabs() }, LEAVE)
        leaveTimers.add(timer)
    },
}

let built: ReturnType<typeof bundle> | undefined
const shell = () => built ??= bundle('core/client/shell/client.ts')

const page = shellPage('<link rel=manifest href=/manifest.webmanifest crossorigin=use-credentials><link rel=stylesheet href=/shell.css>', '/shell.js')
const ours = { 'content-security-policy': "frame-ancestors 'self'", 'cache-control': 'no-store' }
// what a phone needs to install this as an app. the door gives these to anyone, so nothing private goes in them
const install: Record<string, [file: string, type: string]> = {
    '/manifest.webmanifest': ['manifest.webmanifest', 'application/manifest+json'], '/sw.js': ['sw.js', 'text/javascript'],
    '/icon-192.png': ['icons/icon-192.png', 'image/png'], '/icon-512.png': ['icons/icon-512.png', 'image/png'], '/icon-maskable.png': ['icons/icon-maskable.png', 'image/png'],
}
const num = (value: string | null, fallback: number) => Math.min(1000, Math.max(2, Number(value) || fallback))

// a session still starting counts as busy; /health must answer at once even while an agent boots
const busyAgents = () => Promise.all([...app.sessions.values()].map(promise => Promise.race([promise, Promise.resolve(undefined)])
    .then(session => !session || busy(session) ? 1 : 0, () => 0)))
    .then(counts => counts.reduce((total, count) => total + count, 0))

const extend: Extend = async (request, url, server) => {
    const path = url.pathname, at = (key: string) => url.searchParams.get(key)
    if (path === '/health') {
        const busy = quitting ? 0 : await busyAgents()
        return new Response(quitting ? 'quitting' : 'osmium agent', { status: quitting ? 503 : 200, headers: {
            'x-osmium-started': String(started),
            'x-osmium-busy': String(busy),
            'x-osmium-terminals': String(terminals.size),
        } })
    }
    if (quitting && (path === '/open' || path === '/events')) return new Response('quitting', { status: 503 })
    // opaque origin: a local html file is shown, but can never act as the shell or read its data
    if (path.startsWith('/local/')) {
        const file = Bun.file(decodeURIComponent(path.slice(windows ? 7 : 6)))
        return await file.exists()
            ? new Response(file, { headers: { 'content-security-policy': 'sandbox allow-scripts allow-forms allow-popups', 'cache-control': 'no-store' } })
            : new Response('not found', { status: 404 })
    }
    if (request.headers.get('sec-fetch-site') === 'cross-site') return new Response('forbidden', { status: 403 })
    if (path === '/remote') return remote.handle(request)
    if (path.startsWith('/model-file/')) {
        const file = Bun.file(at('path') ?? '')
        return await file.exists() ? new Response(file) : new Response('not found', { status: 404 })
    }
    const post = request.method === 'POST', asset = install[path]
    if (asset) return new Response(Bun.file(join(root, 'core/client/shell', asset[0])), { headers: { ...ours, 'content-type': asset[1] } })
    switch (path) {
        case '/': return new Response(page, { headers: { ...ours, 'content-type': 'text/html' } })
        case '/shell.js': return new Response((await shell()).js, { headers: { ...ours, 'content-type': 'text/javascript' } })
        case '/shell.css': return new Response((await shell()).css, { headers: { ...ours, 'content-type': 'text/css' } })
        case '/shell.json': {
            const { font, window } = load()
            return Response.json({ home: homedir(), mono: font.mono, size: font.size, sizes: font.sizes, sidebar: window.sidebar } satisfies Settings)
        }
        case '/ls': {
            const dir = resolve(at('dir') || homedir()), up = dirname(dir)
            const entries = await readdir(dir, { withFileTypes: true }).catch(() => [])
            return Response.json({ dir, up: up === dir ? null : up, entries: entries
                .filter(e => !e.name.startsWith('.')).map((e): Entry => ({ name: e.name, path: join(dir, e.name), isDir: e.isDirectory() }))
                .sort((a, b) => Number(b.isDir) - Number(a.isDir) || a.name.localeCompare(b.name)) })
        }
        case '/cwd': {
            const pid = terminals.get(at('id') ?? '')?.proc?.pid
            if (windows || !pid) return Response.json(null)
            // linux says in /proc, and may not have lsof
            const found = process.platform === 'linux' ? undefined : await new Response(Bun.spawn(['lsof', '-a', '-d', 'cwd', '-p', String(pid), '-Fn'], { stdout: 'pipe', stderr: 'ignore' }).stdout).text()
            let dir = found && /^n(.+)/m.exec(found)?.[1]
            if (found === undefined) try { dir = readlinkSync(`/proc/${pid}/cwd`) } catch {}
            const known = at('dir') ?? ''
            // the system resolves links; a tab still in the folder it knows keeps its own name for it, as its chats do
            return Response.json(!dir || (existsSync(known) && realpathSync(known) === dir) ? null : dir)
        }
        // a terminal is arbitrary code execution, so a browser page must positively prove it is ours
        case '/term': {
            const origin = request.headers.get('origin')
            if (request.method === 'DELETE') {
                if (origin && origin !== url.origin) return new Response('forbidden', { status: 403 })
                const id = at('id')
                const running = id ? terminals.get(id) : undefined
                if (running) endTerm(running)
                return new Response(null, { status: 204 })
            }
            if (origin !== url.origin) return new Response('forbidden', { status: 403 })
            return server.upgrade(request, { data: { handler: term, id: at('id') || crypto.randomUUID(), cwd: resolve(at('cwd') || homedir()), cols: num(at('cols'), 80), rows: num(at('rows'), 24) } as any })
                ? 'upgraded' : new Response('websocket required', { status: 400 })
        }
        case '/events':
            return server.upgrade(request, { data: { handler: events, window: at('window'), held: !!at('held'), kind: at('kind') === 'phone' ? 'phone' : 'desk', page: at('page') ?? '' } as any }) ? 'upgraded' : new Response('websocket required', { status: 400 })
        case '/windows': return Response.json(pages.size)
        case '/open': {
            if (!post) break
            const { type, paths } = await request.json() as { type: Saved['type']; paths: string[] }
            const target = [...pages].at(-1), asked = paths.map(path => ({ type, path }))
            if (target) for (const tab of asked) tell(target, tab)
            else queued = asked
            return Response.json({ windows: pages.size })
        }
        // sites can refuse to be framed; ask first so the tab can say so instead of showing a blank page
        case '/framable': {
            if (!post) break
            const { url: target } = await request.json() as { url: string }
            try {
                const response = await fetch(target, { signal: AbortSignal.timeout(6000) })
                void response.body?.cancel()
                const ancestors = /frame-ancestors([^;]*)/i.exec(response.headers.get('content-security-policy') ?? '')?.[1]
                return Response.json({ ok: !response.headers.has('x-frame-options') && (ancestors === undefined || /(^|\s)\*(\s|$)/.test(ancestors)) })
            } catch { return Response.json({ ok: true }) } // let the frame show the browser's own network error
        }
        case '/quit':
            if (!post) break
            quit(url.searchParams.has('stop'))
            return new Response('bye')
        case '/restart':
            if (!post) break
            restart()
            return new Response('bye')
        case '/edit': case '/edit.json': case '/client.js': case '/file': case '/lsp': return editor.fetch(request, server)
    }
}

surviveErrors()
const app = serveAgent({ port, extend,
    onSession: watch,
    // show agents that other agents start, without pulling the user away from their tab
    onSpawn: (session, parent, sender?: { id?: string }) => {
        const tab = { type: 'agent' as const, id: session.id, path: session.cwd, parent: parent?.id, name: session.name, spec: session.spec || undefined }
        // the window already showing it, else the one showing the sender, else who started it
        const page = saved.showing(session.id) ?? saved.showing(sender?.id) ?? saved.showing(parent?.id) ?? [...pages].at(-1)
        if (page) tell(page, { ...tab, background: true })
        else saved.add(tab)
    } })
console.log(`osmium: ${app.server.url}`)
for (const signal of ['SIGINT', 'SIGTERM'] as const) process.on(signal, () => quit(true))
