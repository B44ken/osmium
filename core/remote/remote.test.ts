import { expect, test } from 'bun:test'
import { mkdtempSync, rmSync } from 'node:fs'
import { tmpdir } from 'node:os'
import { join } from 'node:path'
import { createRemote, type RemoteOptions } from './remote'
import { readStore, setPassword, updateStore } from './password'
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
    const target = Bun.serve({ hostname: '127.0.0.1', port: 0, fetch: () => new Response('target') })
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
