// the whole app as one page on one local port: terminals, editors, web pages and agents.
import { existsSync, realpathSync, statSync } from 'node:fs'
import { readdir } from 'node:fs/promises'
import { delimiter, dirname, join, resolve } from 'node:path'
import { homedir } from 'node:os'
import { load } from '../config'
import { serveAgent, busy, surviveErrors, type Extend, type Handler } from './agent/server'
import type { Session } from './agent/session'
import { editor } from './editor'
import { Tabs, type Saved } from './tabs'
import { Usage } from './usage'
import { createRemote } from './remote/remote'

const root = resolve(import.meta.dir, '../..')
const windows = process.platform === 'win32'

// report the shell's cwd on every prompt (osc 9;9) so the sidebar can list its files
const prompt = "$global:__osm = $function:prompt; function global:prompt { "
    + "[Console]::Write([char]27 + ']9;9;' + $PWD.ProviderPath + [char]7); & $global:__osm }"
const shell = windows
    ? ['powershell.exe', '-NoLogo', '-NoExit', '-Command', prompt]
    : [process.env.SHELL ?? '/bin/sh', '-l']

type Sock = { readyState: number; send(data: any): void; close(code?: number, reason?: string): void; data: any }
type Term = {
    id: string
    proc?: ReturnType<typeof Bun.spawn>
    buffer: Uint8Array[]
    kept: number
    clients: Set<Sock>
    ended: boolean
    error?: string
}
const KEEP = 256 * 1024
const terminals = new Map<string, Term>()

const append = (term: Term, bytes: Uint8Array) => {
    term.buffer.push(bytes); term.kept += bytes.length
    while (term.kept > KEEP) {
        const first = term.buffer[0]!
        if (term.kept - first.length >= KEEP) { term.buffer.shift(); term.kept -= first.length }
        else { term.buffer[0] = first.subarray(term.kept - KEEP); term.kept = KEEP }
    }
}
const replay = (term: Term) => {
    const out = new Uint8Array(term.kept)
    let at = 0
    for (const chunk of term.buffer) { out.set(chunk, at); at += chunk.length }
    return out
}
const closeTerm = (term: Term, code = 1000, reason = 'exit') => {
    if (terminals.get(term.id) === term) terminals.delete(term.id)
    for (const ws of term.clients) { try { ws.close(code, reason) } catch {} }
    term.clients.clear()
}
const endTerm = (term: Term, code = 1000, reason = 'exit') => {
    if (term.ended) return
    term.ended = true
    term.proc?.kill()
    closeTerm(term, code, reason)
}

const startTerm = (id: string, cwd: string, cols: number, rows: number) => {
    const term: Term = { id, buffer: [], kept: 0, clients: new Set(), ended: false }
    const pathKey = Object.keys(process.env).find(k => k.toUpperCase() === 'PATH') ?? 'PATH'
    try {
        term.proc = Bun.spawn(shell, {
            // a folder can be deleted while its tab is kept
            cwd: statSync(cwd, { throwIfNoEntry: false })?.isDirectory() ? cwd : homedir(),
            // an app started from finder has no LANG
            env: { ...(windows ? {} : { LANG: 'en_US.UTF-8' }), ...process.env, OSM: '1', TERM: 'xterm-256color', COLORTERM: 'truecolor', [pathKey]: process.env[pathKey] + delimiter + root },
            terminal: { cols, rows, data(_: unknown, bytes: Uint8Array) {
                if (term.ended) return
                append(term, bytes)
                for (const ws of term.clients) if (ws.readyState === 1) ws.send(bytes)
            } },
        })
        term.proc.exited.then(() => {
            if (term.ended) return
            term.ended = true
            closeTerm(term)
        })
    } catch (error) { term.error = String(error) }
    return term
}

// a terminal with no page and no saved tab has nothing left to come back to
const pruneTerminals = () => {
    for (const term of [...terminals.values()]) if (!term.clients.size && !saved.has(term.id)) endTerm(term)
}

