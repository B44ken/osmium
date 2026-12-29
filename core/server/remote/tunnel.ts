// runs the tunnel that puts the door on the internet, and learns its address.
import { existsSync, readlinkSync } from 'node:fs'
import { mkdir, rename, rm, chmod } from 'node:fs/promises'
import { devNull, homedir } from 'node:os'
import { join, resolve } from 'node:path'
import { readStore, updateStore } from './password'
import { reachable } from './reach'

export type TunnelKind = 'quick' | 'cloudflare' | 'tailscale' | 'none'
export type TunnelTimings = { initial: number; max: number; stable: number; check: number }
export type TunnelState = { kind: TunnelKind; address: string | null; restarts: number; running: boolean; error?: string }

export type TunnelOptions = {
    kind: TunnelKind
    host?: string
    token?: string
    doorPort: number
    home?: string
    env?: Record<string, string | undefined>
    platform?: string
    arch?: string
    spawn?: any
    which?: (name: string) => string | null
    log?: (line: string) => void
    timings?: Partial<TunnelTimings>
    cloudflared?: string
    fetch?: typeof fetch
    verify?: (path: string) => Promise<boolean>
    ensureCloudflared?: typeof ensureCloudflared
    inspectProcess?: (pid: number) => Promise<{ name?: string; path?: string } | null>
    killProcess?: (pid: number) => void | Promise<void>
    reachable?: (address: string) => Promise<boolean | undefined>
}

export type ProcessInfo = { name?: string; path?: string } | null

const normPath = (value: string) => {
    try { const full = resolve(value); return process.platform === 'win32' ? full.toLowerCase() : full }
    catch { return value }
}

export async function inspectProcess(pid: number): Promise<ProcessInfo> {
    if (process.platform === 'win32') {
        try {
            const script = "$p = Get-CimInstance Win32_Process -Filter ('ProcessId=' + $env:OSM_PID) -ErrorAction SilentlyContinue; if ($p) { [pscustomobject]@{ name = [string]$p.Name; path = [string]$p.ExecutablePath } | ConvertTo-Json -Compress }"
            const proc = Bun.spawn(['powershell.exe', '-NoProfile', '-NonInteractive', '-Command', script], {
                env: { ...process.env, OSM_PID: String(pid) }, stdin: 'ignore', stdout: 'pipe', stderr: 'ignore', windowsHide: true,
            })
            const [out, code] = await Promise.all([new Response(proc.stdout as any).text(), proc.exited])
            if (code !== 0) return null
            const line = out.trim().split(/\r?\n/).pop() ?? ''
            if (!line) return null
            const parsed = JSON.parse(line)
            if (!parsed?.path && !parsed?.name) return null
            return { name: String(parsed.name ?? ''), path: String(parsed.path ?? '') }
        } catch { return null }
    }
    try {
        const path = readlinkSync(`/proc/${pid}/exe`)
        return { name: path.split('/').pop(), path }
    } catch {}
    try {
        const proc = Bun.spawn(['ps', '-p', String(pid), '-o', 'comm='], { stdin: 'ignore', stdout: 'pipe', stderr: 'ignore' })
        const [out, code] = await Promise.all([new Response(proc.stdout as any).text(), proc.exited])
        const path = out.trim()
        if (code === 0 && path) return { name: path.split('/').pop(), path }
    } catch {}
    return null
}

// end an old cloudflared left behind when the server was killed, but only if it is still cloudflared from the same path
export async function stopStaleCloudflared(
    home: string, bin: string,
    inspect: (pid: number) => Promise<ProcessInfo> = inspectProcess,
    kill: (pid: number) => void | Promise<void> = pid => void process.kill(pid),
) {
    const store = readStore(home)
    const pid = store.tunnelPid
    if (!pid || !Number.isInteger(pid) || pid <= 0) return false
    let stopped = false
    const recorded = store.tunnelPath
    if (recorded && normPath(recorded) === normPath(bin)) {
        const info = await inspect(pid).catch(() => null)
        const path = info?.path ?? ''
        if (info && path && normPath(path) === normPath(bin) && /cloudflared/i.test(info.name || path)) {
            try { await kill(pid); stopped = true } catch {}
        }
    }
    await updateStore(home, saved => { if (saved.tunnelPid === pid) { delete saved.tunnelPid; delete saved.tunnelPath } }).catch(() => {})
    return stopped
}

export type Tunnel = { readonly kind: TunnelKind; readonly state: TunnelState; start(): Promise<void>; stop(): Promise<void> }

