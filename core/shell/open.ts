// `osm` on windows: make sure the server is up, then hand the tab to an open window or start one.
import { closeSync, existsSync, openSync, readdirSync, statSync } from 'node:fs'
import { homedir } from 'node:os'
import { join, resolve } from 'node:path'
import { load } from '../config'

const port = () => Number(process.env.OSM_PORT) || 7222
const base = () => `http://127.0.0.1:${port()}`
const root = resolve(import.meta.dir, '../..')

const health = async () => {
    try {
        const response = await fetch(`${base()}/health`, { signal: AbortSignal.timeout(500) })
        const text = await response.text()
        if (text === 'quitting') return { state: 'quitting' as const, started: 0 }
        if (text !== 'osmium agent') return { state: 'down' as const, started: 0 }
        return { state: 'up' as const, started: Number(response.headers.get('x-osmium-started')) || 0 }
    } catch { return { state: 'down' as const, started: 0 } }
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

const spawnServer = () => {
    const log = openSync(join(root, 'log.txt'), 'a')
    Bun.spawn([process.execPath, join(import.meta.dir, 'server.ts')], { cwd: homedir(), env: { ...process.env }, detached: true, windowsHide: true, stdin: 'ignore', stdout: log, stderr: log }).unref()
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
        const windows = await fetch(`${base()}/windows`, { signal: AbortSignal.timeout(1000) }).then(r => r.json()).catch(() => 1) as number   // unsure means leave it alone
        if (windows !== 0) return
        await fetch(`${base()}/quit`, { method: 'POST', signal: AbortSignal.timeout(1000) }).catch(() => {})
        await waitDown()
    }
    spawnServer()
    await waitUp()
}

function openWindow() {
    const { open, width, height } = load().window
    if (open === 'browser') return void Bun.spawn(['rundll32.exe', 'url.dll,FileProtocolHandler', `http://localhost:${port()}/`], { detached: true, stdin: 'ignore', stdout: 'ignore', stderr: 'ignore' }).unref()
    const app = join(root, 'platform/win/build/Osmium.exe')   // built by platform/win/build.ps1
    if (existsSync(app)) return void Bun.spawn([app], { detached: true, stdin: 'ignore', stdout: 'ignore', stderr: 'ignore' }).unref()
    const edge = [process.env['ProgramFiles(x86)'], process.env.ProgramFiles, process.env.LOCALAPPDATA]
        .filter(Boolean).map(dir => join(dir!, 'Microsoft/Edge/Application/msedge.exe')).find(existsSync)
    if (!edge) return console.log(`open ${base()} in a browser`)
    Bun.spawn([edge, `--app=${base()}/`, `--user-data-dir=${join(homedir(), '.osm', 'edge')}`, `--window-size=${width},${height}`, '--no-first-run', '--no-default-browser-check'],
        { detached: true, stdin: 'ignore', stdout: 'ignore', stderr: 'ignore' }).unref()
}

export async function open(type: string, arg?: string) {
    const path = type === 'edit' ? resolve(arg ?? 'untitled.txt')
        : type !== 'web' ? process.cwd()
        : arg === undefined ? ''
        : await Bun.file(arg).exists() ? Bun.pathToFileURL(resolve(arg)).href : arg
    await ensureServer()
    const { windows } = await fetch(`${base()}/open`, { method: 'POST', body: JSON.stringify({ type, path }) }).then(r => r.json()) as { windows: number }
    if (!windows) openWindow()
}

// rebuild a changed native window in the background; it replaces itself from the next open
function rebuild() {
    const win = join(root, 'platform/win')
    const source = Math.max(mtime(join(win, 'Osmium.cs')), mtime(join(win, 'build.ps1')))
    if (source <= mtime(join(win, 'build/Osmium.exe'))) return
    try {
        Bun.spawn(['powershell.exe', '-NoProfile', '-ExecutionPolicy', 'Bypass', '-File', join(win, 'build.ps1')],
            { cwd: root, detached: true, windowsHide: true, stdin: 'ignore', stdout: 'ignore', stderr: 'ignore' }).unref()
    } catch {}
}

// for Osmium.exe, which reads this line
export async function start() {
    await ensureServer()
    if (process.platform === 'win32') rebuild()
    const { width, height } = load().window
    console.log(`http://localhost:${port()}/ ${width} ${height}`)
}

export async function stop() {
    if (await up()) await fetch(`${base()}/quit`, { method: 'POST' })
}
