import { expect, test } from 'bun:test'
import { existsSync, mkdirSync, mkdtempSync, readFileSync, rmSync, writeFileSync } from 'node:fs'
import { tmpdir } from 'node:os'
import { join, resolve } from 'node:path'
import { runCli, waitForTunnel, type CliIO } from './cli'
import { createDevice, listDevices, readStore, revokeDeviceHash, setPassword, setPasswordHash, storeFile, updateStore, verifyPassword } from './password'

const home = () => mkdtempSync(join(tmpdir(), 'osmium-cli-'))
const cleanup = (dir: string) => rmSync(dir, { recursive: true, force: true })
const root = resolve(import.meta.dir, '../..')

async function freePort() {
    const probe = Bun.serve({ hostname: '127.0.0.1', port: 0, fetch: () => new Response('') })
    const port = probe.port!
    await probe.stop(true)
    return port
}

async function fakeService(port: number, handler: (body: any, calls: any[]) => any) {
    const calls: any[] = []
    const server = Bun.serve({
        hostname: '127.0.0.1', port,
        async fetch(request) {
            const url = new URL(request.url)
            if (url.pathname !== '/remote' || request.method !== 'POST') return new Response('not found', { status: 404 })
            const body = await request.json().catch(() => ({}))
            calls.push(body)
            return Response.json(await handler(body, calls))
        },
    })
    return { port, calls, server, stop: () => server.stop(true) }
}

function capture(extra: Partial<CliIO> = {}) {
    const outputs: string[] = [], errors: string[] = []
    const io: CliIO = { out: line => outputs.push(line), err: line => errors.push(line), sleep: Bun.sleep, ...extra }
    return { io, outputs, errors, out: () => outputs.join('\n'), err: () => errors.join('\n') }
}

test('osm password generates and shows a strong password once when empty, saving only its hash', async () => {
    const dir = home()
    const port = await freePort()
    const service = await fakeService(port, async body => {
        if (body.cmd === 'password') await setPasswordHash(dir, body.hash)
        return { ok: true, state: { on: false } }
    })
    try {
        const c = capture({ home: dir, env: { OSM_PORT: String(port) }, secret: async () => '' })
        expect(await runCli(['password'], c.io)).toBe(0)
        const match = /generated password: (\S+)/.exec(c.out())
        expect(match).not.toBeNull()
        const password = match![1]!
        expect(password.length).toBeGreaterThanOrEqual(20)
        const store = readStore(dir)
        expect(store.password).toStartWith('$argon2id$')
        expect(await verifyPassword(store.password!, password)).toBe(true)
        expect(readFileSync(storeFile(dir), 'utf8')).not.toContain(password)
        expect(c.out()).not.toContain(store.password!)
        expect(service.calls.length).toBe(1)
        expect(service.calls[0].cmd).toBe('password')
        expect(service.calls[0].hash).toBe(store.password)
        expect(JSON.stringify(service.calls[0])).not.toContain(password)
        expect(c.err()).toBe('')
    } finally { await service.stop(); cleanup(dir) }
})