const RELEASE = 'https://github.com/cloudflare/cloudflared/releases/latest/download/'
const enc = new TextEncoder()

export const normalizeAddress = (host?: string) => {
    const value = (host ?? '').trim().replace(/\/+$/, '')
    if (!value) return null
    return /^https?:\/\//i.test(value) ? value : `https://${value}`
}

// api is cloudflare's own, named in its errors
export const quickUrl = (text: string) => /https:\/\/(?!api\.)[a-z0-9][a-z0-9-]*\.trycloudflare\.com/i.exec(text)?.[0]?.toLowerCase() ?? null

export function parseTailscaleAddress(text: string) {
    try {
        const body = text.slice(text.indexOf('{'), text.lastIndexOf('}') + 1)
        const parsed = JSON.parse(body)
        const dns = parsed?.Self?.DNSName
        if (typeof dns !== 'string' || !dns.trim()) return null
        return `https://${dns.trim().replace(/\.$/, '')}`
    } catch { return null }
}

export function cloudflareSignerOk(info: any) {
    if (typeof info === 'string') { try { info = JSON.parse(info) } catch { return false } }
    if (!info || String(info.status ?? '').trim().toLowerCase() !== 'valid') return false
    const subject = String(info.subject ?? '')
    return /(^|[,\s])O="?Cloudflare, Inc\.?"?($|[,\s])/.test(subject)
}

export async function verifyAuthenticode(path: string) {
    try {
        const script = "$s = Get-AuthenticodeSignature -LiteralPath $env:OSM_SIGN_PATH; $subject = ''; if ($s.SignerCertificate) { $subject = [string]$s.SignerCertificate.Subject }; [pscustomobject]@{ status = [string]$s.Status; subject = $subject } | ConvertTo-Json -Compress"
        const proc = Bun.spawn(['powershell.exe', '-NoProfile', '-NonInteractive', '-Command', script], {
            env: { ...process.env, OSM_SIGN_PATH: path }, stdin: 'ignore', stdout: 'pipe', stderr: 'ignore', windowsHide: true,
        })
        const [out, code] = await Promise.all([new Response(proc.stdout as any).text(), proc.exited])
        if (code !== 0) return false
        const line = out.trim().split(/\r?\n/).pop() ?? ''
        return cloudflareSignerOk(line)
    } catch { return false }
}

export function findCloudflared({ home = homedir(), platform = process.platform, which = (name: string) => Bun.which(name) }: { home?: string; platform?: string; which?: (name: string) => string | null } = {}) {
    const onPath = which('cloudflared')
    if (onPath) return onPath
    const local = join(home, '.osm', 'bin', platform === 'win32' ? 'cloudflared.exe' : 'cloudflared')
    return existsSync(local) ? local : null
}

function cloudflaredAsset(platform: string, arch: string) {
    if (platform === 'win32') return 'cloudflared-windows-amd64.exe'
    if (platform === 'darwin') return arch === 'arm64' ? 'cloudflared-darwin-arm64.tgz' : 'cloudflared-darwin-amd64.tgz'
    if (platform === 'linux') return arch === 'arm64' ? 'cloudflared-linux-arm64' : arch === 'arm' ? 'cloudflared-linux-arm' : 'cloudflared-linux-amd64'
    throw new Error(`no cloudflared build for ${platform}`)
}

export async function ensureCloudflared(options: {
    home?: string; platform?: string; arch?: string; which?: (name: string) => string | null; log?: (line: string) => void
    fetch?: typeof fetch; verify?: (path: string) => Promise<boolean>
} = {}) {
    const home = options.home ?? homedir(), platform = options.platform ?? process.platform, arch = options.arch ?? process.arch
    const log = options.log ?? (() => {})
    const existing = findCloudflared({ home, platform, which: options.which })
    if (existing) return existing
    const asset = cloudflaredAsset(platform, arch)
    const dir = join(home, '.osm', 'bin')
    const final = join(dir, platform === 'win32' ? 'cloudflared.exe' : 'cloudflared')
    const url = RELEASE + asset
    log('downloading cloudflared from Cloudflare\'s official release...')
    await mkdir(dir, { recursive: true })
    const temporary = `${final}.${crypto.randomUUID()}.download`
    try {
        const doFetch = options.fetch ?? fetch
        const response = await doFetch(url)
        if (!response.ok) throw new Error(`cloudflared download failed (${response.status})`)
        await Bun.write(temporary, await response.arrayBuffer())
        const verify = options.verify ?? (platform === 'win32' ? verifyAuthenticode : async () => true)
        if (!await verify(temporary)) throw new Error('downloaded cloudflared does not have a valid Cloudflare signature')
        if (asset.endsWith('.tgz')) {
            const folder = join(dir, `extract-${crypto.randomUUID()}`)
            await mkdir(folder, { recursive: true })
            try {
                const tar = Bun.spawn(['tar', '-xzf', temporary, '-C', folder], { stdin: 'ignore', stdout: 'ignore', stderr: 'ignore', windowsHide: true })
                if (await tar.exited !== 0) throw new Error('could not unpack cloudflared')
                await rename(join(folder, 'cloudflared'), final)
            } finally { await rm(folder, { recursive: true, force: true }) }
        } else await rename(temporary, final)
        await chmod(final, 0o755).catch(() => {})
        log(`cloudflared saved to ${final}`)
        return final
    } catch (error) {
        await rm(temporary, { force: true }).catch(() => {})
        throw error
    }
}

