import { expect, test } from 'bun:test'
import { existsSync, mkdtempSync, readFileSync, rmSync } from 'node:fs'
import { tmpdir } from 'node:os'
import { join } from 'node:path'
import { makeTunnel, cloudflareSignerOk, ensureCloudflared, parseTailscaleAddress, quickUrl, type TunnelOptions } from './tunnel'
import { readStore, setPassword, updateStore } from './password'

const home = () => mkdtempSync(join(tmpdir(), 'osmium-tunnel-'))
const cleanup = (dir: string) => rmSync(dir, { recursive: true, force: true })
const enc = new TextEncoder()

type Call = { cmd: string; args: string[]; env: Record<string, string | undefined>; opts: any }
type FakeProc = { pid?: number; exited: Promise<number>; stdout: ReadableStream<Uint8Array>; stderr: ReadableStream<Uint8Array>; kill(): void }
type Plan = (call: Call) => FakeProc

function fakeProcess({ lines = [], stdout = '', stderr = '', stay = false, life, code = 0, pid }: { lines?: string[]; stdout?: string; stderr?: string; stay?: boolean; life?: number; code?: number; pid?: number } = {}): FakeProc {
    let resolveExit!: (code: number) => void
    const exited = new Promise<number>(resolve => { resolveExit = resolve })
    let outControl!: ReadableStreamDefaultController<Uint8Array>
    let errControl!: ReadableStreamDefaultController<Uint8Array>
    const out = new ReadableStream<Uint8Array>({ start(controller) { outControl = controller; if (stdout) controller.enqueue(enc.encode(stdout)) } })
    const err = new ReadableStream<Uint8Array>({ start(controller) { errControl = controller; if (stderr) controller.enqueue(enc.encode(stderr)); for (const line of lines) controller.enqueue(enc.encode(line + '\n')) } })
    let done = false
    const finish = (value: number) => {
        if (done) return
        done = true
        try { outControl.close() } catch {}
        try { errControl.close() } catch {}
        resolveExit(value)
    }
    if (life !== undefined) setTimeout(() => finish(code), life)
    else if (!stay) queueMicrotask(() => finish(code))
    return { pid, exited, stdout: out, stderr: err, kill() { finish(0) } }
}

function recorder(plan: Plan) {
    const calls: Call[] = []
    const spawn = ((cmd: string, args: string[], opts: any) => {
        const call = { cmd, args: [...args], env: { ...(opts?.env ?? {}) }, opts }
        calls.push(call)
        return plan(call)
    }) as any
    return { calls, spawn }
}

const waitFor = async (check: () => boolean, ms = 3000) => {
    const end = Date.now() + ms
    while (Date.now() < end) { if (check()) return true; await Bun.sleep(5) }
    return false
}

function options(dir: string, spawn: any, extra: Partial<TunnelOptions> = {}): TunnelOptions {
    return {
        kind: 'quick', doorPort: 7225, home: dir, spawn, which: () => null, cloudflared: '/fake/cloudflared',
        env: {}, log: () => {}, timings: { initial: 20, max: 80, stable: 60 }, ...extra,
    }
}

test('quick tunnel learns the trycloudflare address from cloudflared, restarts when it dies, and stops its child', async () => {
    const dir = home()
    try {
        let round = 0
        const { calls, spawn } = recorder(() => {
            round++
            if (round === 1) return fakeProcess({ lines: ['INF |  https://first-words.trycloudflare.com  |'], life: 25 })
            return fakeProcess({ lines: ['INF |  https://second-words.trycloudflare.com  |'], stay: true })
        })
        const tunnel = makeTunnel(options(dir, spawn))
        await tunnel.start()
        expect(tunnel.state.running).toBe(true)
        expect(await waitFor(() => tunnel.state.address === 'https://first-words.trycloudflare.com')).toBe(true)
        expect(await waitFor(() => tunnel.state.address === 'https://second-words.trycloudflare.com')).toBe(true)
        expect(tunnel.state.restarts).toBe(1)
        expect(calls[0]!.args).toEqual(['tunnel', '--no-autoupdate', '--url', 'http://127.0.0.1:7225'])
        expect(calls.length).toBe(2)
        await tunnel.stop()
        expect(tunnel.state.running).toBe(false)
        expect(tunnel.state.address).toBeNull()
    } finally { cleanup(dir) }
})

