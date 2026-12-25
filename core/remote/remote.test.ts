import { expect, test } from 'bun:test'
import { mkdtempSync, rmSync } from 'node:fs'
import { tmpdir } from 'node:os'
import { join } from 'node:path'
import { createRemote, type RemoteOptions } from './remote'
import { createDevice, hashPassword, readStore, setPassword, updateStore, verifyPassword } from './password'
import type { Tunnel, TunnelOptions } from './tunnel'

const home = () => mkdtempSync(join(tmpdir(), 'osmium-remote-'))
const cleanup = (dir: string) => rmSync(dir, { recursive: true, force: true })
const sleep = (ms: number) => Bun.sleep(ms)

async function freePort() {
    const probe = Bun.serve({ hostname: '127.0.0.1', port: 0, fetch: () => new Response('') })
    const port = probe.port!
    await probe.stop(true)
    return port
}

const post = async (control: ReturnType<typeof createRemote>, body: object) => {
    const response = await control.handle(new Request('http://127.0.0.1:7222/remote', { method: 'POST', body: JSON.stringify(body) }))
    return { status: response.status, ...(await response.json() as any) }
}

const reachable = (port: number) => fetch(`http://127.0.0.1:${port}/manifest.webmanifest`, { signal: AbortSignal.timeout(400) }).then(r => r.status, () => 0)

async function setup(config: { tunnel: string; host: string }, extra: Partial<RemoteOptions> = {}) {
    const dir = home()
    const target = Bun.serve({ hostname: '127.0.0.1', port: 0, fetch(request, server) { if (request.headers.get('upgrade')?.toLowerCase() === 'websocket' && server.upgrade(request, { data: {} })) return; return new Response('target') }, websocket: { data: {} as Record<string, never>, message() {} } })
    const doorPort = await freePort()
    const sleeps: string[] = []
    const options: RemoteOptions = {
        port: 7222, target: `http://127.0.0.1:${target.port}`, home: dir, doorPort, restore: false,
        load: () => ({ remote: { tunnel: config.tunnel, host: config.host.replace('$DOOR', String(doorPort)) } }),
        preventSleep: () => { sleeps.push('on'); return () => { sleeps.push('off') } },
        ...extra,
    }
    const control = createRemote(options)
    return {
        dir, target, doorPort, sleeps, control, options,
        done: async () => { await control.stop(); await target.stop(true); cleanup(dir) },
    }
}

test('remote on needs a password, opens the door, remembers being on, keeps awake, and off undoes it all', async () => {
    const s = await setup({ tunnel: 'none', host: 'http://127.0.0.1:$DOOR' })
    try {
        expect((await post(s.control, { cmd: 'status' })).state.on).toBe(false)
        const noPassword = await post(s.control, { cmd: 'on' })
        expect(noPassword.ok).toBe(false)
        expect(noPassword.error).toMatch(/password/i)
        expect(await reachable(s.doorPort)).toBe(0)

        await setPassword(s.dir, 'correct horse battery')
        const on = await post(s.control, { cmd: 'on' })
        expect(on.ok).toBe(true)
        expect(on.state.on).toBe(true)
        expect(on.state.address).toBe(`http://127.0.0.1:${s.doorPort}`)
        expect(on.state.kind).toBe('none')
        expect(readStore(s.dir).enabled).toBe(true)
        expect(s.sleeps).toEqual(['on'])
        expect(await reachable(s.doorPort)).toBe(200)

        const status = await post(s.control, { cmd: 'status' })
        expect(status.state.on).toBe(true)

        const off = await post(s.control, { cmd: 'off' })
        expect(off.ok).toBe(true)
        expect(off.state.on).toBe(false)
        expect(readStore(s.dir).enabled).toBe(false)
        expect(s.sleeps).toEqual(['on', 'off'])
        await sleep(50)
        expect(await reachable(s.doorPort)).toBe(0)
    } finally { await s.done() }
})