async function collectStream(stream: any, onData?: (text: string) => void) {
    if (!stream) return ''
    const decoder = new TextDecoder()
    let text = ''
    try {
        const reader = stream.getReader()
        for (;;) {
            const { done, value } = await reader.read()
            if (done) break
            const piece = decoder.decode(value, { stream: true })
            text += piece
            onData?.(piece)
        }
        const rest = decoder.decode()
        text += rest
        onData?.(rest)
    } catch {}
    return text
}

async function runCapture(cmd: string, args: string[], spawn: any, env: Record<string, string | undefined>) {
    const proc = spawn(cmd, args, { stdin: 'ignore', stdout: 'pipe', stderr: 'pipe', env, windowsHide: true })
    const [stdout, stderr, code] = await Promise.all([collectStream(proc.stdout), collectStream(proc.stderr), proc.exited as Promise<number>])
    return { code: Number(code), stdout, stderr }
}

export function makeTunnel(options: TunnelOptions): Tunnel {
    const kind = options.kind
    if (!['quick', 'cloudflare', 'tailscale', 'none'].includes(kind)) throw new Error(`unknown tunnel kind: ${kind}`)
    const timings: TunnelTimings = { initial: 1000, max: 60000, stable: 60000, check: 60_000, ...(options.timings ?? {}) }
    const home = options.home ?? homedir()
    const log = options.log ?? (() => {})
    const spawn = options.spawn ?? ((cmd: string, args: string[], opts: any) => Bun.spawn([cmd, ...args], opts))
    const envBase = { ...process.env, ...(options.env ?? {}) }
    const doorUrl = `http://127.0.0.1:${options.doorPort}`
    const state: TunnelState = { kind, address: null, restarts: 0, running: false }
    let started = false, stopping = false, current: any, wake: (() => void) | undefined
    let activePid: number | undefined
    let loop: Promise<void> | undefined

    const pause = (ms: number) => new Promise<void>(resolve => {
        if (stopping) return resolve()
        const timer = setTimeout(() => { wake = undefined; resolve() }, ms)
        wake = () => { clearTimeout(timer); wake = undefined; resolve() }
    })

    const ensureBinary = options.ensureCloudflared ?? ensureCloudflared
    const cloudflaredPath = async () => options.cloudflared ?? ensureBinary({
        home, platform: options.platform, arch: options.arch, which: options.which, log, fetch: options.fetch, verify: options.verify,
    })

    // cloudflare can hand out a quick address that never works, or drop one, while cloudflared still says it is connected.
    // one that stays dead is given up for another, less and less often, since cloudflare limits how many it gives
    let patience = 3
    async function guard(proc: any) {
        for (let dead = 0; ;) {
            await Bun.sleep(timings.check)
            if (stopping || current !== proc) return
            const address = state.address, ok = address ? await (options.reachable ?? reachable)(address).catch(() => undefined) : undefined
            if (stopping || current !== proc) return
            if (ok) { dead = 0; patience = 3; state.error = undefined }
            if (ok !== false) continue
            state.error = 'the tunnel address does not answer'
            if (++dead < patience) continue
            patience = Math.min(30, patience * 2)
            log(`tunnel: ${address} does not answer, asking for another`)
            state.address = null
            try { proc.kill() } catch {}
            return
        }
    }

    async function supervise(cmd: string, args: string[], extraEnv: Record<string, string>) {
        let backoff = timings.initial
        while (!stopping) {
            const began = Date.now()
            let proc: any
            try {
                proc = spawn(cmd, args, { stdin: 'ignore', stdout: 'pipe', stderr: 'pipe', env: { ...envBase, ...extraEnv }, windowsHide: true })
            } catch (error) {
                state.error = String((error as Error)?.message ?? error)
                if (stopping) break
                state.restarts++
                await pause(backoff)
                backoff = Math.min(timings.max, backoff * 2)
                continue
            }
            current = proc
            if (kind === 'quick') void guard(proc)
            let tail = ''
            const onData = (text: string) => {
                if (kind !== 'quick') return
                tail = (tail + text).slice(-8192)
                const found = quickUrl(tail)
                if (found && found !== state.address) { state.address = found; log(`tunnel: ${found}`) }
            }
            const out = collectStream(proc.stdout, onData)
            const err = collectStream(proc.stderr, onData)
            const pid = Number(proc?.pid)
            if (Number.isInteger(pid) && pid > 0) {
                activePid = pid
                await updateStore(home, saved => { saved.tunnelPid = pid; saved.tunnelPath = cmd }).catch(() => {})
            }
            let code = -1
            try { code = Number(await proc.exited) } catch {}
            await Promise.allSettled([out, err])
            current = undefined
            if (stopping) break
            if (Date.now() - began >= timings.stable) backoff = timings.initial
            state.restarts++
            if (kind !== 'quick' || state.address) state.error = `tunnel exited (code ${code})`
            await pause(backoff)
            backoff = Math.min(timings.max, backoff * 2)
        }
    }

    async function startTailscale() {
        const bin = options.which ? options.which('tailscale') : Bun.which('tailscale')
        if (!bin) throw new Error('tailscale is not installed')
        state.running = true
        const status = await runCapture(bin, ['status', '--json'], spawn, envBase)
        if (status.code !== 0) throw new Error(`tailscale status failed: ${status.stderr.trim() || status.code}`)
        const address = parseTailscaleAddress(status.stdout)
        if (!address) throw new Error('tailscale did not report this device\'s address')
        const serve = await runCapture(bin, ['serve', '--bg', '--https=443', doorUrl], spawn, envBase)
        if (serve.code !== 0) throw new Error(`tailscale serve failed: ${serve.stderr.trim() || serve.code}`)
        state.address = address
    }

    return {
        kind,
        get state() { return { ...state } },
        async start() {
            if (started) return
            started = true
            stopping = false
            try {
                if (kind === 'none') {
                    state.address = normalizeAddress(options.host)
                    state.running = true
                    return
                }
                if (kind === 'tailscale') { await startTailscale(); return }
                let cmd: string, args: string[], extra: Record<string, string> = {}
                if (kind === 'quick') {
                    cmd = await cloudflaredPath()
                    // the rules in the user's own ~/.cloudflared/config.yml would win over --url
                    args = ['--config', devNull, 'tunnel', '--no-autoupdate', '--url', doorUrl]
                    state.address = null
                } else {
                    const token = options.token ?? readStore(home).token ?? ''
                    if (!token) throw new Error('no cloudflare tunnel token; run `osm remote on`')
                    const host = normalizeAddress(options.host)
                    if (!host) throw new Error('no cloudflare host set in osm.yaml under remote.host')
                    state.address = host
                    cmd = await cloudflaredPath()
                    args = ['tunnel', '--no-autoupdate', 'run']
                    extra.TUNNEL_TOKEN = token
                }
                await stopStaleCloudflared(home, cmd, options.inspectProcess, options.killProcess)
                state.running = true
                state.error = undefined
                loop = supervise(cmd, args, extra)
            } catch (error) {
                started = false
                state.running = false
                throw error
            }
        },
        async stop() {
            if (!started && !state.running) return
            stopping = true
            wake?.()
            try { current?.kill() } catch {}
            if (loop) {
                await Promise.race([loop, Bun.sleep(3000)])
                loop = undefined
            }
            current = undefined
            if (kind === 'quick' || kind === 'cloudflare') {
                const pid = activePid
                activePid = undefined
                if (pid !== undefined) await updateStore(home, saved => {
                    if (saved.tunnelPid === pid) { delete saved.tunnelPid; delete saved.tunnelPath }
                }).catch(() => {})
            }
            if (kind === 'tailscale' && started) {
                try {
                    const bin = options.which ? options.which('tailscale') : Bun.which('tailscale')
                    if (bin) await runCapture(bin, ['serve', '--bg', '--https=443', 'off'], spawn, envBase)
                } catch {}
            }
            state.running = false
            state.address = null
            started = false
        },
    }
}
