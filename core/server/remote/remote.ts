// turns remote access on and off: the door on a second port, a tunnel in front of it, and no sleep.
import { homedir } from 'node:os'
import { load } from '../../config'
import { defaultTarget, openDoor, type Door } from './door'
import { readStore, revokeDeviceHash, setPasswordHash, updateStore } from './password'
import { ensureCloudflared, makeTunnel, type Tunnel, type TunnelKind, type TunnelOptions } from './tunnel'
import { preventSleep } from './awake'
import { claimName, prove, tellSite, validName } from './name'

export type RemoteState = { on: boolean; kind: string; address: string | null; doorPort: number; error?: string; siteError?: string }

export type RemoteOptions = {
    port?: number
    home?: string
    target?: string
    doorPort?: number
    restore?: boolean
    load?: () => { remote?: { tunnel?: string; host?: string } }
    openDoor?: typeof openDoor
    makeTunnel?: (options: TunnelOptions) => Tunnel
    preventSleep?: () => () => void
    ensureCloudflared?: typeof ensureCloudflared
    log?: (line: string) => void
    retry?: { initial?: number; max?: number }
}

export type RemoteControl = {
    readonly state: RemoteState
    handle(request: Request): Promise<Response>
    start(): Promise<void>
    stop(): Promise<void>
}

const KINDS: TunnelKind[] = ['quick', 'cloudflare', 'tailscale', 'none']
const message = (error: unknown) => String((error as Error)?.message ?? error)