test('osm password checks length and confirmation, and changing it signs every device out', async () => {
    const dir = home()
    const port = await freePort()
    const service = await fakeService(port, async body => {
        if (body.cmd === 'password') await setPasswordHash(dir, body.hash)
        return { ok: true, state: { on: false } }
    })
    try {
        const short = capture({ home: dir, env: { OSM_PORT: String(port) }, secret: async () => 'short' })
        expect(await runCli(['password'], short.io)).toBe(1)
        expect(short.err()).toMatch(/at least 10/)
        expect(existsSync(storeFile(dir))).toBe(false)

        const answers = ['correct horse battery', 'not the same password']
        const mismatch = capture({ home: dir, env: { OSM_PORT: String(port) }, secret: async () => answers.shift()! })
        expect(await runCli(['password'], mismatch.io)).toBe(1)
        expect(mismatch.err()).toMatch(/did not match/)
        expect(service.calls.length).toBe(0)

        await setPassword(dir, 'old correct horse')
        await createDevice(dir, 'Chrome on Windows')
        await createDevice(dir, 'Safari on iPhone')
        const answers2 = ['new correct horse', 'new correct horse']
        const changed = capture({ home: dir, env: { OSM_PORT: String(port) }, secret: async () => answers2.shift()! })
        expect(await runCli(['password'], changed.io)).toBe(0)
        expect(changed.out()).toMatch(/every device was signed out/i)
        expect(changed.out()).not.toContain('new correct horse')
        expect(listDevices(dir).length).toBe(0)
        expect(await verifyPassword(readStore(dir).password!, 'new correct horse')).toBe(true)
        expect(service.calls.map(call => call.cmd)).toEqual(['password'])
        expect(JSON.stringify(service.calls[0])).not.toContain('new correct horse')
        expect(service.calls[0].hash).toBe(readStore(dir).password!)
    } finally { await service.stop(); cleanup(dir) }
})

test('osm devices lists devices and rm N signs one out and tells the server to close its sockets', async () => {
    const dir = home()
    const port = await freePort()
    const service = await fakeService(port, async body => {
        if (body.cmd === 'revoke') await revokeDeviceHash(dir, body.device)
        return { ok: true, state: { on: false } }
    })
    try {
        await setPassword(dir, 'correct horse battery')
        const first = await createDevice(dir, 'Mozilla/5.0 (Windows NT 10.0) Chrome/130.0')
        await createDevice(dir, 'Mozilla/5.0 (iPhone; CPU iPhone OS 18_0 like Mac OS X) Version/18.0 Safari/604.1')
        const list = capture({ home: dir, env: { OSM_PORT: String(port) } })
        expect(await runCli(['devices'], list.io)).toBe(0)
        expect(list.out()).toContain('1. Chrome on Windows')
        expect(list.out()).toContain('2. Safari on iPhone')

        const remove = capture({ home: dir, env: { OSM_PORT: String(port) } })
        expect(await runCli(['devices', 'rm', '1'], remove.io)).toBe(0)
        expect(remove.out()).toContain('signed out: Chrome on Windows')
        expect(listDevices(dir).map(device => device.label)).toEqual(['Safari on iPhone'])
        expect(service.calls.at(-1)).toEqual({ cmd: 'revoke', device: first.device.hash })

        const missing = capture({ home: dir, env: { OSM_PORT: String(port) } })
        const before = service.calls.length
        expect(await runCli(['devices', 'rm', '9'], missing.io)).toBe(1)
        expect(missing.err()).toMatch(/no device 9/)
        expect(service.calls.length).toBe(before)
    } finally { await service.stop(); cleanup(dir) }
})

test('osm remote token is read without echo and saved; status and off talk to the server', async () => {
    const dir = home()
    const port = await freePort()
    const state = { on: true, kind: 'quick', address: 'https://abc-def.trycloudflare.com', doorPort: 7225 }
    const service = await fakeService(port, async body => {
        if (body.cmd === 'token') await updateStore(dir, store => { store.token = body.token })
        if (body.cmd === 'off') return { ok: true, state: { on: false, kind: 'quick', address: null, doorPort: 7225 } }
        return { ok: true, state }
    })
    try {
        const token = capture({ home: dir, env: { OSM_PORT: String(port) }, secret: async prompt => { expect(prompt).toMatch(/token/i); return '  tunnel-token-secret  ' } })
        expect(await runCli(['remote', 'token'], token.io)).toBe(0)
        expect(readStore(dir).token).toBe('tunnel-token-secret')
        expect(token.out()).not.toContain('tunnel-token-secret')
        expect(token.out()).toMatch(/saved/)
        expect(service.calls[0]).toEqual({ cmd: 'token', token: 'tunnel-token-secret' })

        const status = capture({ home: dir, env: { OSM_PORT: String(port) } })
        expect(await runCli(['remote'], status.io)).toBe(0)
        expect(status.out()).toContain('on')
        expect(status.out()).toContain('https://abc-def.trycloudflare.com')
        expect(status.out()).toContain('7225')

        const off = capture({ home: dir, env: { OSM_PORT: String(port) } })
        expect(await runCli(['remote', 'off'], off.io)).toBe(0)
        expect(off.out()).toContain('off')
        expect(service.calls.map(call => call.cmd)).toEqual(['token', 'status', 'off'])
    } finally { await service.stop(); cleanup(dir) }
})

