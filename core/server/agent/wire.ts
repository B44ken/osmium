// the line to opencode: json, one message a line, over two named pipes. opencode holds both open itself, so it goes on
// working while no server is there: what it says waits in the pipe, and once that is full it waits too.
// a server that restarts leaves it running, and the next one takes the line over where the last one stopped
import { execFileSync, spawn } from 'node:child_process'
import { closeSync, constants, mkdirSync, openSync, read, readFileSync, readSync, rmSync, write, writeFileSync } from 'node:fs'
import { homedir } from 'node:os'
import { dirname, join } from 'node:path'
import type { Stream } from '@agentclientprotocol/sdk'
import { logServer } from './proto'

type Message = { id?: string | number | null; method?: string; params?: any; result?: any; error?: { message?: string } }
type Process = { pid: number; born: string }
// what the next server needs. asked: what opencode asked and got no answer to yet. prompts: the turns that have not ended, and whose they are
export type KeptWire = Process & { rest: string; asked: Message[]; prompts: [id: string, session: string][] }
type Pipe = { process: Process; exited: Promise<string>; read(on: (bytes: Uint8Array) => void): void; write(text: string): Promise<void>; hold?(): Promise<void>; written?(): Promise<void>; end(): Promise<void> }

const windows = process.platform === 'win32'
export const runFolder = join(homedir(), '.osm/run')
const wait = (ms: number) => new Promise<void>(resolve => setTimeout(resolve, ms))
// a process id is used again after a while, so its start time goes with it
const bornAt = (pid: number) => { try { return execFileSync('ps', ['-o', 'lstart=', '-p', String(pid)], { encoding: 'utf8', stdio: ['ignore', 'pipe', 'ignore'] }).trim() } catch { return '' } }
export const running = ({ pid, born }: Process) => !!born && bornAt(pid) === born
const signal = (pid: number, name: NodeJS.Signals) => { try { process.kill(pid, name) } catch {} }

// one left behind by a server that crashed
export function endStale(at: string) {
    try {
        const old = JSON.parse(readFileSync(`${at}.json`, 'utf8')) as Process
        if (running(old)) { signal(-old.pid, 'SIGKILL'); logServer(`ended opencode ${old.pid}, which the last server left without a word or could not hand on`) }
    } catch {}
    for (const type of ['json', 'in', 'out']) rmSync(`${at}.${type}`, { force: true })
}

function named(command: string[], env: Record<string, string | undefined>, at: string, kept?: Process): Pipe {
    let exited: Promise<string>, process = kept!
    if (kept) exited = (async () => { while (running(kept)) await wait(2000); return 'gone' })()
    else {
        mkdirSync(dirname(at), { recursive: true, mode: 0o700 })
        execFileSync('mkfifo', ['-m', '600', `${at}.in`, `${at}.out`])
        // <> opens each for both ways, so neither ever counts as closed
        const child = spawn('/bin/sh', ['-c', 'at=$0; exec "$@" 0<>"$at.in" 1<>"$at.out"', at, ...command], { detached: true, env, cwd: homedir(), stdio: ['ignore', 'ignore', 'inherit'] })
        exited = new Promise(resolve => { child.once('error', error => resolve(error.message)); child.once('exit', (code, name) => resolve(String(name ?? code))) })
        process = { pid: child.pid ?? 0, born: child.pid ? bornAt(child.pid) : '' }
        writeFileSync(`${at}.json`, JSON.stringify(process))
    }
    const input = openSync(`${at}.in`, 'r+'), output = openSync(`${at}.out`, 'r+'), bytes = Buffer.alloc(1 << 16)
    let holding = false, writes: Promise<void> = Promise.resolve(), stopped: Promise<void> = Promise.resolve()
    const put = (fd: number, data: Uint8Array) => new Promise<void>((resolve, reject) => {
        // in small pieces: one write of more than the pipe holds (8k on a mac) never wakes opencode, which then hears nothing again
        const next = (from: number) => write(fd, data, from, Math.min(4096, data.length - from), null, (error, n) => error ? reject(error) : from + n < data.length ? next(from + n) : resolve())
        next(0)
    })
    // a read waits until something comes. a zero byte, which json never holds, wakes the last one
    const wake = () => put(output, new Uint8Array(1))
    return {
        process, exited,
        read(on) {
            stopped = new Promise(resolve => {
                const next = () => read(output, bytes, 0, bytes.length, null, (error, n) => {
                    if (error) { console.error('could not read from opencode', error); return resolve() }
                    on(new Uint8Array(bytes.subarray(0, n).filter(byte => byte)))
                    if (holding) resolve(); else next()
                })
                next()
            })
        },
        write(text) { return writes = writes.then(() => put(input, Buffer.from(text))) },
        // not waiting for the wake itself: with the pipe full, the read has something to end on and the wake would hang
        async hold() { holding = true; void wake().catch(() => {}); await stopped },
        written: () => writes,
        async end() {
            signal(process.pid, 'SIGTERM')
            const force = setTimeout(() => signal(-process.pid, 'SIGKILL'), 4000)   // under a quit's 8s
            await exited
            clearTimeout(force)
            holding = true
            await wake().then(() => stopped, () => {})
            // while a write waits for opencode to read, closing would hang the whole server. so what it left unread is read here
            let writing = true
            void writes.catch(() => {}).then(() => { writing = false })
            const unread = openSync(`${at}.in`, constants.O_RDONLY | constants.O_NONBLOCK)
            for (await wait(0); writing; await wait(1)) try { readSync(unread, bytes) } catch {}   // empty for now
            closeSync(unread); closeSync(input); closeSync(output)
            for (const type of ['json', 'in', 'out']) rmSync(`${at}.${type}`, { force: true })
        },
    }
}