test('a dead tunnel is restarted with backoff 1s doubling to 60s, reset after a minute up', async () => {
    const dir = home()
    try {
        const times: number[] = []
        const { spawn } = recorder(() => {
            times.push(Date.now())
            return fakeProcess({ life: 1, code: 1 })
        })
        const tunnel = makeTunnel(options(dir, spawn, { timings: { initial: 18, max: 72, stable: 35 } }))
        await tunnel.start()
        // 4 quick deaths: waits 18, 36, 72, 72 before the next attempt
        await waitFor(() => times.length >= 5, 4000)
        expect(times.length).toBeGreaterThanOrEqual(5)
        await tunnel.stop()
        const gaps = times.slice(1).map((at, i) => at - times[i]!)
        expect(gaps[0]!).toBeGreaterThanOrEqual(12)
        expect(gaps[1]!).toBeGreaterThanOrEqual(28)
        expect(gaps[2]!).toBeGreaterThanOrEqual(60)
        expect(gaps[3]!).toBeGreaterThanOrEqual(60)
        expect(gaps[2]!).toBeLessThan(250)

        // two quick deaths raise the wait to 80ms; one process up longer than stable resets it to 20ms
        const resetTimes: number[] = []
        let n = 0
        const reset = recorder(() => {
            resetTimes.push(Date.now())
            n++
            return fakeProcess({ life: n === 3 ? 55 : 1, code: 1 })
        })
        const second = makeTunnel(options(dir, reset.spawn, { timings: { initial: 20, max: 80, stable: 30 } }))
        await second.start()
        await waitFor(() => resetTimes.length >= 4, 3000)
        await second.stop()
        const afterLongRun = resetTimes[3]! - resetTimes[2]!
        expect(afterLongRun).toBeGreaterThanOrEqual(60)   // 55ms up + 20ms wait
        expect(afterLongRun).toBeLessThan(110)            // not 55ms + 80ms
    } finally { cleanup(dir) }
})

test('cloudflare named tunnel takes its token from env, never argv, and uses host as address', async () => {
    const dir = home()
    try {
        const { calls, spawn } = recorder(() => fakeProcess({ stay: true }))
        const tunnel = makeTunnel(options(dir, spawn, { kind: 'cloudflare', host: 'osm.example.com', token: 'super-secret-token', cloudflared: '/fake/cloudflared' }))
        await tunnel.start()
        expect(tunnel.state.address).toBe('https://osm.example.com')
        expect(tunnel.state.running).toBe(true)
        expect(calls.length).toBe(1)
        expect(calls[0]!.args).toEqual(['tunnel', '--no-autoupdate', 'run'])
        expect(JSON.stringify(calls[0]!.args)).not.toContain('super-secret-token')
        expect(calls[0]!.env.TUNNEL_TOKEN).toBe('super-secret-token')
        await tunnel.stop()

        // the token can live in remote.json; a missing token or host refuses
        await setPassword(dir, 'correct horse battery')
        await updateStore(dir, store => { store.token = 'stored-token' })
        const fromStore = makeTunnel(options(dir, spawn, { kind: 'cloudflare', host: 'https://osm.example.com', cloudflared: '/fake/cloudflared' }))
        await fromStore.start()
        expect(fromStore.state.address).toBe('https://osm.example.com')
        expect(calls.at(-1)!.env.TUNNEL_TOKEN).toBe('stored-token')
        await fromStore.stop()

        await expect(makeTunnel(options(dir, spawn, { kind: 'cloudflare', host: 'osm.example.com', token: '', cloudflared: '/fake/cloudflared' })).start()).rejects.toThrow(/token/)
        await expect(makeTunnel(options(dir, spawn, { kind: 'cloudflare', host: '', token: 'x', cloudflared: '/fake/cloudflared' })).start()).rejects.toThrow(/host/)
    } finally { cleanup(dir) }
})