test('while the server runs errors do not fall back to the file; when it is down the cli writes remote.json itself', async () => {
    const dir = home()
    const port = await freePort()
    const service = await fakeService(port, () => ({ ok: false, error: 'server said no' }))
    const down = await freePort()
    try {
        await setPassword(dir, 'old correct horse')
        const device = await createDevice(dir, 'Chrome on Windows')
        const before = readFileSync(storeFile(dir), 'utf8')

        const pw = capture({ home: dir, env: { OSM_PORT: String(port) }, secret: (() => { const a = ['new correct horse', 'new correct horse']; return async () => a.shift()! })() })
        expect(await runCli(['password'], pw.io)).toBe(1)
        expect(pw.err()).toContain('server said no')
        const rm = capture({ home: dir, env: { OSM_PORT: String(port) } })
        expect(await runCli(['devices', 'rm', '1'], rm.io)).toBe(1)
        expect(rm.err()).toContain('server said no')
        const tok = capture({ home: dir, env: { OSM_PORT: String(port) }, secret: async () => 'token-from-cli' })
        expect(await runCli(['remote', 'token'], tok.io)).toBe(1)
        expect(tok.err()).toContain('server said no')
        expect(readFileSync(storeFile(dir), 'utf8')).toBe(before)
        expect(readStore(dir).token).toBeUndefined()
        expect(listDevices(dir)[0]!.hash).toBe(device.device.hash)
        expect(await verifyPassword(readStore(dir).password!, 'old correct horse')).toBe(true)

        // server down: the cli writes the same three changes itself
        const pwDown = capture({ home: dir, env: { OSM_PORT: String(down) }, secret: (() => { const a = ['newer correct horse', 'newer correct horse']; return async () => a.shift()! })() })
        expect(await runCli(['password'], pwDown.io)).toBe(0)
        expect(listDevices(dir).length).toBe(0)
        expect(await verifyPassword(readStore(dir).password!, 'newer correct horse')).toBe(true)
        const newDevice = await createDevice(dir, 'Safari on iPhone')
        const rmDown = capture({ home: dir, env: { OSM_PORT: String(down) } })
        expect(await runCli(['devices', 'rm', '1'], rmDown.io)).toBe(0)
        expect(listDevices(dir).length).toBe(0)
        const tokDown = capture({ home: dir, env: { OSM_PORT: String(down) }, secret: async () => 'down-token' })
        expect(await runCli(['remote', 'token'], tokDown.io)).toBe(0)
        expect(readStore(dir).token).toBe('down-token')
    } finally { await service.stop(); cleanup(dir) }
})

test('status and off still work from the saved setting when the server is not running', async () => {
    const dir = home()
    const port = await freePort()
    try {
        await updateStore(dir, store => { store.enabled = true })
        const status = capture({ home: dir, env: { OSM_PORT: String(port) }, load: () => ({ remote: { tunnel: 'none', host: '' } }) })
        expect(await runCli(['remote', 'status'], status.io)).toBe(0)
        expect(status.out()).toContain('(server not running)')
        const off = capture({ home: dir, env: { OSM_PORT: String(port) }, load: () => ({ remote: { tunnel: 'none', host: '' } }) })
        expect(await runCli(['remote', 'off'], off.io)).toBe(0)
        expect(readStore(dir).enabled).toBe(false)
        expect(off.out()).toContain('off')
    } finally { cleanup(dir) }
})