const term: Handler = {
    open(ws: any) {
        const { id, cwd, cols, rows } = ws.data
        let running = terminals.get(id)
        if (!running) {
            running = startTerm(id, cwd, cols, rows)
            if (!running.error) terminals.set(id, running)
        }
        ws.data.term = running
        // the replay always comes first, so the page knows where live output starts
        if (running.error) {
            ws.send(new TextEncoder().encode(running.error))
            ws.close(1000, 'exit')
            return
        }
        ws.send(replay(running))
        if (running.ended) { ws.close(1000, 'exit'); return }
        running.clients.add(ws)
    },
    message(ws: any, raw) {
        const { input, size } = JSON.parse(raw.toString())
        const terminal = ws.data.term?.proc?.terminal
        if (!terminal || terminal.closed) return
        if (input) terminal.write(input)
        if (size) terminal.resize(size[0], size[1])
    },
    close(ws: any) {
        const running: Term | undefined = ws.data.term
        if (!running) return
        running.clients.delete(ws)
        if (!running.clients.size && !running.ended && !saved.has(running.id)) endTerm(running)
    },
}

const port = Number(process.env.OSM_PORT) || 7222
const started = Date.now()
const remote = createRemote({ port, home: homedir() })

// a second server, on another port, keeps its own
const saved = new Tabs(join(homedir(), '.osm', port === 7222 ? 'tabs.json' : `tabs-${port}.json`))
const pages = new Set<any>()
const usage = new Usage({ pages: () => pages.size, send: message => { for (const page of pages) page.send(JSON.stringify(message)) } })
usage.start()
let queued: object[] = []
let quitting = false
const stopAllTerms = (code = 1000, reason = 'exit') => { for (const running of [...terminals.values()]) endTerm(running, code, reason) }
const quit = () => {
    if (quitting) return
    quitting = true
    for (const timer of leaveTimers) clearTimeout(timer)
    leaveTimers.clear()
    // pages close their windows when the server says it is quitting
    for (const page of pages) { try { page.send(JSON.stringify({ quit: true })) } catch {} }
    stopAllTerms(1012, 'server stopping')
    const shutdown = async () => { try { await remote.stop() } catch {}; await app.stop() }
    setTimeout(() => void shutdown().finally(() => process.exit(0)), 150)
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
            try { target.send(JSON.stringify({ type: 'agent', id: session.id, path: session.cwd, parent: session.parent, name: session.name, spec: session.spec || undefined, background: true })) } catch {}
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
    ws.send(JSON.stringify({ family: saved.family(agent), above, parent: direct, id: agent }))
}

const events: Handler = {
    open(ws: any) {
        pages.add(ws)
        const { window, layout } = saved.claim(ws, ws.data.window ?? '', ws.data.held, ws.data.kind, ws.data.page)
        ws.send(JSON.stringify({ window, layout, places: saved.places, running: layout.tabs.filter(tab => app.sessions.has(tab.id)).map(tab => tab.id) }))
        usage.connect(ws)
        for (const item of queued.splice(0)) ws.send(JSON.stringify(item))
        void ensureTabs()
    },
    message(ws: any, raw) {
        const { save, family } = JSON.parse(raw.toString())
        if (save) {
            const before = saved.agentIds(ws)
            saved.save(ws, save)
            const after = new Set<string>((save.tabs ?? []).filter((tab: Saved) => tab.type === 'agent').map((tab: Saved) => tab.id))
            for (const id of before) if (!after.has(id)) dismissed.add(id)
            for (const id of after) dismissed.delete(id)
            pruneTerminals()
        }
        if (family) void kin(ws, family).catch(error => {
            console.error('could not find the family', error)
            ws.send(JSON.stringify({ family: [], above: [], id: family }))
        })
    },
    // the window leaving stops nothing; its tabs stay saved for the next window
    close(ws: any) {
        pages.delete(ws); saved.release(ws); pruneTerminals()
        // wait a moment: a reload comes back as a new page and must not look like a closed window
        const timer = setTimeout(() => { leaveTimers.delete(timer); void ensureTabs() }, LEAVE)
        leaveTimers.add(timer)
    },
}