test('remote is remembered across a restart and restored by start()', async () => {
    const s = await setup({ tunnel: 'none', host: 'http://127.0.0.1:$DOOR' })
    try {
        await setPassword(s.dir, 'correct horse battery')
        const first = createRemote({ ...s.options, restore: false })
        await post(first, { cmd: 'on' })
        expect(readStore(s.dir).enabled).toBe(true)
        await first.stop()   // server stops but the setting stays on
        expect(readStore(s.dir).enabled).toBe(true)
        await sleep(50)
        expect(await reachable(s.doorPort)).toBe(0)

        const second = createRemote({ ...s.options, restore: false })
        expect(second.state.on).toBe(false)
        await second.start()
        expect(second.state.on).toBe(true)
        expect(second.state.address).toBe(`http://127.0.0.1:${s.doorPort}`)
        expect(await reachable(s.doorPort)).toBe(200)
        await second.stop()
    } finally { await s.done() }
})

test('a tunnel that cannot start rolls back the door and does not remember being on', async () => {
    const s = await setup({ tunnel: 'cloudflare', host: 'osm.example.com' })
    try {
        await setPassword(s.dir, 'correct horse battery')
        const failed = await post(s.control, { cmd: 'on' })
        expect(failed.ok).toBe(false)
        expect(failed.error).toMatch(/token/i)
        expect(failed.state.on).toBe(false)
        expect(readStore(s.dir).enabled).not.toBe(true)
        expect(s.sleeps).toEqual([])
        await sleep(50)
        expect(await reachable(s.doorPort)).toBe(0)

        const unknown = createRemote({ ...s.options, load: () => ({ remote: { tunnel: 'bogus', host: '' } }) })
        const bad = await post(unknown, { cmd: 'on' })
        expect(bad.ok).toBe(false)
        expect(bad.error).toMatch(/tunnel kind/i)
    } finally { await s.done() }
})

test('state follows the tunnel address as a quick tunnel learns it', async () => {
    let fake: { state: { kind: 'quick'; address: string | null; restarts: number; running: boolean } } | undefined
    const make = (options: TunnelOptions): Tunnel => {
        const state = { kind: 'quick' as const, address: null as string | null, restarts: 0, running: false }
        fake = { state }
        return {
            kind: 'quick',
            get state() { return { ...state } },
            async start() { state.running = true },
            async stop() { state.running = false; state.address = null },
        }
    }
    const s = await setup({ tunnel: 'quick', host: '' }, { makeTunnel: make })
    try {
        await setPassword(s.dir, 'correct horse battery')
        const on = await post(s.control, { cmd: 'on' })
        expect(on.ok).toBe(true)
        expect(on.state.address).toBeNull()
        expect(fake!.state.running).toBe(true)
        fake!.state.address = 'https://abc.trycloudflare.com'
        expect((await post(s.control, { cmd: 'status' })).state.address).toBe('https://abc.trycloudflare.com')
        await post(s.control, { cmd: 'off' })
        expect(fake!.state.running).toBe(false)
    } finally { await s.done() }
})

test('POST /remote is the only accepted call, and sync tells the door to close revoked sockets', async () => {
    const s = await setup({ tunnel: 'none', host: 'http://127.0.0.1:$DOOR' })
    try {
        const get = await s.control.handle(new Request('http://127.0.0.1:7222/remote'))
        expect(get.status).toBe(405)
        await setPassword(s.dir, 'correct horse battery')
        await post(s.control, { cmd: 'on' })
        expect((await post(s.control, { cmd: 'sync' })).ok).toBe(true)
        expect((await post(s.control, { cmd: 'nonsense' })).status).toBe(400)
    } finally { await s.done() }
})