test('osm remote on refuses without a password, downloads cloudflared when needed, waits for the address to answer, and prints address and QR', async () => {
    const dir = home()
    const port = await freePort()
    const hello = Bun.serve({ hostname: '127.0.0.1', port: 0, fetch: () => new Response('door', { status: 200 }) })
    const address = `http://127.0.0.1:${hello.port}`
    let statusCalls = 0
    const service = await fakeService(port, body => {
        if (body.cmd === 'on') return { ok: true, state: { on: true, kind: 'quick', address: null, doorPort: 7225 } }
        if (body.cmd === 'status') {
            statusCalls++
            return { ok: true, state: { on: true, kind: 'quick', address: statusCalls >= 2 ? address : null, doorPort: 7225 } }
        }
        return { ok: true, state: { on: false } }
    })
    try {
        const noPassword = capture({ home: dir, env: { OSM_PORT: String(port) }, load: () => ({ remote: { tunnel: 'quick', host: '' } }) })
        expect(await runCli(['remote', 'on'], noPassword.io)).toBe(1)
        expect(noPassword.err()).toMatch(/password/i)
        expect(service.calls.length).toBe(0)

        await setPassword(dir, 'correct horse battery')
        const downloads: string[] = []
        const c = capture({
            home: dir, env: { OSM_PORT: String(port) },
            load: () => ({ remote: { tunnel: 'quick', host: '' } }),
            ensureCloudflared: async (opts: any) => { downloads.push(opts.home); opts.log('downloading cloudflared from Cloudflare...'); return '/fake/cloudflared' },
            sleep: Bun.sleep,
            remoteWait: { poll: 10, interval: 10, addressTimeout: 1000, answerTimeout: 1000, fetchTimeout: 500 },
        })
        expect(await runCli(['remote', 'on'], c.io)).toBe(0)
        expect(downloads).toEqual([dir])
        expect(c.out()).toMatch(/download/i)
        expect(statusCalls).toBeGreaterThanOrEqual(2)
        expect(c.out().split('\n').some(line => line === address)).toBe(true)
        expect(/[█▀▄]/.test(c.out())).toBe(true)
        expect(c.err()).toBe('')

        // none with a host does not need cloudflared and also verifies the address
        let ensured = false
        const none = capture({
            home: dir, env: { OSM_PORT: String(port) },
            load: () => ({ remote: { tunnel: 'none', host: address } }),
            ensureCloudflared: (async () => { ensured = true; return 'x' }) as any,
            remoteWait: { poll: 5, interval: 5, addressTimeout: 500, answerTimeout: 500, fetchTimeout: 300 },
        })
        // the fake service returns a quick state with no address then address on the second status call
        statusCalls = 0
        expect(await runCli(['remote', 'on'], none.io)).toBe(0)
        expect(ensured).toBe(false)
    } finally { await service.stop(); await hello.stop(true); cleanup(dir) }
})

test('osm remote on starts the local server if it is not running and can, otherwise says so', async () => {
    const dir = home()
    const port = await freePort()
    const hello = Bun.serve({ hostname: '127.0.0.1', port: 0, fetch: () => new Response('door', { status: 200 }) })
    const address = `http://127.0.0.1:${hello.port}`
    try {
        await setPassword(dir, 'correct horse battery')
        const base = { home: dir, env: { OSM_PORT: String(port) }, load: () => ({ remote: { tunnel: 'none', host: address } }), remoteWait: { poll: 5, interval: 5, addressTimeout: 500, answerTimeout: 500, fetchTimeout: 300 } }
        const unreachable = capture(base)
        expect(await runCli(['remote', 'on'], unreachable.io)).toBe(1)
        expect(unreachable.err()).toMatch(/could not reach/)

        let service: Awaited<ReturnType<typeof fakeService>> | undefined
        const started = capture({
            ...base,
            ensureServer: async () => {
                service = await fakeService(port, () => ({ ok: true, state: { on: true, kind: 'none', address, doorPort: 7225 } }))
            },
        })
        expect(await runCli(['remote', 'on'], started.io)).toBe(0)
        expect(started.out()).toContain(address)
        await service?.stop()
    } finally { await hello.stop(true); cleanup(dir) }
})

