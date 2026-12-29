// `osm`: make sure the server is up, then hand the tab to an open window or start one.
import { execFileSync } from 'node:child_process'
import { closeSync, existsSync, mkdirSync, openSync, rmSync, statSync, writeFileSync } from 'node:fs'
import { connect as connectSocket } from 'node:net'
import { homedir } from 'node:os'
import { dirname, join, resolve } from 'node:path'
import { address as site } from '../address'
import { load } from '../config'
import { app, appChanged, buildApp, changed, log, mtime, osm, root } from '../paths'
import { controlAddress } from './daemon'
import { openLinux, systemd } from './linux'

const port = () => Number(process.env.OSM_PORT) || 7222
const base = () => `http://127.0.0.1:${port()}`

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

const waitDown = async () => {
    for (let i = 0; i < 200; i++) {
        try {
            const response = await fetch(`${base()}/health`, { signal: AbortSignal.timeout(300) })
            if (await response.text() !== 'quitting') return
        } catch { return }
        await Bun.sleep(100)
    }
}

const spawnServer = () => {
    mkdirSync(dirname(log), { recursive: true })
    const out = openSync(log, 'a')
    Bun.spawn(osm('daemon'), { cwd: homedir(), env: { ...process.env }, detached: true, windowsHide: true, stdin: 'ignore', stdout: out, stderr: out }).unref()
    closeSync(out)
}

async function waitUp() {
    for (let i = 0; i < 100; i++) { if (await up()) return; await Bun.sleep(100) }
    throw new Error(`osmium did not start; see ${log}`)
}

export async function ensureServer() {
    const status = await health()
    if (status.state === 'quitting') { await waitDown(); spawnServer(); return waitUp() }
    if (status.state === 'up') {
        if (changed() <= status.started) return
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

// with an address, a window on another computer's osmium
export function openWindow(address?: string) {
    const { open, width, height } = load().window
    if (process.platform === 'linux') return openLinux(address ?? `http://localhost:${port()}/`, address)
    if (process.platform === 'darwin') {
        if (open !== 'browser' && buildApp && !existsSync(app)) execFileSync(buildApp[0]!, buildApp.slice(1), { stdio: 'inherit' })
        const page = address ?? `http://localhost:${port()}/`
        // -n: a window on another computer is an app of its own
        const args = open === 'browser' ? [page] : [...(address ? ['-n'] : []), '-a', app, ...(address ? ['--args', '--url', address, String(width), String(height)] : [])]
        Bun.spawn(['open', ...args], { stdin: 'ignore', stdout: 'ignore', stderr: 'inherit' })
        return
    }
    if (open === 'browser') {
        Bun.spawn(['rundll32.exe', 'url.dll,FileProtocolHandler', address ?? `http://localhost:${port()}/`], { detached: true, stdin: 'ignore', stdout: 'ignore', stderr: 'ignore' }).unref()
        return
    }
    if (existsSync(app)) {
        Bun.spawn(address ? [app, '--url', address, String(width), String(height)] : [app], { detached: true, stdin: 'ignore', stdout: 'ignore', stderr: 'ignore' }).unref()
        return
    }
    const edge = [process.env['ProgramFiles(x86)'], process.env.ProgramFiles, process.env.LOCALAPPDATA]
        .filter(Boolean).map(dir => join(dir!, 'Microsoft/Edge/Application/msedge.exe')).find(existsSync)
    if (!edge) { console.log(`open ${address ?? `${base()}/`} in a browser`); return }
    Bun.spawn([edge, `--app=${address ?? `${base()}/`}`, `--user-data-dir=${join(homedir(), '.osm', 'edge')}`, `--window-size=${width},${height}`, '--no-first-run', '--no-default-browser-check'],
        { detached: true, stdin: 'ignore', stdout: 'ignore', stderr: 'ignore' }).unref()
}

// in the default browser, which needs no server and no window of ours
export function browse(url: string) {
    const command = process.platform === 'darwin' ? ['open'] : process.platform === 'win32' ? ['rundll32.exe', 'url.dll,FileProtocolHandler'] : ['xdg-open']
    Bun.spawn([...command, url], { detached: true, stdin: 'ignore', stdout: 'ignore', stderr: 'ignore' }).unref()
}

export async function open(type: string, args: string[]) {
    const [arg] = args
    let paths = type === 'edit' ? (args.length ? args : ['untitled.txt']).map(path => resolve(path))
        : type !== 'web' ? [process.cwd()]
        : ['']
    if (type === 'web' && arg !== undefined) {
        if (/^https?:\/\//i.test(arg)) return browse(arg)
        const path = /^file:\/\//i.test(arg) ? Bun.fileURLToPath(arg) : resolve(arg), found = statSync(path, { throwIfNoEntry: false })
        if (found?.isDirectory()) throw new Error(`that is a folder: ${arg}`)
        if (!found) {
            const url = site(arg)
            if (!url) throw new Error(`no such file: ${arg}`)
            return browse(url)
        }
        paths = [Bun.pathToFileURL(path).href]
    }
    await ensureServer()
    const { windows } = await fetch(`${base()}/open`, { method: 'POST', body: JSON.stringify({ type, paths }) }).then(r => r.json()) as { windows: number }
    if (!windows) openWindow()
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
  <key>ProgramArguments</key><array>${osm('start').map(text).join('')}</array>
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

export function always(mode?: string, registry: Registry = process.platform === 'win32' ? windowsRegistry : process.platform === 'linux' ? systemd : launchd, exe = app, build: (script: string) => void = runBuild): boolean {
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
    if (!buildApp || !appChanged()) return
    try {
        Bun.spawn(buildApp,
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

export async function restart() {
    const { state, started } = await health()
    if (state !== 'up') return start()
    const response = await fetch(`${base()}/restart`, { method: 'POST' })
    if (!response.ok) throw new Error('the osmium that runs is too old to restart like this. use osm quit')
    for (let i = 0; i < 300; i++) { await Bun.sleep(100); const now = await health(); if (now.state === 'up' && now.started !== started) return }
    throw new Error(`osmium did not come back; see ${log}`)
}

// for the native window, when it closes. unlike stop, a server that remote needs starts again
export const close = () => fetch(`${base()}/quit`, { method: 'POST', signal: AbortSignal.timeout(3000) }).catch(() => {})

export async function stop() {
    if (await up()) return void await fetch(`${base()}/quit?stop`, { method: 'POST' })
    // no server to tell (it is between crashes or relaunching): tell its supervisor through the control pipe to end
    await stopSupervisor(port(), homedir())
}
