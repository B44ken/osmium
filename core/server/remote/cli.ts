// the `osm remote` commands, except connect
import { homedir } from 'node:os'
import { load } from '../../config'
import {
    generatePassword, hashPassword, listDevices, readStore, revokeDeviceHash, setPasswordHash, updateStore, type Device,
} from './password'
import { ensureCloudflared, type TunnelKind } from './tunnel'
import { qrTerminal } from './qr'
import { SITE, claimName, validName, type Claim } from './name'

export type CliIO = {
    out?: (line: string) => void
    err?: (line: string) => void
    secret?: (prompt: string) => Promise<string>
    fetch?: typeof fetch
    home?: string
    env?: Record<string, string | undefined>
    ensureServer?: () => Promise<void>
    sleep?: (ms: number) => Promise<void>
    load?: () => { remote?: { tunnel?: string; host?: string } }
    ensureCloudflared?: typeof ensureCloudflared
    which?: (name: string) => string | null
    remoteWait?: { addressTimeout?: number; answerTimeout?: number; interval?: number; fetchTimeout?: number; poll?: number }
}

type Resolved = Required<Pick<CliIO, 'out' | 'err' | 'secret' | 'fetch' | 'home' | 'env' | 'sleep' | 'load' | 'ensureCloudflared'>> & Pick<CliIO, 'ensureServer' | 'which' | 'remoteWait'>

const text = (error: unknown) => String((error as Error)?.message ?? error)

let iterator: AsyncIterator<any> | undefined
let buffer = ''

async function readPlainLine() {
    for (;;) {
        const at = buffer.indexOf('\n')
        if (at >= 0) { const line = buffer.slice(0, at); buffer = buffer.slice(at + 1); return line.replace(/\r$/, '') }
        const stream = iterator ??= (process.stdin as any)[Symbol.asyncIterator]()
        const { value, done } = await stream.next()
        if (done) { const line = buffer.replace(/\r$/, ''); buffer = ''; return line }
        buffer += typeof value === 'string' ? value : new TextDecoder().decode(value)
    }
}

function readRawLine(): Promise<string> {
    return new Promise(resolve => {
        const stdin = process.stdin as any
        let line = ''
        const finish = (value: string, code?: number) => {
            stdin.off('data', onData)
            try { stdin.setRawMode(false) } catch {}
            try { stdin.pause() } catch {}
            process.stdout.write('\n')
            if (code !== undefined) { process.exit(code); return }
            resolve(value)
        }
        const onData = (chunk: any) => {
            for (const ch of chunk.toString('utf8')) {
                if (ch === '\u0003') { finish('', 130); return }
                if (ch === '\r' || ch === '\n') { finish(line); return }
                if (ch === '\u007f' || ch === '\b') { line = Array.from(line).slice(0, -1).join(''); continue }
                line += ch
            }
        }
        try { stdin.setRawMode(true) } catch {}
        stdin.resume()
        stdin.on('data', onData)
    })
}

export async function readSecret(prompt: string) {
    process.stdout.write(prompt)
    const tty = !!process.stdin.isTTY
    const value = tty ? await readRawLine() : await readPlainLine()
    if (!tty) process.stdout.write('\n')
    return value
}

function resolve(io: CliIO = {}): Resolved {
    return {
        out: io.out ?? (line => console.log(line)),
        err: io.err ?? (line => console.error(line)),
        secret: io.secret ?? readSecret,
        fetch: io.fetch ?? fetch,
        home: io.home ?? homedir(),
        env: io.env ?? process.env,
        sleep: io.sleep ?? (ms => Bun.sleep(ms)),
        load: io.load ?? (() => load()),
        ensureCloudflared: io.ensureCloudflared ?? ensureCloudflared,
        ensureServer: io.ensureServer ?? (async () => { const { ensureServer } = await import('../open'); await ensureServer() }),
        which: io.which,
        remoteWait: io.remoteWait,
    }
}

async function callRemote(io: Resolved, body: object, timeout = 120_000) {
    const base = `http://127.0.0.1:${Number(io.env.OSM_PORT) || 7222}`
    const response = await io.fetch(`${base}/remote`, {
        method: 'POST', headers: { 'content-type': 'application/json' }, body: JSON.stringify(body), signal: AbortSignal.timeout(timeout),
    })
    return await response.json().catch(() => ({ ok: false, error: `bad reply (${response.status})` })) as any
}

