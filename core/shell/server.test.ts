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
const cleanup = (dir: string) => rmSync(dir, { recursive: true, force: true })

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
        return { status: response.status, text: await response.text(), started: Number(response.headers.get('x-osmium-started')) || 0 }
    } catch { return { status: 0, text: '', started: 0 } }
}

const waitFor = async (check: () => Promise<boolean>, ms = 4000) => {
    const end = Date.now() + ms
    while (Date.now() < end) { if (await check()) return true; await Bun.sleep(20) }
    return false
}
const exits = (proc: ReturnType<typeof Bun.spawn>, ms = 5000) =>
    Promise.race([proc.exited.then(() => true), Bun.sleep(ms).then(() => false)])

async function startServer(port: number, home: string, linger: number) {
    const proc = Bun.spawn([process.execPath, serverFile], {
        env: { ...process.env, OSM_PORT: String(port), OSM_LINGER: String(linger), USERPROFILE: home, HOME: home },
        cwd: home, stdin: 'ignore', stdout: 'ignore', stderr: 'ignore',
    })
    if (!await waitFor(async () => (await health(port)).status === 200, 5000)) {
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

const upgradeStatus = (port: number, path: string) => new Promise<number>((resolve, reject) => {
    const socket = tcp({ host: '127.0.0.1', port }, () => {
        socket.write(`GET ${path} HTTP/1.1\r\nHost: 127.0.0.1:${port}\r\nConnection: Upgrade\r\nUpgrade: websocket\r\n`
            + 'Sec-WebSocket-Key: dGhlIHNhbXBsZSBub25jZQ==\r\nSec-WebSocket-Version: 13\r\n\r\n')
    })
    let data = ''
    const timer = setTimeout(() => { socket.destroy(); reject(new Error('upgrade timed out')) }, 2000)
    socket.on('data', chunk => {
        data += chunk
        const match = /^HTTP\/1\.1 (\d+)/.exec(data)
        if (match) { clearTimeout(timer); socket.destroy(); resolve(Number(match[1])) }
    })
    socket.on('error', error => { clearTimeout(timer); reject(error) })
    socket.on('close', () => { clearTimeout(timer); if (!data) reject(new Error('closed')) })
})

test('a server never opened does not quit; it quits after the last page closes, and a quick reconnect cancels it', async () => {
    const port = await freePort(), dir = home()
    const proc = await startServer(port, dir, 300)
    try {
        await Bun.sleep(700)
        const alone = await health(port)
        expect(alone.status).toBe(200)
        expect(alone.text).toBe('osmium agent')
        expect(alone.started).toBeGreaterThan(0)

        const first = await openEvents(port)
        expect(await fetch(url(port, '/windows')).then(r => r.json())).toBe(1)
        await closeWs(first)
        await Bun.sleep(120)
        const second = await openEvents(port)
        await Bun.sleep(600)
        expect((await health(port)).status).toBe(200)

        await closeWs(second)
        expect(await exits(proc)).toBe(true)
    } finally {
        if (proc.exitCode === null) proc.kill()
        cleanup(dir)
    }
}, 15_000)

test('/health says quitting and /open and /events are 503 while the server quits', async () => {
    const port = await freePort(), dir = home()
    const proc = await startServer(port, dir, 300)
    try {
        const ws = await openEvents(port)
        await closeWs(ws)
        let saw = false
        const end = Date.now() + 5000
        while (Date.now() < end && proc.exitCode === null) {
            const status = await health(port)
            if (status.status === 503 && status.text === 'quitting') { saw = true; break }
            await Bun.sleep(5)
        }
        expect(saw).toBe(true)
        const [open, events] = await Promise.all([
            fetch(url(port, '/open'), { method: 'POST', body: '{}' }).then(async r => r.status, () => -1),
            upgradeStatus(port, '/events'),
        ])
        expect(open).toBe(503)
        expect(events).toBe(503)
        expect(await exits(proc)).toBe(true)
    } finally {
        if (proc.exitCode === null) proc.kill()
        cleanup(dir)
    }
}, 15_000)

test('ensureServer leaves a stale server with a window and replaces one without', async () => {
    const pkg = join(root, 'package.json'), saved = statSync(pkg)
    const restore = () => utimesSync(pkg, saved.atime, saved.mtime)
    const env = { USERPROFILE: process.env.USERPROFILE, HOME: process.env.HOME, OSM_PORT: process.env.OSM_PORT }
    const port = await freePort(), dir = home()
    process.env.USERPROFILE = dir; process.env.HOME = dir; process.env.OSM_PORT = String(port)
    const proc = await startServer(port, dir, 5000)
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
        await waitFor(async () => (await health(port)).status === 0, 3000)
        if (env.USERPROFILE === undefined) delete process.env.USERPROFILE; else process.env.USERPROFILE = env.USERPROFILE
        if (env.HOME === undefined) delete process.env.HOME; else process.env.HOME = env.HOME
        if (env.OSM_PORT === undefined) delete process.env.OSM_PORT; else process.env.OSM_PORT = env.OSM_PORT
        cleanup(dir)
    }
}, 20_000)
