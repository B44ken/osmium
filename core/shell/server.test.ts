import { expect, test } from 'bun:test'
import { mkdirSync, rmSync, statSync, utimesSync } from 'node:fs'
import { connect as tcp } from 'node:net'
import { join, resolve } from 'node:path'
import { ensureServer } from './open'

const root = resolve(import.meta.dir, '../..')
const serverFile = join(import.meta.dir, 'server.ts')

const home = () => {
    const dir = join(process.env.TEMP ?? process.env.HOME ?? '/tmp', `osmium-quit-${crypto.randomUUID()}`)
    mkdirSync(dir, { recursive: true })
    return dir
}
const cleanup = (dir: string) => {
    for (let i = 0; i < 20; i++) { try { rmSync(dir, { recursive: true, force: true }); return } catch { Bun.sleepSync(50) } }
}

async function freePort() {
    const probe = Bun.serve({ port: 0, hostname: '127.0.0.1', fetch: () => new Response('') })
    const port = probe.port!
    await probe.stop(true)
    return port
}

const url = (port: number, path: string) => `http://127.0.0.1:${port}${path}`

async function health(port: number) {
    try {
        const response = await fetch(url(port, '/health'), { signal: AbortSignal.timeout(500) })
        return {
            status: response.status, text: await response.text(),
            started: Number(response.headers.get('x-osmium-started')) || 0,
            busy: Number(response.headers.get('x-osmium-busy')) || 0,
            terminals: Number(response.headers.get('x-osmium-terminals')) || 0,
        }
    } catch { return { status: 0, text: '', started: 0, busy: 0, terminals: 0 } }
}

const waitFor = async (check: () => Promise<boolean>, ms = 4000) => {
    const end = Date.now() + ms
    while (Date.now() < end) { if (await check()) return true; await Bun.sleep(20) }
    return false
}
const exits = (proc: ReturnType<typeof Bun.spawn>, ms = 5000) =>
    Promise.race([proc.exited.then(() => true), Bun.sleep(ms).then(() => false)])

async function startServer(port: number, home: string) {
    const proc = Bun.spawn([process.execPath, serverFile], {
        env: { ...process.env, OSM_PORT: String(port), USERPROFILE: home, HOME: home },
        cwd: home, stdin: 'ignore', stdout: 'ignore', stderr: 'ignore',
    })
    if (!await waitFor(async () => (await health(port)).status === 200, 25_000)) {
        proc.kill()
        throw new Error('server did not start')
    }
    return proc
}

const openEvents = (port: number) => new Promise<WebSocket>((resolve, reject) => {
    const ws = new WebSocket(`ws://127.0.0.1:${port}/events`)
    const timer = setTimeout(() => reject(new Error('events did not open')), 3000)
    ws.onopen = () => { clearTimeout(timer); resolve(ws) }
    ws.onerror = () => { clearTimeout(timer); reject(new Error('events failed')) }
})
const closeWs = (ws: WebSocket) => new Promise<void>(resolve => { ws.onclose = () => resolve(); ws.close() })

// a connection opened ahead of time, so a request on it lands at once
const dial = (port: number) => new Promise<(request: string) => Promise<string>>((resolve, reject) => {
    const socket = tcp({ host: '127.0.0.1', port }, () => resolve(request => new Promise((answer, fail) => {
        const timer = setTimeout(() => { socket.destroy(); fail(new Error('no answer')) }, 5000)
        socket.once('data', chunk => { clearTimeout(timer); socket.destroy(); answer(chunk.toString()) })
        socket.once('close', () => { clearTimeout(timer); fail(new Error('closed')) })
        socket.write(request)
    })))
    socket.on('error', reject)
})
const http = (port: number, line: string, headers = '') => `${line} HTTP/1.1\r\nHost: 127.0.0.1:${port}\r\n${headers}\r\n`