// while the server runs only it writes remote.json; these commands fall back to the file only when it is down
async function localOrServer(io: Resolved, body: object, local: () => Promise<void>, timeout = 5000) {
    try {
        return await callRemote(io, body, timeout) as { ok?: boolean; error?: string }
    } catch {
        await local()
        return { ok: true }
    }
}

const when = (ms: number) => `${new Date(ms).toISOString().slice(0, 16).replace('T', ' ')} UTC`
const deviceLine = (device: Device, index: number) => `${index + 1}. ${device.label} - last used ${when(device.lastUsed)}, added ${when(device.created)}`

async function passwordCommand(io: Resolved) {
    const first = await io.secret('new password (empty generates one): ')
    if (!first) {
        const generated = generatePassword()
        const hash = await hashPassword(generated)
        const reply = await localOrServer(io, { cmd: 'password', hash }, async () => { await setPasswordHash(io.home, hash) })
        if (!reply.ok) { io.err(reply.error ?? 'could not save password'); return 1 }
        io.out(`generated password: ${generated}`)
        io.out('it will not be shown again; change it with `osm remote password`.')
        return 0
    }
    const second = await io.secret('repeat password: ')
    if (first !== second) { io.err('passwords did not match'); return 1 }
    const hash = await hashPassword(first)
    const reply = await localOrServer(io, { cmd: 'password', hash }, async () => { await setPasswordHash(io.home, hash) })
    if (!reply.ok) { io.err(reply.error ?? 'could not save password'); return 1 }
    io.out('password changed; every device was signed out')
    return 0
}

async function devicesCommand(io: Resolved, args: string[]) {
    const [sub, number] = args
    const devices = listDevices(io.home)
    if (sub === undefined) {
        if (!devices.length) io.out('no devices signed in')
        else devices.forEach((device, index) => io.out(deviceLine(device, index)))
        return 0
    }
    if (sub === 'rm') {
        const index = Number(number)
        if (!number || !Number.isInteger(index)) { io.err('usage: osm remote devices [rm N]'); return 1 }
        const chosen = devices[index - 1]
        if (!chosen) { io.err(`no device ${number}`); return 1 }
        const reply = await localOrServer(io, { cmd: 'revoke', device: chosen.hash }, async () => { await revokeDeviceHash(io.home, chosen.hash) })
        if (!reply.ok) { io.err(reply.error ?? `no device ${number}`); return 1 }
        io.out(`signed out: ${chosen.label}`)
        return 0
    }
    io.err('usage: osm remote devices [rm N]')
    return 1
}

async function dohAddress(host: string) {
    for (const url of [
        `https://cloudflare-dns.com/dns-query?name=${encodeURIComponent(host)}&type=A`,
        `https://dns.google/resolve?name=${encodeURIComponent(host)}&type=A`,
    ]) {
        try {
            const response = await fetch(url, { headers: { accept: 'application/dns-json' }, signal: AbortSignal.timeout(4000) })
            if (!response.ok) continue
            const data = await response.json() as any
            const answer = (data?.Answer ?? []).find((row: any) => row?.type === 1 && /^\d{1,3}(\.\d{1,3}){3}$/.test(String(row.data)))
            if (answer) return String(answer.data)
        } catch {}
    }
    return null
}

async function httpsViaIp(address: string, ip: string, timeout: number): Promise<number | null> {
    const url = new URL(address)
    const { request } = await import('node:https')
    return new Promise(resolve => {
        let done = false
        const finish = (value: number | null) => { if (done) return; done = true; resolve(value) }
        const req = request({
            host: url.hostname, port: url.port ? Number(url.port) : 443, path: `${url.pathname}${url.search}` || '/', method: 'GET',
            servername: url.hostname, headers: { host: url.host, accept: '*/*' }, timeout,
            lookup: ((_host: string, options: any, callback: any) => {
                if (typeof options === 'function') return options(null, ip, 4)
                if (options?.all) return callback(null, [{ address: ip, family: 4 }])
                return callback(null, ip, 4)
            }) as any,
        } as any, response => {
            const status = response.statusCode ?? 0
            response.resume()
            response.on('end', () => finish(status))
            response.on('error', () => finish(null))
        })
        req.on('timeout', () => { req.destroy(); finish(null) })
        req.on('error', () => finish(null))
        req.end()
    })
}