test('server-side password, revoke and token commands write remote.json and close sockets at once', async () => {
    const s = await setup({ tunnel: 'none', host: 'http://127.0.0.1:$DOOR' })
    try {
        await setPassword(s.dir, 'correct horse battery')
        expect((await post(s.control, { cmd: 'on' })).ok).toBe(true)
        const door = `http://127.0.0.1:${s.doorPort}`
        const old = await createDevice(s.dir, 'old phone')
        const ws = await new Promise<WebSocket>((resolve, reject) => {
            const socket = new WebSocket(`ws://127.0.0.1:${s.doorPort}/ws`, { headers: { Cookie: `osmium_session=${old.token}` } } as any)
            socket.onopen = () => resolve(socket)
            socket.onerror = () => reject(new Error('ws failed'))
            setTimeout(() => reject(new Error('ws timed out')), 3000)
        })
        const closed = new Promise<{ code: number; reason: string }>(resolve => { ws.onclose = event => resolve({ code: event.code, reason: event.reason }) })
        expect(await fetch(`${door}/agents`, { headers: { Cookie: `osmium_session=${old.token}` } }).then(r => r.status)).toBe(200)

        expect((await post(s.control, { cmd: 'password', hash: 'not a hash' })).status).toBe(400)
        expect(await verifyPassword(readStore(s.dir).password!, 'correct horse battery')).toBe(true)
        const hash = await hashPassword('new correct horse')
        const changed = await post(s.control, { cmd: 'password', hash })
        expect(changed.ok).toBe(true)
        const done = await Promise.race([closed, sleep(1000).then(() => ({ code: -1, reason: 'timeout' }))])
        expect(done).toEqual({ code: 4000, reason: 'signed out' })
        expect(readStore(s.dir).devices).toEqual([])
        expect(await verifyPassword(readStore(s.dir).password!, 'new correct horse')).toBe(true)
        expect(await verifyPassword(readStore(s.dir).password!, 'correct horse battery')).toBe(false)
        expect((await fetch(`${door}/agents`, { headers: { Cookie: `osmium_session=${old.token}` } })).status).toBe(401)
        expect(JSON.stringify(changed)).not.toContain(hash)

        expect((await post(s.control, { cmd: 'token', token: '' })).status).toBe(400)
        expect((await post(s.control, { cmd: 'token', token: 'stored-tunnel-token' })).ok).toBe(true)
        expect(readStore(s.dir).token).toBe('stored-tunnel-token')

        const fresh = await createDevice(s.dir, 'new phone')
        expect((await fetch(`${door}/agents`, { headers: { Cookie: `osmium_session=${fresh.token}` } })).status).toBe(200)
        expect((await post(s.control, { cmd: 'revoke', device: '' })).status).toBe(400)
        const revoked = await post(s.control, { cmd: 'revoke', device: fresh.device.hash })
        expect(revoked.ok).toBe(true)
        expect(readStore(s.dir).devices).toEqual([])
        expect((await fetch(`${door}/agents`, { headers: { Cookie: `osmium_session=${fresh.token}` } })).status).toBe(401)
        const again = await post(s.control, { cmd: 'revoke', device: fresh.device.hash })
        expect(again.status).toBe(404)
        expect(again.ok).toBe(false)
    } finally { await s.done() }
})

test('restoring keeps trying when the tunnel cannot start yet, 1s doubling to 60s, and off stops it', async () => {
    const attempts: number[] = []
    let remaining = 2
    const make = (options: TunnelOptions): Tunnel => {
        attempts.push(Date.now())
        const state = { kind: 'quick' as const, address: null as string | null, restarts: 0, running: false }
        return {
            kind: 'quick',
            get state() { return { ...state } },
            async start() {
                if (remaining > 0) { remaining--; throw new Error('network not up') }
                state.running = true
                state.address = 'https://recovered.example'
            },
            async stop() { state.running = false; state.address = null },
        }
    }
    const s = await setup({ tunnel: 'quick', host: '' }, { makeTunnel: make, retry: { initial: 25, max: 60 } })
    try {
        await setPassword(s.dir, 'correct horse battery')
        await updateStore(s.dir, store => { store.enabled = true })
        await s.control.start()
        expect(s.control.state.on).toBe(false)
        expect(s.control.state.error).toMatch(/network not up/)
        for (let i = 0; i < 100 && !s.control.state.on; i++) await sleep(10)
        expect(s.control.state.on).toBe(true)
        expect(s.control.state.address).toBe('https://recovered.example')
        expect(attempts.length).toBe(3)
        expect(attempts[1]! - attempts[0]!).toBeGreaterThanOrEqual(18)
        expect(attempts[2]! - attempts[1]!).toBeGreaterThanOrEqual(35)
        await post(s.control, { cmd: 'off' })
        expect(readStore(s.dir).enabled).toBe(false)
    } finally { await s.done() }
})