const collect = (ws: WebSocket) => {
    const messages: { text: string; binary: boolean; size: number }[] = []
    ws.onmessage = event => {
        const binary = typeof event.data !== 'string'
        const bytes = binary ? new Uint8Array(event.data) : new TextEncoder().encode(String(event.data))
        messages.push({ text: new TextDecoder().decode(bytes), binary, size: bytes.length })
        // keep only what the text checks need
        if (messages.length > 200 && binary) messages.splice(0, 100)
    }
    return {
        messages,
        text: () => messages.map(message => message.text).join(''),
        clear: () => { messages.length = 0 },
    }
}
const openTerm = (port: number, id: string, cwd: string, cols = 80, rows = 24) => new Promise<{ ws: WebSocket; seen: ReturnType<typeof collect> }>((resolve, reject) => {
    const ws = new WebSocket(`ws://127.0.0.1:${port}/term?${new URLSearchParams({ id, cwd, cols: String(cols), rows: String(rows) })}`,
        { headers: { origin: `http://127.0.0.1:${port}` } } as any)
    const timer = setTimeout(() => reject(new Error('term did not open')), 5000)
    ws.binaryType = 'arraybuffer'
    const seen = collect(ws)   // the replay arrives at once, before open resolves here
    ws.onopen = () => { clearTimeout(timer); resolve({ ws, seen }) }
    ws.onerror = () => { clearTimeout(timer); reject(new Error('term failed')) }
})
const saveTab = (ws: WebSocket, id: string, type: 'term' | 'agent', path = '') =>
    ws.send(JSON.stringify({ save: { folded: [], tabs: [{ id, type, path, at: 1 }] } }))
const waitText = async (seen: () => string, needle: string, ms = 15_000) => waitFor(async () => seen().includes(needle), ms)

test('the server keeps running after the last window closes; only quit ends it', async () => {
    const port = await freePort(), dir = home()
    const proc = await startServer(port, dir)
    try {
        const alone = await health(port)
        expect(alone.status).toBe(200)
        expect(alone.text).toBe('osmium agent')
        expect(alone.started).toBeGreaterThan(0)
        expect([alone.busy, alone.terminals]).toEqual([0, 0])

        const first = await openEvents(port)
        expect(await fetch(url(port, '/windows')).then(r => r.json())).toBe(1)
        await closeWs(first)
        // longer than the old five second linger: nothing happens
        await Bun.sleep(700)
        expect((await health(port)).status).toBe(200)
        expect(await fetch(url(port, '/windows')).then(r => r.json())).toBe(0)

        const second = await openEvents(port)
        await closeWs(second)
        await Bun.sleep(300)
        expect((await health(port)).status).toBe(200)

        await fetch(url(port, '/quit'), { method: 'POST' })
        expect(await exits(proc)).toBe(true)
        expect(proc.exitCode).toBe(0)
    } finally {
        if (proc.exitCode === null) proc.kill()
        cleanup(dir)
    }
}, 60_000)

test('/health says quitting and /open and /events are 503 while the server quits; pages are told', async () => {
    const port = await freePort(), dir = home()
    const proc = await startServer(port, dir)
    try {
        const ws = await openEvents(port)
        const told = new Promise<boolean>(resolve => {
            const timer = setTimeout(() => resolve(false), 3000)
            ws.onmessage = event => {
                const message = JSON.parse(String(event.data))
                if (message.quit) { clearTimeout(timer); resolve(true) }
            }
        })
        const [quit, status, open, events] = await Promise.all([dial(port), dial(port), dial(port), dial(port)])
        expect(await quit(http(port, 'POST /quit', 'Content-Length: 0\r\n'))).toStartWith('HTTP/1.1 200')
        // it says so for only a moment, so ask everything at once
        const answers = await Promise.all([
            status(http(port, 'GET /health')),
            open(http(port, 'POST /open', 'Content-Length: 0\r\n')),
            events(http(port, 'GET /events', 'Connection: Upgrade\r\nUpgrade: websocket\r\n'
                + 'Sec-WebSocket-Key: dGhlIHNhbXBsZSBub25jZQ==\r\nSec-WebSocket-Version: 13\r\n')),
        ])
        for (const answer of answers) expect(answer).toStartWith('HTTP/1.1 503')
        expect(answers[0]).toEndWith('quitting')
        expect(await told).toBe(true)
        expect(await exits(proc)).toBe(true)
        expect(proc.exitCode).toBe(0)
    } finally {
        if (proc.exitCode === null) proc.kill()
        cleanup(dir)
    }
}, 60_000)

