// the demo's computer: just-bash on a filesystem in the page's memory. `bun` runs sealed off from the page (demo-bun.ts)
import type { Bash, IFileSystem } from 'just-bash/browser'
import type { Entry } from '../core/types'
import { files } from './demo-files'

export const HOME = '/demo', PROJECT = `${HOME}/feeds`
const LIMIT = 100_000, SECONDS = 5
type Result = { stdout: string; stderr: string; code: number }

// built apart (build.ts) and fetched at the first use, so the page doesn't wait for it
let loading: Promise<{ bash: Bash; fs: IFileSystem }> | undefined
const load = () => loading ??= (import(['/app', 'bash.js'].join('/')) as Promise<typeof import('just-bash/browser')>).then(({ Bash, InMemoryFs, defineCommand, getCommandNames }) => {
    const fs = new InMemoryFs(Object.fromEntries(Object.entries(files).map(([name, text]) => [`${PROJECT}/${name}`, text])))
    fs.mkdirSync('/tmp')
    const bun = defineCommand('bun', async (args, ctx) => {
        const { stdout, stderr, code } = await sandbox(args, ctx.cwd, !!ctx.env.get('BUN_COLOR'), ctx.signal)
        return { stdout, stderr, exitCode: code }
    })
    // the left out ones need node, or html this page's policy would rewrite
    const commands = getCommandNames().filter(name => !['gzip', 'gunzip', 'zcat', 'html-to-markdown'].includes(name)) as any
    // defenseInDepth patches the page's own globals while a command runs
    return { fs, bash: new Bash({ fs, cwd: PROJECT, env: { HOME }, commands, customCommands: [bun], defenseInDepth: false }) }
}, error => { loading = undefined; throw error })

const put = async (path: string, text: string) => {
    const { fs } = await load()
    await fs.mkdir(path.slice(0, path.lastIndexOf('/')) || '/', { recursive: true })
    await fs.writeFile(path, text)
}

export const disk = {
    read: async (path: string) => (await load()).fs.readFile(path),
    write: put,
    async list(dir: string): Promise<Entry[]> {
        const { fs } = await load()
        return Promise.all((await fs.readdir(dir)).map(async name => {
            const path = `${dir.replace(/\/$/, '')}/${name}`
            return { name, path, isDir: await fs.stat(path).then(stat => stat.isDirectory, () => false) }
        }))
    },
}

// one `bun` command: a frame with an origin of its own and no network, gone when it ends or takes too long
async function sandbox(args: string[], cwd: string, color: boolean, signal?: AbortSignal): Promise<Result> {
    const { fs } = await load()
    const sources: Record<string, string> = {}
    for (const path of fs.getAllPaths()) if (path.startsWith(`${HOME}/`) && (await fs.stat(path).catch(() => null))?.isFile) sources[path] = await fs.readFile(path)
    const writes = new Map<string, string>()
    let stdout = '', stderr = ''
    const code = await new Promise<number>(resolve => {
        const frame = document.createElement('iframe')
        frame.setAttribute('sandbox', 'allow-scripts')
        frame.hidden = true
        frame.src = '/sandbox/'
        const done = (code: number) => {
            clearTimeout(timer)
            removeEventListener('message', hear)
            signal?.removeEventListener('abort', abort)
            frame.remove()
            resolve(code)
        }
        // whatever comes from there is the visitor's or the model's own code talking
        const hear = ({ source, data }: MessageEvent) => {
            if (source !== frame.contentWindow) return
            if (data === 'ready') return frame.contentWindow!.postMessage({ args, cwd, color, files: sources }, '*')
            if (typeof data?.out === 'string' && stdout.length < LIMIT) stdout += data.out
            if (typeof data?.err === 'string' && stderr.length < LIMIT) stderr += data.err
            if (Array.isArray(data?.write)) writes.set(String(data.write[0]), String(data.write[1]))
            if (typeof data?.code === 'number') done(data.code)
        }
        const abort = () => done(130)
        const timer = setTimeout(() => { stderr += `bun: stopped after ${SECONDS} seconds\n`; done(124) }, SECONDS * 1000)
        addEventListener('message', hear)
        signal?.addEventListener('abort', abort)
        if (signal?.aborted) return abort()
        document.body.append(frame)
    })
    for (const [path, text] of writes) await put(path, text).catch(error => { stderr += `bun: ${error.message}\n` })
    return { stdout, stderr, code }
}

