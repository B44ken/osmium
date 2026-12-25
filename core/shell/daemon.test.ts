import { expect, test } from 'bun:test'
import { existsSync, mkdirSync, readFileSync, rmSync, utimesSync, writeFileSync } from 'node:fs'
import { tmpdir } from 'node:os'
import { join } from 'node:path'
import { setPassword, updateStore } from '../remote/password'
import { listenControl, supervise, type Control } from './daemon'
import { always, connect, stop } from './open'

const tempDir = () => {
    const dir = join(tmpdir(), `osmium-daemon-${crypto.randomUUID()}`)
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
const waitFor = async (check: () => Promise<boolean> | boolean, ms = 8000) => {
    const end = Date.now() + ms
    while (Date.now() < end) { if (await check()) return true; await Bun.sleep(20) }
    return false
}
const health = async (port: number) => {
    try {
        const response = await fetch(`http://127.0.0.1:${port}/health`, { signal: AbortSignal.timeout(500) })
        return { status: response.status, started: Number(response.headers.get('x-osmium-started')) || 0 }
    } catch { return { status: 0, started: 0 } }
}

test('the supervisor waits 1s, doubling to 60s, and ends on a clean exit', async () => {
    const dir = tempDir()
    try {
        const counter = join(dir, 'n'), script = join(dir, 'crash.ts')
        writeFileSync(script, `import { existsSync, readFileSync, writeFileSync } from 'node:fs'
const file = process.env.COUNTER!
const n = existsSync(file) ? Number(readFileSync(file, 'utf8')) : 0
writeFileSync(file, String(n + 1))
process.exit(n >= 7 ? 0 : 1)
`)
        const delays: number[] = []
        const code = await supervise(script, {
            env: { ...process.env, COUNTER: counter },
            sleep: async (ms: number | Date) => { delays.push(Number(ms)) },
            stdout: 'ignore', stderr: 'ignore',
        })
        expect(code).toBe(0)
        expect(delays).toEqual([1000, 2000, 4000, 8000, 16000, 32000, 60000])
    } finally { cleanup(dir) }
})

test('the wait starts over at one second after a minute of running', async () => {
    const dir = tempDir()
    const real = Date.now
    let clock = real()
    Date.now = () => clock
    try {
        const counter = join(dir, 'n'), script = join(dir, 'crash.ts')
        writeFileSync(script, `import { existsSync, readFileSync, writeFileSync } from 'node:fs'
const file = process.env.COUNTER!
const n = existsSync(file) ? Number(readFileSync(file, 'utf8')) : 0
writeFileSync(file, String(n + 1))
process.exit(n >= 2 ? 0 : 1)
`)
        const delays: number[] = []
        let launched = 0
        const code = await supervise(script, {
            env: { ...process.env, COUNTER: counter },
            sleep: async (ms: number | Date) => { delays.push(Number(ms)) },
            // the second run lasts over a minute before it dies
            onServer: () => { launched++; if (launched === 2) clock += 61_000 },
            stdout: 'ignore', stderr: 'ignore',
        })
        expect(code).toBe(0)
        expect(delays).toEqual([1000, 1000])
    } finally { Date.now = real; cleanup(dir) }
})

test('the supervisor brings a killed server back and ends on a clean quit', async () => {
    const port = await freePort(), dir = tempDir()
    const pids: number[] = []
    const env = { ...process.env, OSM_PORT: String(port), USERPROFILE: dir, HOME: dir }
    const running = supervise(join(import.meta.dir, 'server.ts'), {
        env, onServer: proc => pids.push(proc.pid), stdout: 'ignore', stderr: 'ignore',
    })
    try {
        expect(await waitFor(async () => (await health(port)).status === 200, 8000)).toBe(true)
        const before = await health(port)
        expect(before.started).toBeGreaterThan(0)
        if (process.platform === 'win32') await Bun.spawn(['taskkill', '/F', '/PID', String(pids[0])], { stdout: 'ignore', stderr: 'ignore' }).exited
        else process.kill(pids[0]!, 'SIGKILL')
        expect(await waitFor(async () => { const now = await health(port); return now.status === 200 && now.started !== before.started }, 8000)).toBe(true)
        expect(pids.length).toBeGreaterThanOrEqual(2)

        await fetch(`http://127.0.0.1:${port}/quit`, { method: 'POST' })
        expect(await running).toBe(0)
    } finally {
        await fetch(`http://127.0.0.1:${port}/quit`, { method: 'POST' }).catch(() => {})
        for (const pid of pids) { try { process.kill(pid) } catch {} }
        cleanup(dir)
    }
}, 25_000)

test('osm server always on and off write the startup value through the given registry', () => {
    const values = new Map<string, string>()
    const registry = {
        get: (name: string) => values.get(name),
        set: (name: string, value: string) => { values.set(name, value) },
        remove: (name: string) => { values.delete(name) },
    }
    const exe = process.execPath
    expect(always(undefined, registry, exe)).toBe(false)
    expect(always('on', registry, exe)).toBe(true)
    expect(values.get('Osmium')).toBe(`"${exe}" --background`)
    expect(always(undefined, registry, exe)).toBe(true)
    expect(always('off', registry, exe)).toBe(false)
    expect(always(undefined, registry, exe)).toBe(false)

    const missing = join(tmpdir(), `no-such-osmium-${crypto.randomUUID()}.exe`)
    expect(() => always('on', registry, missing)).toThrow()
    expect(values.has('Osmium')).toBe(false)
})

test('osm remote connect opens http urls directly', async () => {
    let opened = ''
    await connect('https://example.com/x', { open: url => { opened = url } })
    expect(opened).toBe('https://example.com/x')
})

test('osm remote connect tunnels an ssh host with a stand-in ssh, opens a window and ends ssh with it', async () => {
    const port = await freePort(), dir = tempDir()
    const server = Bun.spawn([process.execPath, join(import.meta.dir, 'server.ts')], {
        env: { ...process.env, OSM_PORT: String(port), USERPROFILE: dir, HOME: dir },
        cwd: dir, stdin: 'ignore', stdout: 'ignore', stderr: 'ignore',
    })
    const pidFile = join(dir, 'ssh.pid')
    const saved = { pid: process.env.FAKE_SSH_PID }
    process.env.FAKE_SSH_PID = pidFile
    let opened = '', healthViaTunnel = '', closeWindow!: () => void
    const windowClosed = new Promise<void>(resolve => { closeWindow = resolve })
    const sockets: WebSocket[] = []
    try {
        expect(await waitFor(async () => (await health(port)).status === 200, 8000)).toBe(true)
        const tunneled = connect('me@remote', {
            port,
            ssh: [process.execPath, join(import.meta.dir, 'fake-ssh.ts')],
            timeout: 10_000,
            open: url => {
                opened = url
                void (async () => {
                    try {
                        const ws = new WebSocket(`${url.replace(/^http/, 'ws')}events`)
                        sockets.push(ws)
                        await new Promise<void>(resolve => { ws.onopen = () => resolve(); ws.onerror = () => resolve() })
                        healthViaTunnel = await fetch(`${url}health`).then(r => r.text())
                        await Bun.sleep(700)
                        ws.close()   // the window closes
                    } finally { closeWindow() }
                })()
                return { exited: windowClosed }
            },
        })
        expect(await waitFor(() => opened !== '', 8000)).toBe(true)
        expect(opened).toMatch(/^http:\/\/127\.0\.0\.1:\d+\/$/)
        expect(await waitFor(() => healthViaTunnel !== '', 5000)).toBe(true)
        expect(healthViaTunnel).toBe('osmium agent')
        await tunneled
        // ssh and its forward are gone, so the tunneled address no longer answers
        expect(await waitFor(async () => {
            try { await fetch(`${opened}health`, { signal: AbortSignal.timeout(300) }); return false } catch { return true }
        }, 3000)).toBe(true)

        // ssh prompts reach the user's terminal by failing early and visibly
        await expect(connect('fail', {
            port, ssh: [process.execPath, join(import.meta.dir, 'fake-ssh.ts')], timeout: 3000,
            open: () => { throw new Error('no window on a failed tunnel') },
        })).rejects.toThrow(/could not reach fail/)
    } finally {
        for (const ws of sockets) { try { ws.close() } catch {} }
        await fetch(`http://127.0.0.1:${port}/quit`, { method: 'POST' }).catch(() => {})
        if (saved.pid === undefined) delete process.env.FAKE_SSH_PID; else process.env.FAKE_SSH_PID = saved.pid
        if (server.exitCode === null) server.kill()
        await server.exited
        await waitFor(async () => (await health(port)).status === 0, 3000)
        cleanup(dir)
    }
}, 30_000)

test('remote restores after the supervisor restarts a crashed server, and quit stops its door and tunnel', async () => {
    let port = 0
    for (;;) {
        port = await freePort()
        try {
            const probe = Bun.serve({ port: port + 3, hostname: '127.0.0.1', fetch: () => new Response('') })
            await probe.stop(true)
            break
        } catch {}
    }
    const dir = tempDir(), bin = join(dir, 'bin'), log = join(dir, 'tailscale.log')
    const pids: number[] = []
    let running: Promise<number> | undefined
    try {
        mkdirSync(join(dir, '.osm'), { recursive: true })
        mkdirSync(bin, { recursive: true })
        writeFileSync(join(dir, '.osm', 'osm.yaml'), "remote:\n  tunnel: 'tailscale'\n  host: ''\nagent:\n  loop: 0\n")
        writeFileSync(join(bin, 'tailscale.cmd'), [
            '@echo off',
            'echo %*>>"%FAKE_TAILSCALE_LOG%"',
            'if "%~1"=="status" (',
            '  echo {"Self":{"DNSName":"fake.ts.net."}}',
            '  exit /b 0',
            ')',
            'exit /b 0',
            '',
        ].join('\r\n'))
        await setPassword(dir, 'correct horse battery')
        await updateStore(dir, store => { store.enabled = true })

        const env = {
            ...process.env, OSM_PORT: String(port), USERPROFILE: dir, HOME: dir,
            [Object.keys(process.env).find(key => key.toUpperCase() === 'PATH') ?? 'PATH']: `${bin};${process.env.PATH ?? process.env.Path ?? ''}`,
            FAKE_TAILSCALE_LOG: log,
        }
        running = supervise(join(import.meta.dir, 'server.ts'), {
            env, onServer: proc => pids.push(proc.pid), stdout: 'ignore', stderr: 'ignore',
        })
        expect(await waitFor(async () => (await health(port)).status === 200, 25_000)).toBe(true)
        const door = () => fetch(`http://127.0.0.1:${port + 3}/`, { signal: AbortSignal.timeout(500), headers: { accept: 'text/html' } }).then(r => r.status, () => 0)
        const remoteState = async () => {
            try {
                const body = await fetch(`http://127.0.0.1:${port}/remote`, { method: 'POST', body: JSON.stringify({ cmd: 'status' }), signal: AbortSignal.timeout(1000) }).then(r => r.json()) as any
                return body?.state
            } catch { return undefined }
        }
        expect(await waitFor(async () => {
            const state = await remoteState()
            return state?.on === true && state?.address === 'https://fake.ts.net'
        }, 15_000)).toBe(true)
        expect(await door()).toBe(200)
        const calls = () => readFileSync(log, 'utf8').split(/\r?\n/).filter(Boolean)
        expect(calls().filter(line => line.startsWith(`serve --bg --https=443 http://127.0.0.1:${port + 3}`))).toHaveLength(1)

        // the supervisor restarts a crashed server; the new process restores remote access by itself
        const before = await health(port)
        if (process.platform === 'win32') await Bun.spawn(['taskkill', '/F', '/PID', String(pids[0])], { stdout: 'ignore', stderr: 'ignore' }).exited
        else process.kill(pids[0]!, 'SIGKILL')
        expect(await waitFor(async () => { const now = await health(port); return now.status === 200 && now.started !== before.started }, 20_000)).toBe(true)
        expect(await waitFor(async () => {
            const state = await remoteState()
            return state?.on === true && state?.address === 'https://fake.ts.net'
        }, 15_000)).toBe(true)
        expect(await door()).toBe(200)
        expect(calls().filter(line => line.startsWith(`serve --bg --https=443 http://127.0.0.1:${port + 3}`))).toHaveLength(2)

        // quitting stops the door and the tunnel (tailscale serve off), and ends the supervisor
        await fetch(`http://127.0.0.1:${port}/quit`, { method: 'POST' })
        expect(await running).toBe(0)
        running = undefined
        expect(await waitFor(async () => await door() === 0, 5000)).toBe(true)
        expect(await waitFor(() => calls().some(line => line === 'serve --bg --https=443 off'), 5000)).toBe(true)
    } finally {
        await fetch(`http://127.0.0.1:${port}/quit`, { method: 'POST', signal: AbortSignal.timeout(1000) }).catch(() => {})
        const finished = running ? await Promise.race([running.then(() => true, () => true), Bun.sleep(8000).then(() => false)]) : true
        if (!finished) {
            for (const pid of pids) { try { process.kill(pid) } catch {} }
            await Promise.race([running!.catch(() => {}), Bun.sleep(1000)])
        }
        cleanup(dir)
    }
}, 50_000)

const daemonFile = join(import.meta.dir, 'daemon.ts')

test('a second supervisor exits and the first keeps its server', async () => {
    const port = await freePort(), dir = tempDir()
    const env = { ...process.env, OSM_PORT: String(port), USERPROFILE: dir, HOME: dir }
    let first: ReturnType<typeof Bun.spawn> | undefined, second: ReturnType<typeof Bun.spawn> | undefined
    try {
        first = Bun.spawn([process.execPath, daemonFile], { env, cwd: dir, stdin: 'ignore', stdout: 'ignore', stderr: 'ignore' })
        expect(await waitFor(async () => (await health(port)).status === 200, 25_000)).toBe(true)
        const began = Date.now()
        second = Bun.spawn([process.execPath, daemonFile], { env, cwd: dir, stdin: 'ignore', stdout: 'ignore', stderr: 'ignore' })
        expect(await Promise.race([second.exited, Bun.sleep(8000).then(() => 'waiting')])).toBe(0)
        expect(Date.now() - began).toBeLessThan(6000)   // a healthy server makes the second one give up at once
        expect((await health(port)).status).toBe(200)
        await fetch(`http://127.0.0.1:${port}/quit`, { method: 'POST' })
        expect(await Promise.race([first.exited, Bun.sleep(8000).then(() => 'waiting')])).toBe(0)
    } finally {
        await fetch(`http://127.0.0.1:${port}/quit`, { method: 'POST', signal: AbortSignal.timeout(1000) }).catch(() => {})
        for (const child of [first, second]) if (child && child.exitCode === null) child.kill()
        cleanup(dir)
    }
}, 45_000)

test('a supervisor waits for a taken control pipe to clear, then starts its server', async () => {
    const port = await freePort(), dir = tempDir()
    const held = await listenControl(port, dir, () => {})
    expect(held).toBeTruthy()
    const env = { ...process.env, OSM_PORT: String(port), USERPROFILE: dir, HOME: dir }
    const daemon = Bun.spawn([process.execPath, daemonFile], { env, cwd: dir, stdin: 'ignore', stdout: 'ignore', stderr: 'ignore' })
    try {
        await Bun.sleep(1000)
        expect(daemon.exitCode).toBeNull()   // no healthy server yet, so it keeps waiting for the pipe
        expect((await health(port)).status).toBe(0)
        await held!.close()
        expect(await waitFor(async () => (await health(port)).status === 200, 25_000)).toBe(true)
        expect(daemon.exitCode).toBeNull()
        await fetch(`http://127.0.0.1:${port}/quit`, { method: 'POST' })
        expect(await Promise.race([daemon.exited, Bun.sleep(8000).then(() => 'waiting')])).toBe(0)
    } finally {
        await fetch(`http://127.0.0.1:${port}/quit`, { method: 'POST', signal: AbortSignal.timeout(1000) }).catch(() => {})
        if (daemon.exitCode === null) daemon.kill()
        await held?.close()
        cleanup(dir)
    }
}, 45_000)

test('a killed supervisor releases its control pipe for the next one', async () => {
    const port = await freePort(), dir = tempDir()
    const keeper = join(dir, 'keeper.ts')
    writeFileSync(keeper, `import { listenControl } from ${JSON.stringify(Bun.pathToFileURL(daemonFile).href)}
const held = await listenControl(${port}, ${JSON.stringify(dir)}, () => process.exit(0))
if (!held) process.exit(2)
console.log('ready')
await new Promise(() => {})
`)
    const child = Bun.spawn([process.execPath, keeper], { env: { ...process.env, USERPROFILE: dir, HOME: dir }, cwd: dir, stdin: 'ignore', stdout: 'pipe', stderr: 'pipe' })
    let held: Awaited<ReturnType<typeof listenControl>>
    try {
        const reader = child.stdout.getReader(), decoder = new TextDecoder()
        const ready = await Promise.race([(async () => {
            let text = ''
            for (;;) { const { value, done } = await reader.read(); if (done) return text; text += decoder.decode(value, { stream: true }); if (text.includes('ready')) return text }
        })(), Bun.sleep(8000).then(() => '')])
        expect(ready).toContain('ready')
        if (process.platform === 'win32') await Bun.spawn(['taskkill', '/F', '/PID', String(child.pid)], { stdout: 'ignore', stderr: 'ignore' }).exited
        else child.kill('SIGKILL')
        await child.exited
        held = await listenControl(port, dir, () => {})
        expect(held).toBeTruthy()
    } finally {
        if (child.exitCode === null) child.kill()
        await held?.close()
        cleanup(dir)
    }
}, 20_000)

test('osm server stop ends a supervisor waiting between two crash retries', async () => {
    const port = await freePort(), dir = tempDir()
    const marker = join(dir, 'crashed'), script = join(dir, 'crash.ts')
    writeFileSync(script, `import { writeFileSync } from 'node:fs'
writeFileSync(${JSON.stringify(marker)}, String(Date.now()))
process.exit(1)
`)
    const saved = { USERPROFILE: process.env.USERPROFILE, HOME: process.env.HOME, OSM_PORT: process.env.OSM_PORT }
    const control: Control = { stopping: false }
    const stopControl = () => { control.stopping = true; control.wake?.(); try { control.proc?.kill() } catch {} }
    const held = await listenControl(port, dir, stopControl)
    expect(held).toBeTruthy()
    process.env.USERPROFILE = dir; process.env.HOME = dir; process.env.OSM_PORT = String(port)
    let starts = 0
    const running = supervise(script, { env: { ...process.env, USERPROFILE: dir, HOME: dir }, control, onServer: () => { starts++ }, stdout: 'ignore', stderr: 'ignore' })
    try {
        expect(await waitFor(() => existsSync(marker), 5000)).toBe(true)
        await Bun.sleep(150)   // between the first crash and its one second retry
        expect(starts).toBe(1)
        await stop()
        expect(await Promise.race([running, Bun.sleep(2000).then(() => 'waiting')])).toBe(0)
        expect(starts).toBe(1)
    } finally {
        if (saved.USERPROFILE === undefined) delete process.env.USERPROFILE; else process.env.USERPROFILE = saved.USERPROFILE
        if (saved.HOME === undefined) delete process.env.HOME; else process.env.HOME = saved.HOME
        if (saved.OSM_PORT === undefined) delete process.env.OSM_PORT; else process.env.OSM_PORT = saved.OSM_PORT
        await held?.close()
        cleanup(dir)
    }
}, 20_000)

test('a stale daemon.lock from the old version is ignored and its pid is never killed', async () => {
    const port = await freePort(), dir = tempDir()
    mkdirSync(join(dir, '.osm'), { recursive: true })
    const dummy = Bun.spawn([process.execPath, '-e', 'await Bun.sleep(60_000)'], { stdin: 'ignore', stdout: 'ignore', stderr: 'ignore' })
    writeFileSync(join(dir, '.osm', `daemon-${port}.lock`), String(dummy.pid))
    const env = { ...process.env, OSM_PORT: String(port), USERPROFILE: dir, HOME: dir }
    let daemon: ReturnType<typeof Bun.spawn> | undefined, held: Awaited<ReturnType<typeof listenControl>>
    const saved = { USERPROFILE: process.env.USERPROFILE, HOME: process.env.HOME, OSM_PORT: process.env.OSM_PORT }
    try {
        daemon = Bun.spawn([process.execPath, daemonFile], { env, cwd: dir, stdin: 'ignore', stdout: 'ignore', stderr: 'ignore' })
        expect(await waitFor(async () => (await health(port)).status === 200, 25_000)).toBe(true)
        await fetch(`http://127.0.0.1:${port}/quit`, { method: 'POST' })
        expect(await Promise.race([daemon.exited, Bun.sleep(8000).then(() => 'waiting')])).toBe(0)
        daemon = undefined
        expect(dummy.exitCode).toBeNull()

        // the no-server fallback of stop() sends stop to the supervisor, never a signal to the old pid
        const control: Control = { stopping: false }
        const stopControl = () => { control.stopping = true; control.wake?.(); try { control.proc?.kill() } catch {} }
        held = await listenControl(port, dir, stopControl)
        expect(held).toBeTruthy()
        process.env.USERPROFILE = dir; process.env.HOME = dir; process.env.OSM_PORT = String(port)
        const crash = join(dir, 'crash.ts')
        writeFileSync(crash, 'process.exit(1)\n')
        const running = supervise(crash, { env: { ...process.env, USERPROFILE: dir, HOME: dir }, control, stdout: 'ignore', stderr: 'ignore' })
        await Bun.sleep(150)
        await stop()
        expect(await Promise.race([running, Bun.sleep(2000).then(() => 'waiting')])).toBe(0)
        expect(dummy.exitCode).toBeNull()
    } finally {
        if (saved.USERPROFILE === undefined) delete process.env.USERPROFILE; else process.env.USERPROFILE = saved.USERPROFILE
        if (saved.HOME === undefined) delete process.env.HOME; else process.env.HOME = saved.HOME
        if (saved.OSM_PORT === undefined) delete process.env.OSM_PORT; else process.env.OSM_PORT = saved.OSM_PORT
        if (daemon && daemon.exitCode === null) daemon.kill()
        try { process.kill(dummy.pid) } catch {}
        await held?.close()
        cleanup(dir)
    }
}, 45_000)

test('osm remote connect waits for its Osmium process, not for window counts', async () => {
    const port = await freePort(), dir = tempDir()
    const server = Bun.spawn([process.execPath, join(import.meta.dir, 'server.ts')], {
        env: { ...process.env, OSM_PORT: String(port), USERPROFILE: dir, HOME: dir },
        cwd: dir, stdin: 'ignore', stdout: 'ignore', stderr: 'ignore',
    })
    let opened = '', closeWindow!: () => void
    const windowClosed = new Promise<void>(resolve => { closeWindow = resolve })
    try {
        expect(await waitFor(async () => (await health(port)).status === 200, 25_000)).toBe(true)
        let settled = false
        const tunneled = connect('me@remote', {
            port, ssh: [process.execPath, join(import.meta.dir, 'fake-ssh.ts')], timeout: 8000,
            open: url => { opened = url; return { exited: windowClosed } },
        })
        tunneled.then(() => { settled = true }, () => { settled = true })
        expect(await waitFor(() => opened !== '', 8000)).toBe(true)
        // another window (a phone) connects and leaves while our Osmium window is still open
        const other = new WebSocket(`${opened.replace(/^http/, 'ws')}events`)
        await new Promise<void>(resolve => { other.onopen = () => resolve(); other.onerror = () => resolve() })
        other.close()
        await Bun.sleep(600)
        expect(settled).toBe(false)
        expect(await fetch(`${opened}health`).then(r => r.text())).toBe('osmium agent')
        closeWindow()
        await tunneled
        expect(await waitFor(async () => {
            try { await fetch(`${opened}health`, { signal: AbortSignal.timeout(300) }); return false } catch { return true }
        }, 3000)).toBe(true)
    } finally {
        closeWindow?.()
        await fetch(`http://127.0.0.1:${port}/quit`, { method: 'POST' }).catch(() => {})
        if (server.exitCode === null) server.kill()
        cleanup(dir)
    }
}, 30_000)

test('osm remote connect ends and says the connection was lost when ssh exits, and the browser fallback says ctrl+c', async () => {
    const port = await freePort(), dir = tempDir()
    const server = Bun.spawn([process.execPath, join(import.meta.dir, 'server.ts')], {
        env: { ...process.env, OSM_PORT: String(port), USERPROFILE: dir, HOME: dir },
        cwd: dir, stdin: 'ignore', stdout: 'ignore', stderr: 'ignore',
    })
    try {
        expect(await waitFor(async () => (await health(port)).status === 200, 25_000)).toBe(true)
        // an Osmium window that never closes: ssh leaving is reported as a lost connection
        await expect(connect('me@remote', {
            port, ssh: [process.execPath, join(import.meta.dir, 'fake-ssh.ts'), '--exit-after=1500'], timeout: 8000,
            open: () => ({ exited: new Promise<void>(() => {}) }),
        })).rejects.toThrow(/connection to me@remote was lost/)

        // the browser fallback has no process to wait for: keep the tunnel, say ctrl+c, end on ssh exit
        const lines: string[] = []
        await expect(connect('me@remote', {
            port, ssh: [process.execPath, join(import.meta.dir, 'fake-ssh.ts'), '--exit-after=1500'], timeout: 8000,
            open: () => undefined, log: line => lines.push(line),
        })).rejects.toThrow(/connection to me@remote was lost/)
        expect(lines.join('\n')).toMatch(/ctrl\+c/i)
    } finally {
        await fetch(`http://127.0.0.1:${port}/quit`, { method: 'POST' }).catch(() => {})
        if (server.exitCode === null) server.kill()
        cleanup(dir)
    }
}, 35_000)

test('osm server always on builds a newer Osmium.exe first and waits for it', () => {
    const dir = tempDir(), win = join(dir, 'win')
    mkdirSync(join(win, 'build'), { recursive: true })
    const exe = join(win, 'build', 'Osmium.exe'), source = join(win, 'Osmium.cs'), script = join(win, 'build.ps1')
    const past = new Date(Date.now() - 60_000)
    writeFileSync(exe, 'old'); writeFileSync(source, 'new'); writeFileSync(script, '')
    utimesSync(exe, past, past); utimesSync(script, past, past)
    const calls: string[] = [], values = new Map<string, string>()
    const registry = {
        get: (name: string) => values.get(name),
        set: (name: string, value: string) => { calls.push('set'); values.set(name, value) },
        remove: (name: string) => { values.delete(name) },
    }
    try {
        expect(always('on', registry, exe, file => {
            calls.push('build'); expect(file).toBe(script)
            writeFileSync(exe, 'built')
        })).toBe(true)
        expect(calls).toEqual(['build', 'set'])
        expect(values.get('Osmium')).toBe(`"${exe}" --background`)

        // exe is newer than the source now: registering does not build again
        utimesSync(source, past, past); utimesSync(script, past, past)
        calls.length = 0
        always('on', registry, exe, () => { calls.push('build') })
        expect(calls).toEqual(['set'])

        // a failed build registers nothing
        calls.length = 0; values.clear()
        utimesSync(source, new Date(), new Date())
        expect(() => always('on', registry, exe, () => { throw new Error('build failed') })).toThrow(/build failed/)
        expect(calls).toEqual([])
    } finally { cleanup(dir) }
})