test('a terminal survives a dropped socket and replays its output on attach; closing the tab ends it', async () => {
    const port = await freePort(), dir = home()
    const proc = await startServer(port, dir)
    const id = crypto.randomUUID()
    let events: WebSocket | undefined, first: WebSocket | undefined, second: WebSocket | undefined
    try {
        events = await openEvents(port)
        saveTab(events, id, 'term', dir)
        await Bun.sleep(100)
        const opened = await openTerm(port, id, dir)
        first = opened.ws
        const one = opened.seen
        await waitFor(async () => one.messages.length > 0, 3000)
        expect(one.messages[0]?.binary).toBe(true)   // first message is always the replay
        await waitText(one.text, 'PS ', 20_000)
        first.send(JSON.stringify({ input: 'for ($i = 0; ; $i++) { "COUNT $i"; Start-Sleep -Milliseconds 100 }\r' }))
        expect(await waitText(one.text, 'COUNT 2')).toBe(true)

        // the page's terminal socket drops: the shell keeps counting
        first.onmessage = null
        first.close()
        first = undefined
        await Bun.sleep(250)
        expect((await health(port)).terminals).toBe(1)

        const reopened = await openTerm(port, id, dir)
        second = reopened.ws
        const two = reopened.seen
        await waitFor(async () => two.messages.length > 0, 3000)
        expect(two.messages[0]?.binary).toBe(true)
        expect(two.messages[0]?.text).toContain('COUNT')
        // everything after the replay is the same shell still counting: no fresh prompt and no count starting over
        expect(await waitFor(async () => two.messages.slice(1).some(message => message.text.includes('COUNT 6')))).toBe(true)
        const live = two.messages.slice(1).map(message => message.text).join('')
        expect(live).not.toContain('PS ')
        expect(live).not.toContain('COUNT 0')

        // closing the tab ends the shell and its sockets
        const closed = new Promise<number>(resolve => { second!.onclose = event => resolve(event.code) })
        const deleted = await fetch(url(port, `/term?id=${id}`), { method: 'DELETE', headers: { origin: `http://127.0.0.1:${port}` } })
        expect(deleted.status).toBe(204)
        expect(await closed).toBe(1000)
        await waitFor(async () => (await health(port)).terminals === 0, 3000).then(ok => expect(ok).toBe(true))
        second = undefined
    } finally {
        first?.close(); second?.close(); events?.close()
        await fetch(url(port, '/quit'), { method: 'POST' }).catch(() => {})
        if (!await exits(proc, 3000)) proc.kill()
        cleanup(dir)
    }
}, 45_000)

test('a terminal keeps only its last 256 KB, and one with no client and no saved tab is ended', async () => {
    const port = await freePort(), dir = home()
    const proc = await startServer(port, dir)
    const id = crypto.randomUUID(), orphan = crypto.randomUUID()
    let events: WebSocket | undefined, sock: WebSocket | undefined
    try {
        events = await openEvents(port)
        saveTab(events, id, 'term', dir)
        await Bun.sleep(50)
        const started = await openTerm(port, id, dir)
        sock = started.ws
        const seen = started.seen
        await waitFor(async () => seen.messages.length > 0, 3000)
        expect(seen.messages[0]?.binary).toBe(true)
        await waitText(seen.text, 'PS ', 20_000)
        seen.clear()
        sock.send(JSON.stringify({ input: "$line = 'A' * 2000; 1..200 | % { $line }\r" }))
        // 400 KB of A's, and the prompt after it
        let bytes = 0
        sock.onmessage = event => { if (typeof event.data !== 'string') bytes += event.data.byteLength }
        await waitFor(async () => bytes > 400_000, 30_000).then(ok => expect(ok).toBe(true))
        sock.onmessage = null
        sock.close(); sock = undefined
        await Bun.sleep(200)

        const again = await openTerm(port, id, dir)
        sock = again.ws
        const replay = again.seen
        await waitFor(async () => replay.messages.length > 0, 3000)
        const first = replay.messages[0]!
        expect(first.binary).toBe(true)
        expect(first.size).toBeLessThanOrEqual(256 * 1024)
        expect(first.size).toBeGreaterThan(240 * 1024)
        expect(first.text.split('').filter(ch => ch !== 'A').length).toBeLessThan(64 * 1024)   // mostly the A's

        // a terminal with no saved tab is ended when its socket leaves
        const looseOpen = await openTerm(port, orphan, dir)
        const loose = looseOpen.ws
        const looseSeen = looseOpen.seen
        await waitText(looseSeen.text, 'PS ', 20_000)
        const total = (await health(port)).terminals
        expect(total).toBe(2)
        loose.close()
        await waitFor(async () => (await health(port)).terminals === total - 1, 3000).then(ok => expect(ok).toBe(true))

        // a shell that exits closes its socket with 1000
        sock.onclose = null
        const closed = new Promise<number>(resolve => { sock!.onclose = event => resolve(event.code) })
        sock.send(JSON.stringify({ input: 'exit\r' }))
        expect(await closed).toBe(1000)
        sock = undefined
    } finally {
        sock?.close(); events?.close()
        await fetch(url(port, '/quit'), { method: 'POST' }).catch(() => {})
        if (!await exits(proc, 3000)) proc.kill()
        cleanup(dir)
    }
}, 60_000)

