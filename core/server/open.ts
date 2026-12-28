// `osm`: make sure the server is up, then hand the tab to an open window or start one.
import { execFileSync } from 'node:child_process'
import { closeSync, existsSync, mkdirSync, openSync, readdirSync, rmSync, statSync, writeFileSync } from 'node:fs'
import { connect as connectSocket } from 'node:net'
import { homedir } from 'node:os'
import { dirname, join, resolve } from 'node:path'
import { load } from '../config'
import { controlAddress } from './daemon'
import { openLinux, systemd } from './linux'

const port = () => Number(process.env.OSM_PORT) || 7222
const base = () => `http://127.0.0.1:${port()}`
const root = resolve(import.meta.dir, '../..')

const health = async () => {
    try {
        const response = await fetch(`${base()}/health`, { signal: AbortSignal.timeout(500) })
        const text = await response.text()
        if (text === 'quitting') return { state: 'quitting' as const, started: 0, busy: 0, terminals: 0 }
        if (text !== 'osmium agent') return { state: 'down' as const, started: 0, busy: 0, terminals: 0 }
        return {
            state: 'up' as const,
            started: Number(response.headers.get('x-osmium-started')) || 0,
            busy: Number(response.headers.get('x-osmium-busy')) || 0,
            terminals: Number(response.headers.get('x-osmium-terminals')) || 0,
        }
    } catch { return { state: 'down' as const, started: 0, busy: 0, terminals: 0 } }
}
const up = async () => (await health()).state === 'up'

const mtime = (path: string) => { try { return statSync(path).mtimeMs } catch { return 0 } }
const latest = (dir: string): number => {
    let at = 0
    for (const entry of readdirSync(dir, { withFileTypes: true })) {
        if (entry.isDirectory()) { if (entry.name !== 'tests') at = Math.max(at, latest(join(dir, entry.name))) }
        else at = Math.max(at, mtime(join(dir, entry.name)))
    }
    return at
}
const stale = (started: number) => Math.max(latest(join(root, 'core')), mtime(join(root, 'package.json')), mtime(join(root, 'bun.lock'))) > started

const waitDown = async () => {
    for (let i = 0; i < 200; i++) {
        try {
            const response = await fetch(`${base()}/health`, { signal: AbortSignal.timeout(300) })
            if (await response.text() !== 'quitting') return
        } catch { return }
        await Bun.sleep(100)
    }
}

// opened from the dock or at login, osmium would miss what the shell's own files set, such as api keys. what is already set wins
export const shellEnv = (shell = process.env.SHELL): Record<string, string> => {
    if (!shell || process.platform === 'win32') return {}
    try {
        const mark = '__osmium_env__'
        const out = execFileSync(shell, ['-ilc', `printf ${mark}; env -0`], { cwd: homedir(), timeout: 5000, killSignal: 'SIGKILL', maxBuffer: 16 << 20, encoding: 'utf8', stdio: ['ignore', 'pipe', 'ignore'] })
        return Object.fromEntries(out.slice(out.lastIndexOf(mark) + mark.length).split('\0').filter(line => line.indexOf('=') > 0).map(line => [line.slice(0, line.indexOf('=')), line.slice(line.indexOf('=') + 1)]))
    } catch { return {} }
}

const spawnServer = () => {
    const log = openSync(join(root, 'log.txt'), 'a')
    Bun.spawn([process.execPath, join(import.meta.dir, 'daemon.ts')], { cwd: homedir(), env: { ...shellEnv(), ...process.env }, detached: true, windowsHide: true, stdin: 'ignore', stdout: log, stderr: log }).unref()
    closeSync(log)
}

async function waitUp() {
    for (let i = 0; i < 100; i++) { if (await up()) return; await Bun.sleep(100) }
    throw new Error(`osmium did not start; see ${join(root, 'log.txt')}`)
}