export function createRemote(options: RemoteOptions = {}): RemoteControl {
    const home = options.home ?? homedir()
    const appPort = options.port ?? (Number(process.env.OSM_PORT) || 7222)
    const doorPort = options.doorPort ?? appPort + 3
    const target = options.target ?? (options.port !== undefined ? `http://127.0.0.1:${appPort}` : defaultTarget())
    const readConfig = () => (options.load ? options.load() : load()).remote ?? {}
    const open = options.openDoor ?? openDoor
    const buildTunnel = options.makeTunnel ?? makeTunnel
    const keepAwake = options.preventSleep ?? preventSleep
    const ensure = options.ensureCloudflared ?? ensureCloudflared
    const log = options.log ?? (line => console.log(line))

    let on = false, kind: TunnelKind = 'quick', error: string | undefined
    let door: Door | undefined, tunnel: Tunnel | undefined, release: (() => void) | undefined
    let active: { kind: TunnelKind; host: string; token: string } | undefined
    let restoring = false, stopped = false, wakeRestore: (() => void) | undefined
    const retry = { initial: options.retry?.initial ?? 1000, max: options.retry?.max ?? 60_000 }
    let queue: Promise<unknown> = Promise.resolve()
    const serial = <T>(work: () => Promise<T>): Promise<T> => {
        const run = queue.then(work, work)
        queue = run.then(() => {}, () => {})
        return run
    }

    // while a quick tunnel is up the site is told where a named pc is. its address can change at any time, so keep looking
    type Listing = { name: string; key: string; address: string }
    let listed: Listing | undefined, siteError: string | undefined, retryAt = 0, telling: Promise<void> = Promise.resolve()
    const quickAddress = () => on && !stopped && active?.kind === 'quick' ? tunnel?.state.address : undefined
    const announce = () => telling = telling.then(async () => {
        if (!on && !listed) return
        const { name, key } = readStore(home), address = quickAddress()
        if (listed && (!address || listed.name !== name)) {
            const old = listed
            listed = undefined
            await tellSite('DELETE', old).catch(() => {})
        }
        if (!name || !key || !address) { siteError = undefined; return }
        if (listed?.address === address || Date.now() < retryAt) return
        try {
            await tellSite('PUT', { name, key, address })
            listed = { name, key, address }
            siteError = undefined
        } catch (failure) {
            siteError = message(failure)
            retryAt = Date.now() + 30_000
        }
    })
    const watching = setInterval(() => void announce(), 3000)
    watching.unref()
    const hello = (nonce: string) => {
        const { name, key } = readStore(home), address = quickAddress()
        return name && key && address ? prove(key, new URL(address).host, nonce) : undefined
    }

    async function enable() {
        const store = readStore(home)
        if (!store.password) throw new Error('no password set; run `osm remote password` first')
        const config = readConfig()
        const wanted = (config.tunnel ?? 'quick') as TunnelKind
        if (!KINDS.includes(wanted)) throw new Error(`unknown tunnel kind: ${wanted}`)
        const host = config.host ?? ''
        const token = store.token ?? ''

        if (on && door && tunnel) {
            const same = active && active.kind === wanted && active.host === host && (wanted !== 'cloudflare' || active.token === token)
            if (same) return
            // another tunnel or host in osm.yaml: start the new one, then let the old one go; keep the door and its sign-ins
            const nextTunnel = buildTunnel({ kind: wanted, host, token, doorPort, home, log, ensureCloudflared: ensure })
            try { await nextTunnel.start() } catch (failure) {
                try { await nextTunnel.stop() } catch {}
                throw failure
            }
            const oldTunnel = tunnel
            tunnel = nextTunnel
            kind = wanted
            active = { kind: wanted, host, token }
            error = undefined
            try { await oldTunnel.stop() } catch {}
            return
        }

        let nextDoor: Door | undefined, nextTunnel: Tunnel | undefined
        try {
            nextDoor = open({ port: doorPort, target, home, hello })
            nextTunnel = buildTunnel({ kind: wanted, host, token, doorPort, home, log, ensureCloudflared: ensure })
            await nextTunnel.start()
        } catch (failure) {
            try { await nextTunnel?.stop() } catch {}
            try { await nextDoor?.close() } catch {}
            throw failure
        }
        door = nextDoor
        tunnel = nextTunnel
        kind = wanted
        active = { kind: wanted, host, token }
        try { release = keepAwake() } catch { release = undefined }
        await updateStore(home, saved => { saved.enabled = true })
        on = true
        error = undefined
        void announce()
    }

    async function disable() {
        const oldTunnel = tunnel, oldDoor = door, oldRelease = release
        tunnel = undefined; door = undefined; release = undefined; active = undefined
        on = false; error = undefined
        await announce()
        try { await oldTunnel?.stop() } catch {}
        try { await oldDoor?.close() } catch {}
        try { oldRelease?.() } catch {}
        await updateStore(home, saved => { saved.enabled = false }).catch(() => {})
        wakeRestore?.()
    }

    const pauseRestore = (ms: number) => new Promise<void>(resolve => {
        if (stopped) return resolve()
        const timer = setTimeout(() => { wakeRestore = undefined; resolve() }, ms)
        wakeRestore = () => { clearTimeout(timer); wakeRestore = undefined; resolve() }
    })

    async function retryRestore() {
        let delay = retry.initial
        try {
            while (!stopped && !on) {
                await pauseRestore(delay)
                if (stopped || on) return
                const store = readStore(home)
                if (!store.enabled || !store.password) return
                try { await serial(enable); error = undefined; return }
                catch (failure) { error = message(failure) }
                delay = Math.min(retry.max, delay * 2)
            }
        } finally { restoring = false; wakeRestore = undefined }
    }

    async function start() {
        if (on || restoring) return
        const store = readStore(home)
        if (!store.enabled || !store.password) return
        stopped = false
        restoring = true
        try { await serial(enable); error = undefined; restoring = false; return }
        catch (failure) { error = message(failure); on = false }
        void retryRestore()
    }

    async function stop() {
        stopped = true
        wakeRestore?.()
        const oldTunnel = tunnel, oldDoor = door, oldRelease = release
        tunnel = undefined; door = undefined; release = undefined; active = undefined
        on = false
        clearInterval(watching)
        await announce()
        try { await oldTunnel?.stop() } catch {}
        try { await oldDoor?.close() } catch {}
        try { oldRelease?.() } catch {}
    }

    const control: RemoteControl = {
        get state(): RemoteState {
            const address = on ? tunnel?.state.address ?? null : null
            return { on, kind, address, doorPort, ...(error ? { error } : {}), ...(siteError ? { siteError } : {}) }
        },
        async handle(request: Request) {
            if (request.method !== 'POST') return Response.json({ ok: false, error: 'method not allowed' }, { status: 405 })
            let body: any = {}
            try {
                const raw = await request.text()
                if (raw.trim()) body = JSON.parse(raw)
            } catch { return Response.json({ ok: false, error: 'bad json' }, { status: 400 }) }
            const cmd = String(body?.cmd ?? 'status')
            if (cmd === 'status') return Response.json({ ok: true, state: control.state })
            if (cmd === 'sync') { door?.sync(); return Response.json({ ok: true, state: control.state }) }
            if (cmd === 'password') {
                const hash = body?.hash
                if (typeof hash !== 'string' || !/^\$argon2(id)?\$/.test(hash)) return Response.json({ ok: false, error: 'password hash required' }, { status: 400 })
                await setPasswordHash(home, hash)
                door?.sync()
                return Response.json({ ok: true, state: control.state })
            }
            if (cmd === 'revoke') {
                const hash = body?.device
                if (typeof hash !== 'string' || !hash) return Response.json({ ok: false, error: 'device hash required' }, { status: 400 })
                const removed = await revokeDeviceHash(home, hash)
                if (!removed) return Response.json({ ok: false, error: 'no such device' }, { status: 404 })
                door?.sync()
                return Response.json({ ok: true, state: control.state })
            }
            if (cmd === 'claim') {
                if (!validName(body?.name)) return Response.json({ ok: false, error: 'name must be 1 to 30 of a-z and 0-9' }, { status: 400 })
                let claim
                try { claim = await claimName(home, body.name, typeof body.password === 'string' ? body.password : undefined) }
                catch (failure) { return Response.json({ ok: false, error: message(failure) }, { status: 400 }) }
                if (claim === 'done') {
                    // a claim drops the site's address, so a name listed before is told again
                    await telling
                    if (listed?.name === body.name) listed = undefined
                    retryAt = 0
                    await announce()
                }
                return Response.json({ ok: true, claim, siteError })
            }
            if (cmd === 'token') {
                const token = typeof body?.token === 'string' ? body.token.trim() : ''
                if (!token) return Response.json({ ok: false, error: 'token required' }, { status: 400 })
                await updateStore(home, saved => { saved.token = token })
                return Response.json({ ok: true, state: control.state })
            }
            if (cmd === 'on') {
                try {
                    await serial(enable)
                    return Response.json({ ok: true, state: control.state })
                } catch (failure) {
                    error = message(failure)
                    return Response.json({ ok: false, error, state: control.state }, { status: 400 })
                }
            }
            if (cmd === 'off') {
                await serial(disable)
                return Response.json({ ok: true, state: control.state })
            }
            return Response.json({ ok: false, error: `unknown command: ${cmd}` }, { status: 400 })
        },
        start,
        stop,
    }

    process.once('exit', () => {
        try { void tunnel?.stop() } catch {}
        try { void door?.close() } catch {}
    })
    if (options.restore !== false) void start()
    return control
}