test('tailscale stand-in: serve to the door, learn the fixed https address, undo on stop', async () => {
    const dir = home()
    try {
        const { calls, spawn } = recorder(call => {
            if (call.args[0] === 'status') return fakeProcess({ stdout: JSON.stringify({ Self: { DNSName: 'my-pc.tail1234.ts.net.' } }), code: 0 })
            return fakeProcess({ code: 0 })
        })
        const tunnel = makeTunnel(options(dir, spawn, { kind: 'tailscale', which: () => 'tailscale' }))
        await tunnel.start()
        expect(tunnel.state.address).toBe('https://my-pc.tail1234.ts.net')
        expect(tunnel.state.running).toBe(true)
        expect(calls.some(call => call.args[0] === 'serve' && call.args.includes('http://127.0.0.1:7225'))).toBe(true)
        expect(calls.some(call => call.args[0] === 'serve' && call.args.includes('off'))).toBe(false)
        await tunnel.stop()
        expect(tunnel.state.running).toBe(false)
        expect(tunnel.state.address).toBeNull()
        const undo = calls.at(-1)!
        expect(undo.args[0]).toBe('serve')
        expect(undo.args.includes('off')).toBe(true)
        expect(undo.args.includes('--https=443')).toBe(true)
        expect(calls.some(call => call.args[0] === 'serve' && call.args.includes('off'))).toBe(true)

        // no tailscale installed is an error, not a silent no-op
        const missing = makeTunnel(options(dir, spawn, { kind: 'tailscale', which: () => null }))
        await expect(missing.start()).rejects.toThrow(/tailscale/)
    } finally { cleanup(dir) }
})

test('none kind runs no command and uses host if given', async () => {
    const dir = home()
    try {
        const { calls, spawn } = recorder(() => { throw new Error('should not spawn') })
        const tunnel = makeTunnel(options(dir, spawn, { kind: 'none', host: 'my.example.com' }))
        await tunnel.start()
        expect(tunnel.state.address).toBe('https://my.example.com')
        expect(tunnel.state.running).toBe(true)
        await tunnel.stop()
        expect(tunnel.state.running).toBe(false)
        expect(calls.length).toBe(0)
        const silent = makeTunnel(options(dir, spawn, { kind: 'none', host: '' }))
        await silent.start()
        expect(silent.state.address).toBeNull()
        await silent.stop()
    } finally { cleanup(dir) }
})

test('cloudflared download goes to ~/.osm/bin, checks the Cloudflare signature, and says it is downloading', async () => {
    const dir = home()
    try {
        const logs: string[] = []
        const fetched: string[] = []
        const result = await ensureCloudflared({
            home: dir, platform: 'win32', arch: 'x64', which: () => null, log: line => logs.push(line),
            fetch: (async (url: any) => { fetched.push(String(url)); return new Response(new Uint8Array([77, 90, 1, 2, 3])) }) as any,
            verify: async () => true,
        })
        expect(result).toBe(join(dir, '.osm', 'bin', 'cloudflared.exe'))
        expect([...readFileSync(result)]).toEqual([77, 90, 1, 2, 3])
        expect(fetched).toEqual(['https://github.com/cloudflare/cloudflared/releases/latest/download/cloudflared-windows-amd64.exe'])
        expect(logs.join('\n').toLowerCase()).toContain('download')

        // an invalid signature is refused and leaves no binary behind
        const badDir = home()
        try {
            const badPath = join(badDir, '.osm', 'bin', 'cloudflared.exe')
            const bad = ensureCloudflared({
                home: badDir, platform: 'win32', arch: 'x64', which: () => null, log: () => {},
                fetch: (async () => new Response(new Uint8Array([1, 2, 3]))) as any, verify: async () => false,
            })
            await expect(bad).rejects.toThrow(/signature|Cloudflare/i)
            expect(existsSync(badPath)).toBe(false)
        } finally { cleanup(badDir) }

        // one on PATH is used without downloading
        let downloaded = false
        const onPath = await ensureCloudflared({ home: dir, platform: 'win32', arch: 'x64', which: () => 'C:/tools/cloudflared.exe', log: () => {}, fetch: (async () => { downloaded = true; return new Response('') }) as any })
        expect(onPath).toBe('C:/tools/cloudflared.exe')
        expect(downloaded).toBe(false)
    } finally { cleanup(dir) }
})

