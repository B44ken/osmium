// the demo's computer: just-bash on a filesystem in the page's memory
import type { Bash, IFileSystem } from 'just-bash/browser'
import type { Entry } from '../core/types'
import { files } from './demo-files'

export const HOME = '/demo', PROJECT = `${HOME}/feeds`, SOURCE = `${HOME}/osmium`
export const INSTALL = 'curl -fsSL osm.boratto.ca/install | bash'
// what `osm` opens, which demo.ts shows as tabs
export const tabs = { open(_type: 'agent' | 'term' | 'edit', _path: string) {} }

// `osm remote connect NAME` has the homepage open a window on that computer's real osmium. `typed` is the line the visitor
// typed, which must say so itself: a script may be an agent's, and agents type nothing
async function remote([action, name = '']: string[], typed: string, signal?: AbortSignal) {
    if (action !== 'connect' || name && !/^[a-z0-9]{1,30}$/.test(name)) throw new Error(`this needs osmium on your own computer: ${INSTALL}`)
    if (!name) throw new Error('which one? osm remote connect NAME')
    if (!new RegExp(`osm\\s+remote\\s+connect\\s+${name}(?![\\w-])`).test(typed)) throw new Error(`only a person can open this, by typing it in the terminal: osm remote connect ${name}`)
    const { status, ok } = await fetch(`/names/${name}`, { signal })
    if (status === 404) throw new Error(`nobody has the name ${name}`)
    if (!ok) throw new Error(`could not look up ${name}, try again later`)
    if (parent === window) throw new Error(`this page has no windows. it is at ${location.origin}/remote/${name}`)
    if (!signal?.aborted) parent.postMessage({ connect: name }, location.origin)
}

type Result = { stdout: string; stderr: string; code: number }

