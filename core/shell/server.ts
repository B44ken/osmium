// the whole app as one page on one local port: terminals, editors, web pages and agents.
import { readdir } from 'node:fs/promises'
import { delimiter, dirname, join, resolve } from 'node:path'
import { homedir } from 'node:os'
import { load } from '../config'
import { serveAgent, surviveErrors, type Extend, type Handler } from '../agent/web/server'
import { editor } from '../web/server'
import { Tabs, type Saved } from './tabs'
import { Usage } from './usage'
import { createRemote } from '../remote/remote'

const root = resolve(import.meta.dir, '../..')
const windows = process.platform === 'win32'

// report the shell's cwd on every prompt (osc 9;9) so the sidebar can list its files
const prompt = "$global:__osm = $function:prompt; function global:prompt { "
    + "[Console]::Write([char]27 + ']9;9;' + $PWD.ProviderPath + [char]7); & $global:__osm }"
const shell = windows
    ? ['powershell.exe', '-NoLogo', '-NoExit', '-Command', prompt]
    : [process.env.SHELL ?? '/bin/sh', '-l']

const term: Handler = {
    open(ws) {
        const { cwd, cols, rows } = ws.data
        const pathKey = Object.keys(process.env).find(k => k.toUpperCase() === 'PATH') ?? 'PATH'
        try {
            ws.data.proc = Bun.spawn(shell, {
                cwd, env: { ...process.env, OSM: '1', TERM: 'xterm-256color', [pathKey]: process.env[pathKey] + delimiter + root },
                terminal: { cols, rows, data(_: unknown, bytes: Uint8Array) { if (ws.readyState === 1) ws.send(bytes) } },
            })
        } catch (error) { ws.send(new TextEncoder().encode(String(error))); return }
        ws.data.proc.exited.then(() => ws.close(1000, 'exit'))
    },
    message(ws, raw) {
        const { input, size } = JSON.parse(raw.toString())
        const terminal = ws.data.proc?.terminal
        if (!terminal || terminal.closed) return
        if (input) terminal.write(input)
        if (size) terminal.resize(size[0], size[1])
    },
    close(ws) { ws.data.proc?.terminal?.close(); ws.data.proc?.kill() },
}

const port = Number(process.env.OSM_PORT) || 7222
const started = Date.now()
const remote = createRemote({ port, home: homedir() })
const linger = Number(process.env.OSM_LINGER) || 5000
// a second server, on another port, keeps its own
const saved = new Tabs(join(homedir(), '.osm', port === 7222 ? 'tabs.json' : `tabs-${port}.json`))
const pages = new Set<any>()
const usage = new Usage({ pages: () => pages.size, send: message => { for (const page of pages) page.send(JSON.stringify(message)) } })
usage.start()
let queued: object[] = []
let seen = false, quitting = false, lingering: ReturnType<typeof setTimeout> | undefined
const quit = () => {
    if (quitting) return
    quitting = true
    clearTimeout(lingering)
    setTimeout(() => void app.stop().finally(() => process.exit(0)), 50)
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
        above.push({ id: up, type: 'agent', path: chat.cwd, name: chat.name, label: chat.renamed || undefined,
            at: saved.places[up]?.at ?? Date.now(), parent: next && !seen.has(next) ? next : undefined })
        up = next
    }
    ws.send(JSON.stringify({ family: saved.family(agent), above, parent: direct, id: agent }))
}

const events: Handler = {
    open(ws) {
        pages.add(ws); seen = true
        clearTimeout(lingering)
        const { window, layout } = saved.claim(ws, ws.data.window, ws.data.held)
        ws.send(JSON.stringify({ window, layout, places: saved.places, running: layout.tabs.filter(tab => app.sessions.has(tab.id)).map(tab => tab.id) }))
        usage.connect(ws)
        for (const item of queued.splice(0)) ws.send(JSON.stringify(item))
    },
    message(ws, raw) {
        const { save, family } = JSON.parse(raw.toString())
        if (save) saved.save(ws, save)
        if (family) void kin(ws, family).catch(error => {
            console.error('could not find the family', error)
            ws.send(JSON.stringify({ family: [], above: [], id: family }))
        })
    },
    close(ws) {
        pages.delete(ws); saved.release(ws)
        // the last window left: give it a moment to come back before quitting
        if (!quitting && seen && !pages.size) { clearTimeout(lingering); lingering = setTimeout(quit, linger) }
    },
}

const bundle = async () => {
    const built = await Bun.build({ entrypoints: [`${import.meta.dir}/client.ts`], target: 'browser' })
    return { js: await built.outputs.find(o => o.path.endsWith('.js'))!.text(), css: await built.outputs.find(o => o.path.endsWith('.css'))!.text() }
}
let built: ReturnType<typeof bundle> | undefined

const page = `<!doctype html><html lang=en><meta charset=utf-8><title>osmium</title>
<link rel=stylesheet href=/shell.css><body><div id=views></div><div id=edge></div><aside><div class=list></div><button class=new aria-label="new tab">+</button></aside><dialog aria-label="new tab"></dialog><script type=module src=/shell.js></script></body></html>`
const ours = { 'content-security-policy': "frame-ancestors 'self'", 'cache-control': 'no-store' }
const num = (value: string | null, fallback: number) => Math.min(1000, Math.max(2, Number(value) || fallback))

const extend: Extend = async (request, url, server) => {
    const path = url.pathname, at = (key: string) => url.searchParams.get(key)
    if (path === '/health') return new Response(quitting ? 'quitting' : 'osmium agent', { status: quitting ? 503 : 200, headers: { 'x-osmium-started': String(started) } })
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
    const post = request.method === 'POST'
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
        // a terminal is arbitrary code execution, so a browser page must positively prove it is ours
        case '/term':
            if (request.headers.get('origin') !== url.origin) return new Response('forbidden', { status: 403 })
            return server.upgrade(request, { data: { handler: term, cwd: resolve(at('cwd') || homedir()), cols: num(at('cols'), 80), rows: num(at('rows'), 24) } as any })
                ? 'upgraded' : new Response('websocket required', { status: 400 })
        case '/events':
            return server.upgrade(request, { data: { handler: events, window: at('window'), held: !!at('held') } as any }) ? 'upgraded' : new Response('websocket required', { status: 400 })
        case '/windows': return Response.json(pages.size)
        case '/open': {
            if (!post) break
            const { type, path } = await request.json() as { type: string; path: string }
            const target = [...pages].at(-1)
            if (target) target.send(JSON.stringify({ type, path }))
            else queued = [{ type, path }]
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
    onUsage: event => usage.record('claude', event.percent, event.resets),
    onTurn: session => { if (/^opencode(\/|$)/.test(session.spec)) usage.turn() },
    // show agents that other agents start, without pulling the user away from their tab
    onSpawn: (session, parent, sender?: { id?: string }) => {
        const tab = { type: 'agent' as const, id: session.id, path: session.cwd, parent: parent?.id, name: session.name }
        // the window already showing it, else the one showing the sender, else who started it
        const page = saved.showing(session.id) ?? saved.showing(sender?.id) ?? saved.showing(parent?.id) ?? [...pages].at(-1)
        if (page) page.send(JSON.stringify({ ...tab, background: true }))
        else saved.add(tab)
    } })
console.log(`osmium: ${app.server.url}`)
for (const signal of ['SIGINT', 'SIGTERM'] as const) process.on(signal, () => void app.stop().finally(() => process.exit(0)))