test('only a valid Authenticode signature from Cloudflare, Inc. counts', () => {
    expect(cloudflareSignerOk({ status: 'Valid', subject: 'CN="Cloudflare, Inc.", O="Cloudflare, Inc.", L=San Francisco, S=California, C=US' })).toBe(true)
    expect(cloudflareSignerOk({ status: 'Valid', subject: 'CN=Microsoft Windows, O=Microsoft Corporation, L=Redmond, S=Washington, C=US' })).toBe(false)
    expect(cloudflareSignerOk({ status: 'HashMismatch', subject: 'O="Cloudflare, Inc."' })).toBe(false)
    expect(cloudflareSignerOk({ status: 'NotSigned', subject: '' })).toBe(false)
    expect(cloudflareSignerOk(null)).toBe(false)
    expect(cloudflareSignerOk('{"status":"Valid","subject":"O=Cloudflare, Inc."}')).toBe(true)
})

test('helpers parse quick addresses and tailscale status', () => {
    expect(quickUrl('INF |  https://abc-def-123.trycloudflare.com  |')).toBe('https://abc-def-123.trycloudflare.com')
    expect(quickUrl('https://example.com')).toBeNull()
    expect(parseTailscaleAddress(JSON.stringify({ Self: { DNSName: 'box.tail.ts.net.' } }))).toBe('https://box.tail.ts.net')
    expect(parseTailscaleAddress('warning\n{"Self":{"DNSName":"a.b.ts.net"}}')).toBe('https://a.b.ts.net')
    expect(parseTailscaleAddress('not json')).toBeNull()
})

test('the cloudflared pid is remembered in remote.json and cleared on clean stop', async () => {
    const dir = home()
    try {
        const { spawn } = recorder(() => fakeProcess({ pid: 4321, stay: true }))
        const tunnel = makeTunnel(options(dir, spawn, { cloudflared: '/fake/cloudflared' }))
        await tunnel.start()
        expect(await waitFor(() => readStore(dir).tunnelPid === 4321)).toBe(true)
        expect(readStore(dir).tunnelPath).toBe('/fake/cloudflared')
        await tunnel.stop()
        expect(readStore(dir).tunnelPid).toBeUndefined()
        expect(readStore(dir).tunnelPath).toBeUndefined()
    } finally { cleanup(dir) }
})

test('a stale cloudflared pid is ended before a new one starts, only if it is still cloudflared from the same path', async () => {
    const scenarios: { stored: string; info: { name?: string; path?: string } | null; killed: boolean }[] = [
        { stored: '/fake/cloudflared', info: { name: 'cloudflared.exe', path: '/fake/cloudflared' }, killed: true },
        { stored: '/other/cloudflared', info: { name: 'cloudflared.exe', path: '/fake/cloudflared' }, killed: false },
        { stored: '/fake/cloudflared', info: { name: 'notepad.exe', path: 'C:/Windows/notepad.exe' }, killed: false },
        { stored: '/fake/cloudflared', info: null as { name?: string; path?: string } | null, killed: false },
    ]
    for (const scenario of scenarios) {
        const dir = home()
        try {
            await updateStore(dir, store => { store.tunnelPid = 4242; store.tunnelPath = scenario.stored })
            const events: string[] = []
            let inspected: number[] = []
            const { spawn } = recorder(() => { events.push('spawn'); return fakeProcess({ pid: 5555, stay: true }) })
            const tunnel = makeTunnel(options(dir, spawn, {
                cloudflared: '/fake/cloudflared',
                inspectProcess: async pid => { inspected.push(pid); return scenario.info },
                killProcess: pid => { events.push(`kill:${pid}`) },
            }))
            await tunnel.start()
            if (scenario.killed) expect(events).toEqual(['kill:4242', 'spawn'])
            else expect(events).toEqual(['spawn'])
            if (scenario.stored === '/fake/cloudflared') expect(inspected).toEqual([4242])
            else expect(inspected).toEqual([])
            expect(await waitFor(() => readStore(dir).tunnelPid === 5555)).toBe(true)
            expect(readStore(dir).tunnelPath).toBe('/fake/cloudflared')
            await tunnel.stop()
            expect(readStore(dir).tunnelPid).toBeUndefined()
        } finally { cleanup(dir) }
    }
})