export async function ensureServer() {
    const status = await health()
    if (status.state === 'quitting') { await waitDown(); spawnServer(); return waitUp() }
    if (status.state === 'up') {
        if (!stale(status.started)) return
        // never cut off an agent in the middle of something, or a live terminal
        if (status.busy > 0 || status.terminals > 0) return
        const windows = await fetch(`${base()}/windows`, { signal: AbortSignal.timeout(1000) }).then(r => r.json()).catch(() => 1) as number   // unsure means leave it alone
        if (windows !== 0) return
        await fetch(`${base()}/quit?stop`, { method: 'POST', signal: AbortSignal.timeout(1000) }).catch(() => {})
        await waitDown()
    }
    spawnServer()
    await waitUp()
}

export type ConnectWindow = { exited: Promise<unknown> }

function openWindow(address?: string, keep = false): ConnectWindow | undefined {
    const { open, width, height } = load().window
    if (process.platform === 'linux') return openLinux(address ?? `http://localhost:${port()}/`, address, keep)
    if (process.platform === 'darwin') {
        const app = join(homedir(), 'Applications/Osmium.app')
        if (open !== 'browser' && !existsSync(app)) execFileSync('sh', [join(root, 'platform/mac/mkapp')], { stdio: 'inherit' })
        const page = address ?? `http://localhost:${port()}/`
        // -n: a window on another computer is an app of its own, and -W waits for that one to end
        const args = open === 'browser' ? [page] : [...(address ? ['-n'] : []), ...(keep ? ['-W'] : []), '-a', app, ...(address ? ['--args', '--url', address, String(width), String(height)] : [])]
        const proc = Bun.spawn(['open', ...args], { stdin: 'ignore', stdout: 'ignore', stderr: 'inherit' })
        return keep && open !== 'browser' ? { exited: proc.exited } : undefined
    }
    if (open === 'browser') {
        Bun.spawn(['rundll32.exe', 'url.dll,FileProtocolHandler', address ?? `http://localhost:${port()}/`], { detached: true, stdin: 'ignore', stdout: 'ignore', stderr: 'ignore' }).unref()
        return undefined
    }
    const app = join(root, 'platform/win/build/Osmium.exe')   // built by platform/win/build.ps1
    if (existsSync(app)) {
        const proc = Bun.spawn(address ? [app, '--url', address, String(width), String(height)] : [app], { detached: !keep, stdin: 'ignore', stdout: 'ignore', stderr: 'ignore' })
        if (keep) return { exited: proc.exited }
        proc.unref()
        return undefined
    }
    const edge = [process.env['ProgramFiles(x86)'], process.env.ProgramFiles, process.env.LOCALAPPDATA]
        .filter(Boolean).map(dir => join(dir!, 'Microsoft/Edge/Application/msedge.exe')).find(existsSync)
    if (!edge) { console.log(`open ${address ?? `${base()}/`} in a browser`); return undefined }
    Bun.spawn([edge, `--app=${address ?? `${base()}/`}`, `--user-data-dir=${join(homedir(), '.osm', 'edge')}`, `--window-size=${width},${height}`, '--no-first-run', '--no-default-browser-check'],
        { detached: true, stdin: 'ignore', stdout: 'ignore', stderr: 'ignore' }).unref()
    return undefined
}

export async function open(type: string, args: string[]) {
    const [arg] = args
    const paths = type === 'edit' ? (args.length ? args : ['untitled.txt']).map(path => resolve(path))
        : type !== 'web' ? [process.cwd()]
        : arg === undefined ? ['']
        : [await Bun.file(arg).exists() ? Bun.pathToFileURL(resolve(arg)).href : arg]
    await ensureServer()
    const { windows } = await fetch(`${base()}/open`, { method: 'POST', body: JSON.stringify({ type, paths }) }).then(r => r.json()) as { windows: number }
    if (!windows) openWindow()
}

const waitFor = async (check: () => Promise<boolean>, ms: number) => {
    const end = Date.now() + ms
    while (Date.now() < end) {
        if (await check()) return true
        await Bun.sleep(100)
    }
    return false
}

async function freePort() {
    const probe = Bun.serve({ port: 0, hostname: '127.0.0.1', fetch: () => new Response('') })
    const found = probe.port!
    await probe.stop(true)
    return found
}