test('ensureServer leaves a stale server alone while an agent is busy or a terminal is alive', async () => {
    const env = { USERPROFILE: process.env.USERPROFILE, HOME: process.env.HOME, OSM_PORT: process.env.OSM_PORT }
    const port = await freePort(), dir = home()
    process.env.USERPROFILE = dir; process.env.HOME = dir; process.env.OSM_PORT = String(port)
    let busy = 1, terminals = 0, quitting = false
    const hits = { quit: 0, windows: 0 }
    const stub: ReturnType<typeof Bun.serve> = Bun.serve({
        port, hostname: '127.0.0.1',
        fetch(request) {
            const path = new URL(request.url).pathname
            if (path === '/health') {
                if (quitting) return new Response('quitting', { status: 503 })
                return new Response('osmium agent', { headers: {
                    'x-osmium-started': '1', 'x-osmium-busy': String(busy), 'x-osmium-terminals': String(terminals),
                } })
            }
            if (path === '/quit') {
                hits.quit++; busy = 0; terminals = 0; quitting = true
                // go away like the old server, so the replacement can take the port
                setTimeout(() => void stub.stop(true), 30)
                return new Response('bye')
            }
            if (path === '/windows') { hits.windows++; return Response.json(0) }
            return new Response('', { status: 404 })
        },
    })
    try {
        await ensureServer()
        expect(hits).toEqual({ quit: 0, windows: 0 })   // a working agent keeps the old server up
        busy = 0; terminals = 1
        await ensureServer()
        expect(hits).toEqual({ quit: 0, windows: 0 })   // a live terminal keeps it up too
        busy = 0; terminals = 0
        await ensureServer()
        expect(hits.windows).toBe(1)
        expect(hits.quit).toBe(1)
        expect((await health(port)).status).toBe(200)   // ensureServer started a fresh server here
    } finally {
        // ensureServer spawned a supervisor after the stub said bye; stop it and wait for the port to go quiet
        await fetch(url(port, '/quit'), { method: 'POST', signal: AbortSignal.timeout(1000) }).catch(() => {})
        await waitFor(async () => (await health(port)).status === 0, 5000)
        await stub.stop(true).catch(() => {})
        if (env.USERPROFILE === undefined) delete process.env.USERPROFILE; else process.env.USERPROFILE = env.USERPROFILE
        if (env.HOME === undefined) delete process.env.HOME; else process.env.HOME = env.HOME
        if (env.OSM_PORT === undefined) delete process.env.OSM_PORT; else process.env.OSM_PORT = env.OSM_PORT
        cleanup(dir)
    }
}, 25_000)

test('ensureServer leaves a stale server with a window and replaces one without', async () => {
    const pkg = join(root, 'package.json'), saved = statSync(pkg)
    const restore = () => utimesSync(pkg, saved.atime, saved.mtime)
    const env = { USERPROFILE: process.env.USERPROFILE, HOME: process.env.HOME, OSM_PORT: process.env.OSM_PORT }
    const port = await freePort(), dir = home()
    process.env.USERPROFILE = dir; process.env.HOME = dir; process.env.OSM_PORT = String(port)
    const proc = await startServer(port, dir)
    try {
        const before = await health(port)
        const ws = await openEvents(port)
        utimesSync(pkg, saved.atime, new Date(Math.max(Date.now(), before.started) + 60_000))
        await ensureServer()
        expect((await health(port)).started).toBe(before.started)

        await closeWs(ws)
        await ensureServer()
        expect(await exits(proc)).toBe(true)
        const after = await health(port)
        expect(after.status).toBe(200)
        expect(after.started).toBeGreaterThan(0)
        expect(after.started).not.toBe(before.started)
    } finally {
        restore()
        if (proc.exitCode === null) proc.kill()
        await fetch(url(port, '/quit'), { method: 'POST' }).catch(() => {})
        await waitFor(async () => (await health(port)).status === 0, 5000)
        if (env.USERPROFILE === undefined) delete process.env.USERPROFILE; else process.env.USERPROFILE = env.USERPROFILE
        if (env.HOME === undefined) delete process.env.HOME; else process.env.HOME = env.HOME
        if (env.OSM_PORT === undefined) delete process.env.OSM_PORT; else process.env.OSM_PORT = env.OSM_PORT
        cleanup(dir)
    }
}, 60_000)