// an abort answers at once. the shell itself stops at its next statement
async function exec(command: string, cwd: string, signal?: AbortSignal, env?: Record<string, string>, replaceEnv = false) {
    const { bash } = await load()
    const stopped = { stdout: '', stderr: '', exitCode: 130, env: undefined }
    if (signal?.aborted) return stopped
    let abort = () => {}
    const aborted = new Promise<typeof stopped>(resolve => { abort = () => resolve(stopped) })
    signal?.addEventListener('abort', abort)
    try { return await Promise.race([bash.exec(command, { cwd, signal, env, replaceEnv }), aborted]) }
    finally { signal?.removeEventListener('abort', abort) }
}

export async function run(command: string, cwd: string, signal?: AbortSignal): Promise<Result> {
    const { stdout, stderr, exitCode } = await exec(command, cwd, signal)
    return { stdout, stderr, code: exitCode }
}

// whether bash would ask for another line
async function unfinished(command: string) {
    if (/(\||&&|(?<!\\)(\\\\)*\\)$/.test(command.trimEnd())) return true
    try { (await load()).bash.transform(command) }
    catch (error) { return /got EOF|unexpected EOF|unterminated here-document/.test((error as Error).message) || /(\bthen|\bdo|\belse|\{|\()\s*$/.test(command) }
    return false
}

export function terminal(cwd: string, write: (text: string) => void, exit: () => void): (input: string) => void {
    let line: string[] = [], at = 0, row = 0, cols = 80, more = '', recall = 0, draft = '', closed = false
    let env: Record<string, string> | undefined
    let running: AbortController | undefined
    const history: string[] = [], queue: string[] = []
    const crlf = (text: string) => text.replace(/\r?\n/g, '\r\n')

    // the whole input again, over as many rows as it has wrapped to
    const draw = () => {
        const place = more ? '> ' : `${cwd === HOME || cwd.startsWith(`${HOME}/`) ? `~${cwd.slice(HOME.length)}` : cwd} % `
        const shown = more ? place : `\x1b[34m${place.slice(0, -3)}\x1b[0m % `
        const end = place.length + line.length, to = place.length + at, up = Math.floor(end / cols) - Math.floor(to / cols)
        write(`${row ? `\x1b[${row}A` : ''}\r\x1b[J${shown}${line.join('')}${end % cols ? '' : '\r\n'}${up ? `\x1b[${up}A` : ''}\r${to % cols ? `\x1b[${to % cols}C` : ''}`)
        row = Math.floor(to / cols)
    }
    // the terminal answers this with its width
    const fresh = () => { write('\x1b7\x1b[999C\x1b[6n\x1b8'); draw() }
    const below = (text: string) => { at = line.length; draw(); write(text); row = 0 }
    const set = (text: string) => { line = [...text]; at = line.length }

    // keys wait while this runs
    const busy = (work: (signal: AbortSignal) => Promise<void>) => {
        const stop = running = new AbortController()
        void work(stop.signal).catch(error => { more = ''; write(crlf(`bash: ${error.message}\n`)) }).finally(() => {
            running = undefined
            if (stop.signal.aborted) { more = ''; set(''); row = 0; write('^C\r\n'); fresh() }
            drain()
        })
    }

    const enter = () => {
        const text = line.join(''), command = more + text
        below('\r\n')
        set('')
        if (text.trim() && text !== history.at(-1)) history.push(text)
        recall = history.length
        if (/^\s*exit(\s+\d+)?\s*$/.test(command)) { closed = true; return exit() }
        if (!command.trim()) { more = ''; return fresh() }
        busy(async signal => {
            if (await unfinished(command)) { more = `${command}\n`; return draw() }
            more = ''
            const result = await exec(command, cwd, signal, env ?? { BUN_COLOR: '1' }, !!env)
            if (signal.aborted) return
            if (result.env) env = result.env
            // the tab follows: its client reads this and moves the folder it is in
            if (env?.PWD && env.PWD !== cwd) write(`\x1b]9;9;${cwd = env.PWD}\x07`)
            const out = result.stdout + result.stderr
            write(crlf(out && !/\n$|\x1b\[[\d;]*[A-Za-z]$/.test(out) ? `${out}\n` : out))
            fresh()
        })
    }

    const complete = () => busy(async () => {
        const word = /(?:\\.|[^\s|&;<>()"'=\\])*$/.exec(line.slice(0, at).join(''))![0].replace(/\\(.)/g, '$1')
        const slash = word.lastIndexOf('/') + 1, stem = word.slice(slash)
        const dir = (await load()).fs.resolvePath(cwd, word.slice(0, slash).replace(/^~(?=\/)/, HOME) || '.')
        const found = (await disk.list(dir).catch(() => [])).filter(entry => entry.name.startsWith(stem) && (stem || !entry.name.startsWith('.')))
        if (!found.length) return
        let common = found[0]!.name
        for (const { name } of found) while (!name.startsWith(common)) common = common.slice(0, -1)
        const add = common.slice(stem.length).replace(/[\s"'\\$`&|;<>()*?[\]#!~]/g, '\\$&') + (found.length > 1 ? '' : found[0]!.isDir ? '/' : ' ')
        if (add) { line.splice(at, 0, ...add); at += [...add].length }
        else { const to = at; below(`\r\n${found.map(entry => entry.name + (entry.isDir ? '/' : '')).join('  ')}\r\n`); at = to }
        draw()
    })

    const step = (to: number) => {
        if (to < 0 || to > history.length) return
        if (recall === history.length) draft = line.join('')
        recall = to
        set(history[to] ?? draft)
    }

    // true when the line has to be drawn again
    const press = (key: string): boolean => {
        if (key === '\r') enter()
        else if (key === '\t') complete()
        else if (key === '\x03') { below('^C\r\n'); set(''); more = ''; recall = history.length; fresh() }
        else if (key === '\x04' && !line.length) { closed = true; exit() }
        else if (key === '\x0c') { write('\x1b[H\x1b[2J\x1b[3J'); row = 0; return true }
        else {
            if (key === '\x7f' || key === '\b') { if (at) line.splice(--at, 1) }
            else if (key === '\x04' || key === '\x1b[3~') line.splice(at, 1)
            else if (/^\x1b[[O]D$/.test(key)) at = Math.max(0, at - 1)
            else if (/^\x1b[[O]C$/.test(key)) at = Math.min(line.length, at + 1)
            else if (/^(\x01|\x1b(\[H|OH|\[[17]~))$/.test(key)) at = 0
            else if (/^(\x05|\x1b(\[F|OF|\[[48]~))$/.test(key)) at = line.length
            else if (/^\x1b[[O]A$/.test(key)) step(recall - 1)
            else if (/^\x1b[[O]B$/.test(key)) step(recall + 1)
            else if (key === '\x15') { line.splice(0, at); at = 0 }
            else if (key === '\x0b') line.splice(at)
            else if (key === '\x17') { const kept = [...line.slice(0, at).join('').replace(/\S*\s*$/, '')]; line.splice(0, at, ...kept); at = kept.length }
            else if (key >= ' ') line.splice(at++, 0, key)
            return true
        }
        return false
    }

    const drain = () => {
        let changed = false
        while (queue.length && !running && !closed) changed = press(queue.shift()!) || changed && !running
        if (changed && !running && !closed) draw()
    }

    write('a demo terminal in your browser. try ls, cat feeds.ts or bun test\r\n')
    fresh()
    void load().catch(() => write('\r\ncould not load the shell. reload the page to try again\r\n'))

    return input => {
        const keys: string[] = input.replace(/\r\n|\n/g, '\r').match(/\x1b(\[[\d;?]*[ -/]*[@-~]|O.)?|./gsu) ?? []
        for (let key of keys) {
            const size = /^\x1b\[\d+;(\d+)R$/.exec(key)
            if (size) { cols = +size[1]!; continue }
            if (running && key === '\x03') { queue.length = 0; running.abort(); continue }
            if (key === '\t' && keys.length > 1) key = ' ' // pasted, not asking for a file name
            queue.push(key)
        }
        drain()
    }
}