export async function waitForTunnel(address: string, doFetch: typeof fetch = fetch, timeout = 60_000, interval = 300, fetchTimeout = 5000, useDoh = false) {
    const end = Date.now() + timeout
    const target = address.replace(/\/+$/, '') + '/'
    let url: URL | undefined
    try { url = new URL(target) } catch {}
    const host = url?.hostname
    const literal = !host || /^\d{1,3}(\.\d{1,3}){3}$/.test(host) || host === 'localhost' || host === '[::1]'
    let ip: string | null = null
    for (;;) {
        let status = 0
        try {
            const response = await doFetch(target, { redirect: 'manual', signal: AbortSignal.timeout(fetchTimeout) })
            status = response.status
            void response.body?.cancel().catch(() => {})
        } catch {}
        if (status !== 200 && status !== 401 && useDoh && url?.protocol === 'https:' && host && !literal) {
            // a fresh quick tunnel name can get an early NXDOMAIN cached by the local resolver; ask DoH and check the real TLS endpoint
            if (!ip) ip = await dohAddress(host)
            if (ip) {
                const via = await httpsViaIp(target, ip, fetchTimeout)
                if (via !== null) status = via
            }
        }
        if (status === 200 || status === 401) return true
        if (Date.now() + interval > end) return false
        await Bun.sleep(interval)
    }
}

// a named pc has one address that stays, whatever the tunnel's is
function printName(io: Resolved) {
    const { name } = readStore(io.home)
    if (!name) return false
    const address = `${SITE}/remote/${name}`
    io.out(address)
    io.out(qrTerminal(address))
    return true
}

async function nameCommand(io: Resolved, name: string) {
    // the server does it while it runs, so that it registers its address at once
    const attempt = async (password?: string) => {
        let claim: Claim | undefined
        const reply = await localOrServer(io, { cmd: 'claim', name, password }, async () => { claim = await claimName(io.home, name, password) }, 40_000) as { ok?: boolean; error?: string; claim?: Claim; siteError?: string }
        if (!reply.ok) throw new Error(reply.error ?? 'could not claim the name')
        return { claim: reply.claim ?? claim, siteError: reply.siteError }
    }
    let { claim, siteError } = await attempt()
    if (claim !== 'done') {
        const password = await io.secret(claim === 'new' ? `new password for the name ${name} (10 characters or more): ` : `password of the name ${name}: `)
        if (claim === 'new' && password !== await io.secret('repeat password: ')) { io.err('passwords did not match'); return 1 }
        ;({ siteError } = await attempt(password))
    }
    io.out(`this pc is now "${name}"`)
    printName(io)
    if (siteError) io.out(`the site did not take the address: ${siteError}`)
    return 0
}

function printState(state: any, io: Resolved) {
    if (state?.on) {
        io.out(`remote is on (${state.kind})`)
        if (state.address) io.out(`address: ${state.address}`)
        io.out(`door: http://127.0.0.1:${state.doorPort}`)
    } else io.out(`remote is off (${state?.kind ?? 'quick'})`)
    if (state?.error) io.out(`last error: ${state.error}`)
    if (state?.on && state.kind === 'quick') printName(io)
    if (state?.siteError) io.out(`the site did not take the address: ${state.siteError}`)
}