// built apart (build.ts) and fetched at the first use, so the page doesn't wait for it
let loading: Promise<{ shell(typed?: () => string): Bash; fs: IFileSystem }> | undefined
const load = () => loading ??= Promise.all([import(['/app', 'bash.js'].join('/')) as Promise<typeof import('just-bash/browser')>,
    fetch('/app/source.json').then(r => r.json() as Promise<typeof files>).catch(() => ({})), // the shell works without it too
]).then(([{ Bash, InMemoryFs, defineCommand, getCommandNames }, source]) => {
    const at = (dir: string, files: Record<string, string>) => Object.entries(files).map(([name, text]) => [`${dir}/${name}`, text])
    const fs = new InMemoryFs(Object.fromEntries([...at(PROJECT, files), ...at(SOURCE, source)]))
    fs.mkdirSync('/tmp')
    const osm = (typed: () => string) => defineCommand('osm', async ([type, ...paths], { cwd, signal }) => {
        if (type === 'agent' || type === 'term') tabs.open(type, cwd)
        else if (type === 'edit') for (const path of paths.length ? paths : ['untitled.txt']) tabs.open(type, fs.resolvePath(cwd, path))
        else if (type === 'remote') return remote(paths, typed(), signal).then(() => ({ stdout: '', stderr: '', exitCode: 0 }), error => ({ stdout: '', stderr: `${error.message}\n`, exitCode: 1 }))
        else return { stdout: 'osmium\n  osm term\n  osm edit PATH...\n  osm agent\n  osm remote [on|off|register|connect]\n', stderr: '', exitCode: 0 }
        return { stdout: '', stderr: '', exitCode: 0 }
    })
    // the left out ones need node, or html this page's policy would rewrite
    const commands = getCommandNames().filter(name => !['gzip', 'gunzip', 'zcat', 'html-to-markdown'].includes(name)) as any
    // defenseInDepth patches the page's own globals while a command runs
    return { fs, shell: (typed = () => '') => new Bash({ fs, cwd: PROJECT, env: { HOME }, commands, customCommands: [osm(typed)], defenseInDepth: false }) }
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

// an abort answers at once. the shell itself stops at its next statement
async function exec(bash: Bash, command: string, cwd: string, signal?: AbortSignal, env?: Record<string, string>) {
    const stopped = { stdout: '', stderr: '', exitCode: 130, env: undefined }
    if (signal?.aborted) return stopped
    let abort = () => {}
    const aborted = new Promise<typeof stopped>(resolve => { abort = () => resolve(stopped) })
    signal?.addEventListener('abort', abort)
    try { return await Promise.race([bash.exec(command, { cwd, signal, env, replaceEnv: !!env }), aborted]) }
    finally { signal?.removeEventListener('abort', abort) }
}

export async function run(command: string, cwd: string, signal?: AbortSignal): Promise<Result> {
    const { stdout, stderr, exitCode } = await exec((await load()).shell(), command, cwd, signal)
    return { stdout, stderr, code: exitCode }
}

export function terminal(cwd: string, write: (text: string) => void, exit: () => void): (input: string) => void {
    let line: string[] = [], at = 0, row = 0, cols = 80, recall = 0, draft = '', closed = false
    let env: Record<string, string> | undefined
    let running: AbortController | undefined
    let bash: Bash | undefined, typed = ''
    const history: string[] = [], queue: string[] = []
    const crlf = (text: string) => text.replace(/\r?\n/g, '\r\n')

    // the whole input again, over as many rows as it has wrapped to
    const draw = () => {
        const place = cwd === HOME || cwd.startsWith(`${HOME}/`) ? `~${cwd.slice(HOME.length)}` : cwd
        const end = place.length + 3 + line.length, to = place.length + 3 + at, up = Math.floor(end / cols) - Math.floor(to / cols)
        write(`${row ? `\x1b[${row}A` : ''}\r\x1b[J\x1b[34m${place}\x1b[0m % ${line.join('')}${end % cols ? '' : '\r\n'}${up ? `\x1b[${up}A` : ''}\r${to % cols ? `\x1b[${to % cols}C` : ''}`)
        row = Math.floor(to / cols)
    }
    // the terminal answers this with its width
    const fresh = () => { write('\x1b7\x1b[999C\x1b[6n\x1b8'); draw() }
    const leave = (mark = '') => { at = line.length; draw(); write(`${mark}\r\n`); line = []; at = row = 0; recall = history.length }

    // keys wait while a command runs
    const start = (command: string) => {
        const stop = running = new AbortController()
        typed = command
        void load().then(({ shell }) => exec(bash ??= shell(() => typed), command, cwd, stop.signal, env)).then(result => {
            if (stop.signal.aborted) return
            if (result.env) env = result.env
            // the tab follows: its client reads this and moves the folder it is in
            if (env?.PWD && env.PWD !== cwd) write(`\x1b]9;9;${cwd = env.PWD}\x07`)
            const out = result.stdout + result.stderr
            write(crlf(out && !/\n$|\x1b\[[\d;]*[A-Za-z]$/.test(out) ? `${out}\n` : out))
        }).catch(error => write(crlf(`bash: ${error.message}\n`))).finally(() => {
            running = undefined
            if (stop.signal.aborted) write('^C\r\n')
            fresh()
            drain()
        })
    }

    const enter = () => {
        const command = line.join('')
        if (command.trim() && command !== history.at(-1)) history.push(command)
        leave()
        if (/^\s*exit(\s+\d+)?\s*$/.test(command)) { closed = true; exit() }
        else if (command.trim()) start(command)
        else fresh()
    }

    const step = (to: number) => {
        if (to < 0 || to > history.length) return
        if (recall === history.length) draft = line.join('')
        recall = to
        line = [...history[to] ?? draft]
        at = line.length
    }

    const press = (key: string) => {
        if (key === '\r') return enter()
        if (key === '\x03') { leave('^C'); return fresh() }
        if (key === '\x7f') { if (at) line.splice(--at, 1) }
        else if (/^\x1b[[O]D$/.test(key)) at = Math.max(0, at - 1)
        else if (/^\x1b[[O]C$/.test(key)) at = Math.min(line.length, at + 1)
        else if (key === '\x1bb') at = Array.from(line.slice(0, at).join('').replace(/\S*\s*$/, '')).length
        else if (key === '\x1bf') at += Array.from(/^\s*\S*/.exec(line.slice(at).join(''))![0]).length
        else if (/^\x1b[[O]A$/.test(key)) step(recall - 1)
        else if (/^\x1b[[O]B$/.test(key)) step(recall + 1)
        else if (key >= ' ') line.splice(at++, 0, key)
        draw()
    }

    const drain = () => { while (queue.length && !running && !closed) press(queue.shift()!) }

    write('a demo terminal in your browser. try ls, cat feeds.sh or bash test.sh\r\n')
    fresh()
    void load().catch(() => {})

    return input => {
        const keys: string[] = input.replace(/\r\n|\n/g, '\r').match(/\x1b(\[[\d;?]*[ -/]*[@-~]|O.|[bf])?|./gsu) ?? []
        for (const key of keys) {
            const size = /^\x1b\[\d+;(\d+)R$/.exec(key)
            if (size) cols = +size[1]!
            else if (running && key === '\x03') { queue.length = 0; running.abort() }
            else queue.push(key === '\t' && keys.length > 1 ? ' ' : key) // a pasted tab
        }
        drain()
    }
}