export type ConnectOptions = {
    port?: number
    open?: (url: string) => ConnectWindow | undefined | Promise<ConnectWindow | undefined>
    ssh?: string[]
    timeout?: number
    log?: (line: string) => void
}

// an http(s) address opens a window on it; an ssh host is tunneled locally for as long as that Osmium window runs
export async function connect(target: string, { port = 7222, open, ssh = ['ssh'], timeout = 120_000, log = (line: string) => console.log(line) }: ConnectOptions = {}) {
    if (/^https?:\/\//i.test(target)) return (open ?? ((url: string) => openWindow(url)))(target)
    const free = await freePort(), local = `http://127.0.0.1:${free}`
    const proc = Bun.spawn([...ssh, '-N', '-L', `${free}:127.0.0.1:${port}`, '-o', 'ExitOnForwardFailure=yes', target],
        { stdin: 'inherit', stdout: 'inherit', stderr: 'inherit' })
    const gone = () => proc.exitCode !== null
    try {
        const up = await waitFor(async () => {
            if (gone()) return true
            try { return await fetch(`${local}/health`, { signal: AbortSignal.timeout(500) }).then(r => r.text()) === 'osmium agent' } catch { return false }
        }, timeout)
        if (gone() || !up) throw new Error(`could not reach ${target}; is an osmium server on port ${port} there?`)
        const window = await (open ?? ((url: string) => openWindow(url, true)))(`${local}/`)
        if (window) {
            // the address is a fresh port, so this Osmium.exe process is the one window for it
            const ended = await Promise.race([window.exited.then(() => 'window'), proc.exited.then(() => 'ssh')])
            if (ended === 'ssh') throw new Error(`connection to ${target} was lost`)
        } else {
            // the browser fallback has no process to wait for; keep the tunnel until ctrl+c or the ssh ends
            log(`tunnel to ${target} is open; press ctrl+c to close it`)
            await proc.exited
            throw new Error(`connection to ${target} was lost`)
        }
    } finally {
        if (proc.exitCode === null) proc.kill()
        await proc.exited
    }
}

// start at login: HKCU\...\Run holds one string naming the app, launchd and systemd a file saying what to run
export type Registry = { get(name: string): string | undefined; set(name: string, value: string): void; remove(name: string): void }
const RUN_KEY = 'HKCU\\Software\\Microsoft\\Windows\\CurrentVersion\\Run'
const windowsRegistry: Registry = {
    get(name) {
        try {
            const out = execFileSync('reg', ['query', RUN_KEY, '/v', name], { encoding: 'utf8', windowsHide: true, stdio: ['ignore', 'pipe', 'ignore'] })
            return new RegExp(`${name}\\s+REG_SZ\\s+(.+)`).exec(out)?.[1]?.trim()
        } catch { return undefined }
    },
    set(name, value) { execFileSync('reg', ['add', RUN_KEY, '/v', name, '/t', 'REG_SZ', '/d', value, '/f'], { windowsHide: true, stdio: ['ignore', 'pipe', 'ignore'] }) },
    remove(name) { try { execFileSync('reg', ['delete', RUN_KEY, '/v', name, '/f'], { windowsHide: true, stdio: ['ignore', 'pipe', 'ignore'] }) } catch {} },
}

const launchd: Registry = {
    get: () => existsSync(agent()) ? agent() : undefined,
    set() {
        const text = (value: string) => `<string>${value.replaceAll('&', '&amp;').replaceAll('<', '&lt;')}</string>`
        mkdirSync(dirname(agent()), { recursive: true })
        writeFileSync(agent(), `<?xml version="1.0" encoding="UTF-8"?>
<!DOCTYPE plist PUBLIC "-//Apple//DTD PLIST 1.0//EN" "http://www.apple.com/DTDs/PropertyList-1.0.dtd">
<plist version="1.0"><dict>
  <key>Label</key><string>com.brad.osmium.server</string>
  <key>ProgramArguments</key><array>${[process.execPath, join(root, 'core/cmd/osm.ts'), 'start'].map(text).join('')}</array>
  <key>EnvironmentVariables</key><dict><key>PATH</key>${text(process.env.PATH ?? '')}</dict>
  <key>RunAtLoad</key><true/>
  <key>AbandonProcessGroup</key><true/>
</dict></plist>
`)
    },
    remove: () => rmSync(agent(), { force: true }),
}
const agent = () => join(homedir(), 'Library/LaunchAgents/com.brad.osmium.server.plist')

// the build waits here: an old exe would not know --background and would open a window at login
const runBuild = (script: string) => {
    execFileSync('powershell.exe', ['-NoProfile', '-ExecutionPolicy', 'Bypass', '-File', script], {
        cwd: dirname(dirname(script)), windowsHide: true, stdio: 'ignore',
    })
}

export function always(mode?: string, registry: Registry = process.platform === 'win32' ? windowsRegistry : process.platform === 'linux' ? systemd : launchd, exe = join(root, 'platform/win/build/Osmium.exe'), build: (script: string) => void = runBuild): boolean {
    if (mode === 'on' && (registry === launchd || registry === systemd)) { registry.set('Osmium', ''); return true }
    if (mode === 'on') {
        const win = dirname(exe)
        const source = join(win, '..', 'Osmium.cs'), script = join(win, '..', 'build.ps1')
        if (Math.max(mtime(source), mtime(script)) > mtime(exe)) build(script)
        if (!existsSync(exe)) throw new Error(`no ${exe}; build it with platform/win/build.ps1 first`)
        registry.set('Osmium', `"${exe}" --background`)
        return true
    }
    if (mode === 'off') { registry.remove('Osmium'); return false }
    if (mode) throw new Error('use: osm server always [on|off]')
    return registry.get('Osmium') !== undefined
}

// rebuild a changed native window in the background; it replaces itself from the next open
function rebuild() {
    if (process.env.OSM_PORT) return   // a second server is not the installed app's
    const mac = join(root, 'platform/mac'), win = join(root, 'platform/win'), linux = join(root, 'platform/linux')
    const [sources, built, build] = process.platform === 'darwin'
        ? [['main.swift', 'window.swift', 'mkapp'].map(file => join(mac, file)), join(homedir(), 'Applications/Osmium.app/Contents/MacOS/Osmium'), ['sh', join(mac, 'mkapp')]]
        : process.platform === 'linux' ? [['osmium.c', 'build.sh'].map(file => join(linux, file)), join(linux, 'build/osmium'), ['sh', join(linux, 'build.sh')]]
        : [['Osmium.cs', 'build.ps1'].map(file => join(win, file)), join(win, 'build/Osmium.exe'), ['powershell.exe', '-NoProfile', '-ExecutionPolicy', 'Bypass', '-File', join(win, 'build.ps1')]]
    if (Math.max(...sources.map(mtime)) <= mtime(built)) return
    try {
        Bun.spawn(build,
            { cwd: root, detached: true, windowsHide: true, stdin: 'ignore', stdout: 'ignore', stderr: 'ignore' }).unref()
    } catch {}
}

// for the native window, which reads this line
export async function start() {
    await ensureServer()
    rebuild()
    const { width, height } = load().window
    console.log(`http://localhost:${port()}/ ${width} ${height}`)
}

export function stopSupervisor(at = Number(process.env.OSM_PORT) || 7222, home = homedir()): Promise<boolean> {
    return new Promise(resolveStop => {
        const socket = connectSocket(controlAddress(at, home))
        let done = false
        const finish = (ok: boolean) => { if (done) return; done = true; clearTimeout(timer); if (!ok) socket.destroy(); resolveStop(ok) }
        const timer = setTimeout(() => finish(false), 1500)
        socket.on('error', () => finish(false))
        socket.on('close', () => { if (!done) finish(false) })
        socket.once('connect', () => { socket.end('stop\n'); finish(true) })
    })
}

export async function stop() {
    if (await up()) return void await fetch(`${base()}/quit?stop`, { method: 'POST' })
    // no server to tell (it is between crashes or relaunching): tell its supervisor through the control pipe to end
    await stopSupervisor(port(), homedir())
}