// windows has no such pipes, so there opencode ends with its server
function plain([file, ...args]: string[], env: Record<string, string | undefined>): Pipe {
    const child = spawn(file!, args, { windowsHide: true, env, stdio: ['pipe', 'pipe', 'inherit'], cwd: homedir() })
    child.stdin!.on('error', () => {})   // a dead opencode is reported by its exit
    const exited = new Promise<string>(resolve => { child.once('error', error => resolve(error.message)); child.once('close', (code, name) => resolve(String(name ?? code))) })
    return {
        process: { pid: child.pid ?? 0, born: '' }, exited,
        read(on) { child.stdout!.on('data', on) },
        write: text => new Promise(resolve => child.stdin!.write(text, () => resolve())),
        async end() {
            child.stdin!.end()
            // opencode ignores a polite kill while it sets itself up on its first run, which takes half a minute
            const ask = setTimeout(() => child.kill(), 3000), force = setTimeout(() => child.kill('SIGKILL'), 4000)
            await exited
            clearTimeout(ask); clearTimeout(force)
        },
    }
}

export function openWire(command: string[], env: Record<string, string | undefined>, at: string, kept?: KeptWire) {
    const pipe = windows ? plain(command, env) : named(command, env, at, kept)
    // every server counts its requests from the start, so each marks its own
    const mark = crypto.randomUUID().slice(0, 8), decoder = new TextDecoder()
    const ids = new Map<string, Message['id']>(), prompts = new Map<string, string>(), asked = new Map<string, Message>()
    // turns begun under the last server
    const late = new Map((kept?.prompts ?? []).map(([id, session]) => [id, { session, ...Promise.withResolvers<any>() }]))
    let begun = false, rest = kept?.rest ?? '', incoming!: ReadableStreamDefaultController<any>
    const take = (message: Message) => {
        if (message.method) { if (message.id != null) asked.set(JSON.stringify(message.id), message) }
        else {
            const id = String(message.id), old = late.get(id)
            if (old) {
                late.delete(id)
                if (message.error) old.reject(new Error(message.error.message ?? 'turn failed')); else old.resolve(message.result)
                return
            }
            if (!ids.has(id)) return
            message = { ...message, id: ids.get(id) }
            ids.delete(id); prompts.delete(id)
        }
        incoming.enqueue(message)
    }
    const hear = (text: string) => {
        const lines = (rest + text).split('\n')
        rest = lines.pop()!
        for (const line of lines) {
            if (!line.trim()) continue
            let message
            try { message = JSON.parse(line) } catch { console.error('not json from opencode:', line.slice(0, 200)); continue }
            take(message)
        }
    }
    const stream = {
        readable: new ReadableStream({ start(controller) { incoming = controller } }),
        writable: new WritableStream({ write(message: Message) {
            if (message.method && message.id != null) {
                const id = `${mark}:${message.id}`
                ids.set(id, message.id)
                if (message.method === 'session/prompt') prompts.set(id, message.params.sessionId)
                message = { ...message, id }
            } else if (!message.method) asked.delete(JSON.stringify(message.id))
            return pipe.write(`${JSON.stringify(message)}\n`)
        } }),
    } as unknown as Stream
    return {
        stream, exited: pipe.exited,
        // the end of a turn that this session began under the last server
        turns: (session: string) => [...late.values()].filter(turn => turn.session === session).map(turn => turn.promise),
        begin() {
            if (begun) return   // two readers would tear what it says apart
            begun = true
            for (const message of kept?.asked ?? []) take(message)
            pipe.read(bytes => hear(decoder.decode(bytes, { stream: true })))
        },
        // stops listening and leaves opencode running. fails where it cannot
        async keep(): Promise<KeptWire> {
            if (!pipe.hold) throw new Error('on windows it ends with its server')
            // anything but a turn is answered at once, and is easier waited for than handed on
            for (const end = Date.now() + 3000; ids.size > prompts.size && Date.now() < end;) await wait(20)
            // one that is stuck may have read half a message, and nobody could go on from there
            const sent = () => Promise.race([pipe.written!(), wait(3000).then(() => { throw new Error('it does not read what it is sent') })])
            await sent()
            await pipe.hold()
            await wait(100)   // what was just read is still on its way to its agent, which may answer
            await sent()
            rest += decoder.decode()
            return { ...pipe.process, rest, asked: [...asked.values()], prompts: [...prompts, ...[...late].map(([id, { session }]): [string, string] => [id, session])] }
        },
        end: () => pipe.end(),
    }
}
