// `osm daemon` keeps server.ts alive: a clean exit ends the supervisor, a crash is tried again after a growing wait,
// and a server that exits with RELAUNCH is started again at once
import { createHash } from 'node:crypto'
import { mkdirSync, unlinkSync } from 'node:fs'
import { createServer, connect, type Server } from 'node:net'
import { homedir } from 'node:os'
import { dirname, join, resolve } from 'node:path'
import { osm } from '../paths'
import { logServer } from './agent/proto'

const MIN = 1000, MAX = 60_000, UP = 60_000
export const RELAUNCH = 75

export type Control = { stopping: boolean; wake?: () => void; proc?: ReturnType<typeof Bun.spawn> }

// one supervisor per server port and profile: the system releases this pipe/socket when the process dies
export function controlAddress(port = Number(process.env.OSM_PORT) || 7222, home = homedir()) {
    const key = resolve(home)
    const hash = createHash('sha256').update(process.platform === 'win32' ? key.toLowerCase() : key).digest('hex').slice(0, 12)
    return process.platform === 'win32' ? `\\\\.\\pipe\\osmium-${port}-${hash}` : join(key, '.osm', `daemon-${port}-${hash}.sock`)
}

const connectable = (address: string) => new Promise<boolean>(resolve => {
    const socket = connect(address)
    let done = false
    const finish = (value: boolean) => { if (done) return; done = true; clearTimeout(timer); socket.destroy(); resolve(value) }
    const timer = setTimeout(() => finish(false), 300)
    socket.once('connect', () => finish(true))
    socket.once('error', () => finish(false))
})

export async function listenControl(port: number, home: string, stop: () => void): Promise<{ close(): Promise<void> } | undefined> {
    const address = controlAddress(port, home)
    if (process.platform !== 'win32') { try { mkdirSync(dirname(address), { recursive: true }) } catch {} }
    const attempt = () => new Promise<Server | NodeJS.ErrnoException>(resolve => {
        const socketServer = createServer(socket => {
            socket.on('error', () => {})
            let data = ''
            socket.on('data', chunk => {
                data += chunk.toString()
                if (!data.includes('stop')) return
                try { socket.end('ok\n') } catch {}
                stop()
            })
        })
        const onError = (error: NodeJS.ErrnoException) => { socketServer.removeListener('listening', onListening); resolve(error) }
        const onListening = () => { socketServer.removeListener('error', onError); resolve(socketServer) }
        socketServer.once('error', onError)
        socketServer.once('listening', onListening)
        try { socketServer.listen(address) } catch (error) { resolve(error as NodeJS.ErrnoException) }
    })
    let result = await attempt()
    if (result instanceof Error) {
        // a leftover unix socket file from a killed supervisor refuses connections and can be removed
        if (result.code === 'EADDRINUSE' && process.platform !== 'win32' && !(await connectable(address))) {
            try { unlinkSync(address) } catch {}
            result = await attempt()
        }
    }
    if (result instanceof Error) {
        if (result.code === 'EADDRINUSE' || result.code === 'EEXIST') return undefined   // another supervisor holds it
        throw result
    }
    const held = result
    return { close: () => new Promise<void>(resolve => { try { held.close(() => resolve()) } catch { resolve() } }) }
}

export async function supervise(command = osm('serve'), {
    env = process.env, sleep = undefined as ((ms: number) => Promise<void>) | undefined,
    onServer = (_: ReturnType<typeof Bun.spawn>) => {}, stdout = 'inherit' as any, stderr = 'inherit' as any,
    control = { stopping: false } as Control,
} = {}): Promise<number> {
    let delay = MIN
    // a stop request ends a wait between crashes at once
    const wait = async (ms: number) => {
        if (sleep) return sleep(ms)
        if (control.stopping) return
        await new Promise<void>(resolve => {
            let done = false
            const finish = () => { if (done) return; done = true; clearTimeout(timer); control.wake = undefined; resolve() }
            const timer = setTimeout(finish, ms)
            control.wake = finish
        })
    }
    for (;;) {
        if (control.stopping) return 0
        const started = Date.now()
        const proc = Bun.spawn(command, { cwd: homedir(), env, stdin: 'ignore', stdout, stderr })
        control.proc = proc
        onServer(proc)
        // a signal to the supervisor goes to the server, which stops cleanly and ends us too
        const forward = () => { control.stopping = true; try { proc.kill() } catch {}; control.wake?.() }
        process.on('SIGINT', forward); process.on('SIGTERM', forward)
        const code = await proc.exited
        logServer(`server ${proc.pid} ended with ${proc.signalCode ?? code}${code === RELAUNCH ? ', to start again' : code === 0 || control.stopping ? '' : ', a crash'}`)
        process.off('SIGINT', forward); process.off('SIGTERM', forward)
        if (control.proc === proc) control.proc = undefined
        if (code === 0 || control.stopping) return 0
        if (code === RELAUNCH) { delay = MIN; continue }
        // a long healthy run starts over at one second
        if (Date.now() - started >= UP) delay = MIN
        await wait(delay)
        if (control.stopping) return 0
        delay = Math.min(MAX, delay * 2)
    }
}

export async function daemon() {
    const port = Number(process.env.OSM_PORT) || 7222, home = homedir()
    const control: Control = { stopping: false }
    const stop = () => {
        control.stopping = true
        control.wake?.()
        try { control.proc?.kill() } catch {}
    }
    // during quit-and-reopen the old supervisor still holds the pipe until its server exits; wait for it
    let held: Awaited<ReturnType<typeof listenControl>>
    const deadline = Date.now() + 10_000
    for (;;) {
        held = await listenControl(port, home, stop)
        if (held) break
        try {
            const text = await fetch(`http://127.0.0.1:${port}/health`, { signal: AbortSignal.timeout(400) }).then(r => r.text())
            if (text === 'osmium agent') process.exit(0)   // someone else really runs the server on this port
        } catch {}
        if (Date.now() >= deadline) process.exit(0)
        await Bun.sleep(200)
    }
    let code = 0
    try { code = await supervise(undefined, { control }) }
    finally { await held.close() }
    process.exit(code)
}