test('waitForTunnel retries until the door answers, and gives up after the timeout', async () => {
    let tries = 0
    const flaky = (async () => {
        tries++
        if (tries < 3) throw new Error('not routed yet')
        return new Response('x', { status: 401 })
    }) as any
    expect(await waitForTunnel('https://abc.example/', flaky, 1000, 5, 100)).toBe(true)
    expect(tries).toBe(3)
    const down = (async () => { throw new Error('down') }) as any
    const began = Date.now()
    expect(await waitForTunnel('https://abc.example', down, 40, 10, 100)).toBe(false)
    expect(Date.now() - began).toBeGreaterThanOrEqual(30)
})

test('the osm command line reads secrets from a pipe without echoing them', async () => {
    const dir = home()
    mkdirSync(join(dir, '.osm'), { recursive: true })
    writeFileSync(join(dir, '.osm', 'osm.yaml'), "remote:\n  tunnel: 'none'\n  host: ''\n")
    const port = await freePort()
    const hello = Bun.serve({ hostname: '127.0.0.1', port: 0, fetch: () => new Response('door', { status: 200 }) })
    const address = `http://127.0.0.1:${hello.port}`
    const service = await fakeService(port, async body => {
        if (body.cmd === 'token') await updateStore(dir, store => { store.token = body.token })
        if (body.cmd === 'password') await setPasswordHash(dir, body.hash)
        if (body.cmd === 'revoke') await revokeDeviceHash(dir, body.device)
        if (body.cmd === 'on' || body.cmd === 'status') return { ok: true, state: { on: true, kind: 'none', address, doorPort: 7225 } }
        return { ok: true, state: { on: false, kind: 'none', address: null, doorPort: 7225 } }
    })
    const env = { ...process.env, USERPROFILE: dir, HOME: dir, OSM_PORT: String(port) }
    const run = async (args: string[], input: string) => {
        const proc = Bun.spawn([process.execPath, join(root, 'core/cmd/osm.ts'), ...args], { cwd: root, env, stdin: 'pipe', stdout: 'pipe', stderr: 'pipe', windowsHide: true })
        proc.stdin.write(input)
        proc.stdin.end()
        const [stdout, stderr, code] = await Promise.all([new Response(proc.stdout as any).text(), new Response(proc.stderr as any).text(), proc.exited])
        return { stdout, stderr, code }
    }
    try {
        const token = await run(['remote', 'token'], 'pipe-secret-token\n')
        expect(token.code).toBe(0)
        expect(token.stdout).toMatch(/saved/)
        expect(token.stdout).not.toContain('pipe-secret-token')
        expect(readStore(dir).token).toBe('pipe-secret-token')

        const generated = await run(['password'], '\n')
        expect(generated.code).toBe(0)
        const match = /generated password: (\S+)/.exec(generated.stdout)
        expect(match).not.toBeNull()
        expect(await verifyPassword(readStore(dir).password!, match![1]!)).toBe(true)

        const devices = await run(['devices'], '')
        expect(devices.code).toBe(0)
        expect(devices.stdout).toContain('no devices signed in')

        const on = await run(['remote', 'on'], '')
        expect(on.code).toBe(0)
        expect(on.stdout).toContain(address)
        expect(/[█▀▄]/.test(on.stdout)).toBe(true)
        const off = await run(['remote', 'off'], '')
        expect(off.code).toBe(0)
        expect(off.stdout).toContain('off')
    } finally { await service.stop(); await hello.stop(true); cleanup(dir) }
})