test('off stops a restore that is still waiting to retry', async () => {
    let attempts = 0
    const make = (): Tunnel => {
        attempts++
        const state = { kind: 'quick' as const, address: null, restarts: 0, running: false }
        return { kind: 'quick', get state() { return { ...state } }, async start() { throw new Error('still down') }, async stop() {} }
    }
    const s = await setup({ tunnel: 'quick', host: '' }, { makeTunnel: make, retry: { initial: 25, max: 60 } })
    try {
        await setPassword(s.dir, 'correct horse battery')
        await updateStore(s.dir, store => { store.enabled = true })
        await s.control.start()
        for (let i = 0; i < 100 && attempts < 2; i++) await sleep(10)
        expect(attempts).toBeGreaterThanOrEqual(2)
        await post(s.control, { cmd: 'off' })
        const seen = attempts
        await sleep(120)
        expect(attempts).toBe(seen)
        expect(readStore(s.dir).enabled).toBe(false)
    } finally { await s.done() }
})

test('remote on again switches to another tunnel or host when already on', async () => {
    let config = { tunnel: 'quick', host: 'one.example.com' }
    const events: string[] = []
    let count = 0
    const make = (options: TunnelOptions): Tunnel => {
        const n = ++count
        const state = { kind: options.kind, address: `https://${n}.example` as string | null, restarts: 0, running: false }
        return {
            kind: options.kind,
            get state() { return { ...state } },
            async start() { state.running = true; events.push(`start:${n}:${options.kind}:${options.host}`) },
            async stop() { state.running = false; state.address = null; events.push(`stop:${n}`) },
        }
    }
    const s = await setup({ tunnel: 'quick', host: 'one.example.com' }, { makeTunnel: make, load: () => ({ remote: config }) })
    try {
        await setPassword(s.dir, 'correct horse battery')
        const first = await post(s.control, { cmd: 'on' })
        expect(first.ok).toBe(true)
        expect(first.state.address).toBe('https://1.example')
        expect(first.state.kind).toBe('quick')
        expect(events).toEqual(['start:1:quick:one.example.com'])
        const again = await post(s.control, { cmd: 'on' })
        expect(again.ok).toBe(true)
        expect(count).toBe(1)
        expect(events.length).toBe(1)

        config = { tunnel: 'none', host: 'two.example.com' }
        const switched = await post(s.control, { cmd: 'on' })
        expect(switched.ok).toBe(true)
        expect(count).toBe(2)
        expect(switched.state.on).toBe(true)
        expect(switched.state.kind).toBe('none')
        expect(switched.state.address).toBe('https://2.example')
        expect(events).toEqual(['start:1:quick:one.example.com', 'start:2:none:two.example.com', 'stop:1'])
        expect(await reachable(s.doorPort)).toBe(200)

        await post(s.control, { cmd: 'on' })
        expect(count).toBe(2)
        config = { tunnel: 'bogus', host: '' }
        const bad = await post(s.control, { cmd: 'on' })
        expect(bad.ok).toBe(false)
        expect(bad.state.on).toBe(true)
        expect(bad.state.kind).toBe('none')
        expect(bad.state.address).toBe('https://2.example')
        expect(count).toBe(2)
        await post(s.control, { cmd: 'off' })
        expect(events.at(-1)).toBe('stop:2')
    } finally { await s.done() }
})
