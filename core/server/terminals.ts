// the shells behind the terminal tabs: each runs on with no page, and replays its screen to the one that comes back
import { statSync } from 'node:fs'
import { delimiter } from 'node:path'
import { homedir } from 'node:os'
import { bin } from '../paths'
import type { TermMessage } from '../types'
import type { Handler } from './agent/server'
import type { Tabs } from './tabs'

const windows = process.platform === 'win32'

// report the shell's cwd on every prompt (osc 9;9) so the sidebar can list its files
const prompt = "$global:__osm = $function:prompt; function global:prompt { "
    + "[Console]::Write([char]27 + ']9;9;' + $PWD.ProviderPath + [char]7); & $global:__osm }"
const shell = windows
    ? ['powershell.exe', '-NoLogo', '-NoExit', '-Command', prompt]
    : [process.env.SHELL ?? '/bin/sh', '-l']
// the same shell for one command, interactive so that it reads all the startup files a terminal's does
export const shellRun = (command: string) => windows ? ['powershell.exe', '-NoLogo', '-NonInteractive', '-Command', command] : [...shell, '-i', '-c', command]
export const environment = () => {
    const pathKey = Object.keys(process.env).find(k => k.toUpperCase() === 'PATH') ?? 'PATH'
    // an app started from finder has no LANG. not every linux has made en_US
    return { ...(windows ? {} : { LANG: process.platform === 'linux' ? 'C.UTF-8' : 'en_US.UTF-8' }), ...process.env, OSM: '1', TERM: 'xterm-256color', COLORTERM: 'truecolor', [pathKey]: process.env[pathKey] + delimiter + bin }
}

type Sock = { readyState: number; send(data: any): void; close(code?: number, reason?: string): void; data: any }
type Term = {
    id: string
    proc?: ReturnType<typeof Bun.spawn>
    buffer: Uint8Array[]
    kept: number
    clients: Set<Sock>
    ended: boolean
    error?: string
}
const KEEP = 256 * 1024
export const terminals = new Map<string, Term>()

const append = (term: Term, bytes: Uint8Array) => {
    term.buffer.push(bytes); term.kept += bytes.length
    while (term.kept > KEEP) {
        const first = term.buffer[0]!
        if (term.kept - first.length >= KEEP) { term.buffer.shift(); term.kept -= first.length }
        else { term.buffer[0] = first.subarray(term.kept - KEEP); term.kept = KEEP }
    }
}
const replay = (term: Term) => {
    const out = new Uint8Array(term.kept)
    let at = 0
    for (const chunk of term.buffer) { out.set(chunk, at); at += chunk.length }
    return out
}
const closeTerm = (term: Term, code = 1000, reason = 'exit') => {
    if (terminals.get(term.id) === term) terminals.delete(term.id)
    for (const ws of term.clients) { try { ws.close(code, reason) } catch {} }
    term.clients.clear()
}
export const endTerm = (term: Term, code = 1000, reason = 'exit') => {
    if (term.ended) return
    term.ended = true
    term.proc?.kill()
    closeTerm(term, code, reason)
}

const startTerm = (id: string, cwd: string, cols: number, rows: number) => {
    const term: Term = { id, buffer: [], kept: 0, clients: new Set(), ended: false }
    try {
        term.proc = Bun.spawn(shell, {
            // a folder can be deleted while its tab is kept
            cwd: statSync(cwd, { throwIfNoEntry: false })?.isDirectory() ? cwd : homedir(),
            env: environment(),
            terminal: { cols, rows, data(_: unknown, bytes: Uint8Array) {
                if (term.ended) return
                append(term, bytes)
                for (const ws of term.clients) if (ws.readyState === 1) ws.send(bytes)
            } },
        })
        term.proc.exited.then(() => {
            if (term.ended) return
            term.ended = true
            closeTerm(term)
        })
    } catch (error) { term.error = String(error) }
    return term
}

// a terminal with no page and no saved tab has nothing left to come back to
export const pruneTerminals = (saved: Tabs) => {
    for (const term of [...terminals.values()]) if (!term.clients.size && !saved.has(term.id)) endTerm(term)
}

export const termSocket = (saved: Tabs): Handler => ({
    open(ws: any) {
        const { id, cwd, cols, rows } = ws.data
        let running = terminals.get(id)
        if (!running) {
            running = startTerm(id, cwd, cols, rows)
            if (!running.error) terminals.set(id, running)
        }
        ws.data.term = running
        // the replay always comes first, so the page knows where live output starts
        if (running.error) {
            ws.send(new TextEncoder().encode(running.error))
            ws.close(1000, 'exit')
            return
        }
        ws.send(replay(running))
        if (running.ended) { ws.close(1000, 'exit'); return }
        running.clients.add(ws)
    },
    message(ws: any, raw) {
        const { input, size } = JSON.parse(raw.toString()) as TermMessage
        const terminal = ws.data.term?.proc?.terminal
        if (!terminal || terminal.closed) return
        if (input) terminal.write(input)
        if (size) terminal.resize(size[0], size[1])
    },
    close(ws: any) {
        const running: Term | undefined = ws.data.term
        if (!running) return
        running.clients.delete(ws)
        if (!running.clients.size && !running.ended && !saved.has(running.id)) endTerm(running)
    },
})
export const stopAllTerms = (code = 1000, reason = 'exit') => { for (const running of [...terminals.values()]) endTerm(running, code, reason) }
