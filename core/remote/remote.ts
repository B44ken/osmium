// turns remote access on and off: the door on a second port, a tunnel in front of it, and no sleep.
import { homedir } from 'node:os'
import { load } from '../config'
import { defaultTarget, openDoor, type Door } from './door'
import { readStore, updateStore } from './password'
import { ensureCloudflared, makeTunnel, type Tunnel, type TunnelKind, type TunnelOptions } from './tunnel'
import { preventSleep } from './awake'

export type RemoteState = { on: boolean; kind: string; address: string | null; doorPort: number; error?: string }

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
    let queue: Promise<unknown> = Promise.resolve()
    const serial = <T>(work: () => Promise<T>): Promise<T> => {
        const run = queue.then(work, work)
        queue = run.then(() => {}, () => {})
        return run
    }

    async function enable() {
        if (on && door && tunnel) return
        const store = readStore(home)
        if (!store.password) throw new Error('no password set; run `osm password` first')
        const config = readConfig()
        const wanted = (config.tunnel ?? 'quick') as TunnelKind
        if (!KINDS.includes(wanted)) throw new Error(`unknown tunnel kind: ${wanted}`)
        const host = config.host ?? ''

        let nextDoor: Door | undefined, nextTunnel: Tunnel | undefined
        try {
            nextDoor = open({ port: doorPort, target, home })
            nextTunnel = buildTunnel({ kind: wanted, host, token: readStore(home).token, doorPort, home, log, ensureCloudflared: ensure })
            await nextTunnel.start()
        } catch (failure) {
            try { await nextTunnel?.stop() } catch {}
            try { await nextDoor?.close() } catch {}
            throw failure
        }
        door = nextDoor
        tunnel = nextTunnel
        kind = wanted
        try { release = keepAwake() } catch { release = undefined }
        await updateStore(home, saved => { saved.enabled = true })
        on = true
        error = undefined
    }

    async function disable() {
        const oldTunnel = tunnel, oldDoor = door, oldRelease = release
        tunnel = undefined; door = undefined; release = undefined
        on = false; error = undefined
        try { await oldTunnel?.stop() } catch {}
        try { await oldDoor?.close() } catch {}
        try { oldRelease?.() } catch {}
        await updateStore(home, saved => { saved.enabled = false }).catch(() => {})
    }

    async function start() {
        if (on) return
        const store = readStore(home)
        if (!store.enabled || !store.password) return
        try { await serial(enable) } catch (failure) { error = message(failure); on = false }
    }

    async function stop() {
        const oldTunnel = tunnel, oldDoor = door, oldRelease = release
        tunnel = undefined; door = undefined; release = undefined
        on = false
        try { await oldTunnel?.stop() } catch {}
        try { await oldDoor?.close() } catch {}
        try { oldRelease?.() } catch {}
    }

    const control: RemoteControl = {
        get state(): RemoteState {
            const address = on ? tunnel?.state.address ?? null : null
            return { on, kind, address, doorPort, ...(error ? { error } : {}) }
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