async function remoteOn(io: Resolved) {
    const store = readStore(io.home)
    if (!store.password) { io.err('no password set; run `osm remote password` first'); return 1 }
    const config = io.load().remote ?? {}
    const kind = (config.tunnel ?? 'quick') as TunnelKind
    if (!['quick', 'cloudflare', 'tailscale', 'none'].includes(kind)) { io.err(`unknown tunnel kind: ${kind}`); return 1 }
    if (kind === 'cloudflare') {
        if (!config.host?.trim()) { io.err('no cloudflare host set in osm.yaml under remote.host'); return 1 }
        if (!store.token) { io.err('no cloudflare tunnel token; run `osm remote token` first'); return 1 }
    }
    if (kind === 'quick' || kind === 'cloudflare') {
        try {
            await io.ensureCloudflared({ home: io.home, log: line => io.out(line), which: io.which })
        } catch (error) { io.err(`cloudflared: ${text(error)}`); return 1 }
    }
    let reply: any
    try {
        reply = await callRemote(io, { cmd: 'on' }, 180_000)
    } catch (first) {
        if (!io.ensureServer) { io.err(`could not reach osmium: ${text(first)}`); return 1 }
        try { await io.ensureServer(); reply = await callRemote(io, { cmd: 'on' }, 180_000) }
        catch (second) { io.err(`could not reach osmium: ${text(second)}`); return 1 }
    }
    if (!reply?.ok) { io.err(reply?.error ?? 'could not turn remote on'); return 1 }
    let state = reply.state
    if (kind === 'none' && !state?.address) {
        io.out(`remote is on; the door is on http://127.0.0.1:${state?.doorPort} (no tunnel)`)
        return 0
    }
    const wait = io.remoteWait ?? {}
    const poll = wait.poll ?? wait.interval ?? 250
    const addressEnd = Date.now() + (wait.addressTimeout ?? 120_000)
    while (!state?.address) {
        if (state && !state.on) { io.err(state.error ?? 'remote turned off'); return 1 }
        if (Date.now() >= addressEnd) { io.err('timed out waiting for the tunnel address'); return 1 }
        await io.sleep(poll)
        try { const status = await callRemote(io, { cmd: 'status' }, 5000); if (status?.ok) state = status.state } catch {}
    }
    const address = String(state.address)
    const ok = await waitForTunnel(address, io.fetch, wait.answerTimeout ?? 60_000, wait.interval ?? 500, wait.fetchTimeout ?? 5000, io.fetch === fetch)
    if (!ok) { io.err(`the tunnel address did not answer: ${address}`); return 1 }
    io.out(address)
    if (kind !== 'quick' || !printName(io)) io.out(qrTerminal(address))
    return 0
}

async function remoteOff(io: Resolved) {
    try {
        const reply = await callRemote(io, { cmd: 'off' }, 30_000)
        if (!reply?.ok) { io.err(reply?.error ?? 'could not turn remote off'); return 1 }
        io.out('remote is off')
        return 0
    } catch {
        // server not running: clear the remembered setting, and undo a persistent tailscale serve
        await updateStore(io.home, store => { store.enabled = false })
        const config = io.load().remote ?? {}
        if (config.tunnel === 'tailscale') {
            try {
                const bin = io.which ? io.which('tailscale') : Bun.which('tailscale')
                if (bin) {
                    const proc = Bun.spawn([bin, 'serve', '--bg', '--https=443', 'off'], { stdin: 'ignore', stdout: 'ignore', stderr: 'ignore', windowsHide: true })
                    await Promise.race([proc.exited, Bun.sleep(5000)])
                }
            } catch {}
        }
        io.out('remote is off')
        return 0
    }
}

async function remoteCommand(io: Resolved, args: string[]) {
    const [sub, ...rest] = args
    if (sub === 'password') return passwordCommand(io)
    if (sub === 'devices') return devicesCommand(io, rest)
    if (sub === 'on') return remoteOn(io)
    if (sub === 'off') return remoteOff(io)
    if (sub === 'name') {
        const [name] = rest
        if (!validName(name)) { io.err('usage: osm remote name NAME (1 to 30 of a-z and 0-9)'); return 1 }
        return nameCommand(io, name)
    }
    if (sub === 'token') {
        const token = (await io.secret('cloudflare tunnel token: ')).trim()
        if (!token) { io.err('no token given'); return 1 }
        const reply = await localOrServer(io, { cmd: 'token', token }, async () => { await updateStore(io.home, store => { store.token = token }) })
        if (!reply.ok) { io.err(reply.error ?? 'could not save token'); return 1 }
        io.out('cloudflare tunnel token saved')
        return 0
    }
    if (sub === undefined || sub === 'status') {
        try {
            const reply = await callRemote(io, { cmd: 'status' }, 5000)
            if (reply?.ok) { printState(reply.state, io); return 0 }
        } catch {}
        const config = io.load().remote ?? {}
        const store = readStore(io.home)
        io.out(`remote is ${store.enabled ? 'on (server not running)' : 'off'} (${config.tunnel ?? 'quick'})`)
        return 0
    }
    io.err('usage: osm remote [on|off|name|token|password|devices|connect]')
    return 1
}

export async function runCli(args: string[], options: CliIO = {}) {
    const io = resolve(options)
    try {
        return await remoteCommand(io, args)
    } catch (error) {
        io.err(text(error))
        return 1
    }
}