const bundle = async () => {
    const built = await Bun.build({ entrypoints: [`${import.meta.dir}/../client/shell/client.ts`], target: 'browser' })
    return { js: await built.outputs.find(o => o.path.endsWith('.js'))!.text(), css: await built.outputs.find(o => o.path.endsWith('.css'))!.text() }
}
let built: ReturnType<typeof bundle> | undefined

const page = `<!doctype html><html lang=en><meta charset=utf-8><title>osmium</title>
<meta name=viewport content="width=device-width, initial-scale=1, viewport-fit=cover, interactive-widget=resizes-content"><meta name=theme-color media="(pointer: coarse)" content=#303133>
<link rel=manifest href=/manifest.webmanifest crossorigin=use-credentials><link rel=stylesheet href=/shell.css><body><div id=views></div><div id=edge></div><aside><div class=list></div><button class=new aria-label="new tab">+</button></aside><dialog aria-label="new tab"></dialog><script type=module src=/shell.js></script></body></html>`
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
    if (asset) return new Response(Bun.file(join(import.meta.dir, '../client/shell', asset[0])), { headers: { ...ours, 'content-type': asset[1] } })
    switch (path) {
        case '/': return new Response(page, { headers: { ...ours, 'content-type': 'text/html' } })
        case '/shell.js': return new Response((await (built ??= bundle())).js, { headers: { ...ours, 'content-type': 'text/javascript' } })
        case '/shell.css': return new Response((await (built ??= bundle())).css, { headers: { ...ours, 'content-type': 'text/css' } })
        case '/shell.json': {
            const { font, window } = load()
            return Response.json({ home: homedir(), mono: font.mono, size: font.size, sizes: font.sizes, sidebar: window.sidebar })
        }
        case '/ls': {
            const dir = resolve(at('dir') || homedir()), up = dirname(dir)
            const entries = await readdir(dir, { withFileTypes: true }).catch(() => [])
            return Response.json({ dir, up: up === dir ? null : up, entries: entries
                .filter(e => !e.name.startsWith('.')).map(e => ({ name: e.name, path: join(dir, e.name), isDir: e.isDirectory() }))
                .sort((a, b) => Number(b.isDir) - Number(a.isDir) || a.name.localeCompare(b.name)) })
        }
        case '/cwd': {
            const pid = terminals.get(at('id') ?? '')?.proc?.pid
            if (windows || !pid) return Response.json(null)
            const found = await new Response(Bun.spawn(['lsof', '-a', '-d', 'cwd', '-p', String(pid), '-Fn'], { stdout: 'pipe', stderr: 'ignore' }).stdout).text()
            const dir = /^n(.+)/m.exec(found)?.[1], known = at('dir') ?? ''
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
            const { type, paths } = await request.json() as { type: string; paths: string[] }
            const target = [...pages].at(-1), asked = paths.map(path => ({ type, path }))
            if (target) for (const tab of asked) target.send(JSON.stringify(tab))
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
            quit()
            return new Response('bye')
        case '/edit': case '/client.js': case '/file': case '/lsp': return editor.fetch(request, server)
    }
}

surviveErrors()
const app = serveAgent({ port, extend,
    onSession: watch,
    usage: () => usage.snapshot(),
    onUsage: event => usage.record('claude', event.percent, event.resets),
    onTurn: session => { if (/^opencode(\/|$)/.test(session.spec)) usage.turn() },
    // show agents that other agents start, without pulling the user away from their tab
    onSpawn: (session, parent, sender?: { id?: string }) => {
        const tab = { type: 'agent' as const, id: session.id, path: session.cwd, parent: parent?.id, name: session.name, spec: session.spec || undefined }
        // the window already showing it, else the one showing the sender, else who started it
        const page = saved.showing(session.id) ?? saved.showing(sender?.id) ?? saved.showing(parent?.id) ?? [...pages].at(-1)
        if (page) page.send(JSON.stringify({ ...tab, background: true }))
        else saved.add(tab)
    } })
console.log(`osmium: ${app.server.url}`)
for (const signal of ['SIGINT', 'SIGTERM'] as const) process.on(signal, quit)
