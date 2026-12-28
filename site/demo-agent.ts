// a real model at work in the demo: it runs in the worker (router.js), and its tools run here, on the pretend computer
import type { Row, UsageValues } from '../core/types'
import { HOME, disk, run } from './demo-shell'

export const MODEL = 'vercel/deepseek/deepseek-v4.1-flash', INSTALL = 'curl -fsSL osm.boratto.ca/install | bash'
const STEPS = 20 // requests in one turn
const MOST = 60_000, OUTPUT = 8000 // characters of a chat and of one tool's output. the router takes more, but every step pays for all of it

type Call = { id: string; type: 'function'; function: { name: string; arguments: string } }
export type Message = { role: 'user'; content: string } | { role: 'assistant'; content: string; tool_calls?: Call[] } | { role: 'tool'; content: string; tool_call_id: string }
export type Worker = {
    cwd: string; used: number
    messages: Message[]
    heard: string[] // said to it, and not yet in messages: they join at the next step
    add(kind: Row['kind'], text: string): Row
    show(): void
}

// the visitor's allowance, for the bars in the sidebar and the model picker
export const quota = { usage: {} as UsageValues, tell() {} }
type Quota = { used: number; resets: number }
function setQuota({ used, resets }: Quota) { quota.usage = { 'demo agent quota': { percent: used * 100, resets } }; quota.tell() }
const loadQuota = () => fetch('/demo/quota').then(r => r.json()).then(({ quota }) => { if (quota) setQuota(quota) }).catch(() => {})
void loadQuota()

// makes room in a long chat: old tool output goes first, then the oldest turns. it frees half, so what is left stays the same, and cached, for a while
const size = (messages: Message[]) => JSON.stringify(messages).length
function fit(messages: Message[]) {
    if (size(messages) < MOST && messages.length < 190) return
    for (const message of messages.slice(0, -8)) {
        if (message.role === 'tool' && message.content.length > 200 && size(messages) > MOST / 2) message.content = '(dropped to make room)'
    }
    while (size(messages) > MOST || messages.length > 150) {
        const next = messages.findIndex((message, i) => i && message.role === 'user')
        if (next < 0) return
        messages.splice(0, next)
    }
}

// one request. its words and thoughts show as they come, and so do its calls, which are run after it
async function ask(chat: Worker, signal: AbortSignal) {
    const { messages } = chat
    const response = await fetch('/demo/agent', { method: 'POST', headers: { 'content-type': 'application/json' }, body: JSON.stringify({ messages }), signal })
        .catch(error => { throw signal.aborted ? error : new Error('could not reach the demo agent. try again') })
    if (!response.ok) {
        const { error = 'the demo agent did not answer. try again', quota } = await response.json().catch(() => ({})) as { error?: string; quota?: Quota }
        if (quota) setQuota(quota)
        throw new Error(response.status === 429 && quota ? `${error}. it resets ${new Date(quota.resets).toLocaleString('en-US', { month: 'short', day: 'numeric', hour: 'numeric' })}. your own osmium has no quota: ${INSTALL}` : error)
    }
    const calls: { call: Call; row: Row }[] = []
    let text = '', rest = '', failed = '', done = false, row: Row | undefined
    const piece = (kind: 'assistant' | 'think', more?: string | null) => {
        if (!more || row?.kind !== kind && !more.trim()) return
        if (row?.kind !== kind) row = chat.add(kind, '')
        row.text += more
        if (kind === 'assistant') text += more
        chat.show()
    }
    try {
        for (const reader = response.body!.pipeThrough(new TextDecoderStream()).getReader(); ;) {
            const { value, done: ended } = await reader.read()
            if (ended) break
            const lines = (rest + value).split('\n')
            rest = lines.pop()!
            for (const line of lines) {
                if (!line.startsWith('data:')) continue
                if (line.includes('[DONE]')) { done = true; continue }
                const { error, quota, choices } = JSON.parse(line.slice(5))
                if (quota) setQuota(quota)
                if (error) failed = error // the quota still follows
                const delta = choices?.[0]?.delta
                piece('think', delta?.reasoning)
                piece('assistant', delta?.content)
                for (const { index = 0, id, function: { name, arguments: args } = {} as Partial<Call['function']> } of delta?.tool_calls ?? []) {
                    if (!calls[index]) {
                        row = chat.add('tool', name!)
                        calls[index] = { call: { id, type: 'function', function: { name: name!, arguments: '' } }, row }
                    }
                    calls[index].call.function.arguments += args ?? ''
                }
            }
        }
        if (failed || !done) throw new Error(failed || 'the reply was cut off. try again')
    } catch (error) {
        for (const { row } of calls) row.status = 'failed'
        if (text) messages.push({ role: 'assistant', content: text })
        if (signal.aborted) setTimeout(loadQuota, 5000) // what it had cost by then is not in this reply
        throw error
    }
    if (text || calls.length) messages.push({ role: 'assistant', content: text, ...calls.length ? { tool_calls: calls.map(({ call }) => call) } : {} })
    return calls
}

// what one call did: the model reads `output`, and the row shows `shown` where that says more
type Result = { output: string; shown?: string; failed?: boolean }
const signed = (sign: string, text: string) => text.replace(/\n$/, '').split('\n').map(line => `${sign} ${line}`).join('\n')
async function use(name: string, input: Record<string, string>, chat: Worker, signal: AbortSignal): Promise<Result> {
    const need = (...keys: string[]) => keys.map(key => { if (typeof input[key] !== 'string') throw new Error(`${key} is missing`); return input[key] })
    const place = (path: string) => path.startsWith('/') ? path : path.startsWith('~') ? HOME + path.slice(1) : `${chat.cwd}/${path.replace(/^\.\//, '')}`
    if (name === 'bash') {
        const { stdout, stderr, code } = await run(need('command')[0]!, chat.cwd, signal)
        return { output: [stdout, stderr, code ? `exit code ${code}` : ''].map(part => part.trimEnd()).filter(Boolean).join('\n') || '(no output)', failed: !!code }
    }
    if (name === 'write') {
        const [path, content] = need('path', 'content') as [string, string]
        await disk.write(place(path), content)
        return { output: `wrote ${path}`, shown: `${path}\n${signed('+', content)}` }
    }
    if (name === 'edit') {
        const [path, old, next] = need('path', 'old', 'new') as [string, string, string]
        const parts = old ? (await disk.read(place(path))).split(old) : []
        if (parts.length !== 2) throw new Error(old ? `old occurs ${parts.length - 1} times in ${path}. it must occur exactly once` : 'old is empty')
        await disk.write(place(path), parts.join(next))
        return { output: `edited ${path}`, shown: `${path}\n${signed('-', old)}\n${signed('+', next)}` }
    }
    throw new Error(`there is no tool named ${name}`)
}
const line = (name: string, { command, path }: Record<string, string>) => `[${name}] ${command ?? path ?? ''}`.replace(/\s+/g, ' ').slice(0, 500)
const cut = (text: string) => text.length > OUTPUT ? `${text.slice(0, OUTPUT * .7)}\n(${text.length - OUTPUT} characters left out)\n${text.slice(-OUTPUT * .3)}` : text

// one turn, until it has nothing left to run and nobody has said more
export async function reply(chat: Worker, signal: AbortSignal) {
    const { messages, heard } = chat
    const stopped = new Promise<never>((_, reject) => signal.addEventListener('abort', () => reject(new Error('stopped'))))
    stopped.catch(() => {})
    for (let step = 0; step < STEPS; step++) {
        for (const content of heard.splice(0)) messages.push({ role: 'user', content })
        fit(messages)
        const calls = await ask(chat, signal)
        for (const { call, row } of calls) {
            let result: Result
            try {
                const args = call.function.arguments || '{}'
                call.function.arguments = '{}' // stays so when it was cut off, as a model refuses to read broken json back
                let input
                try { input = JSON.parse(args) } catch { throw new Error('the arguments were cut off. try something shorter') }
                call.function.arguments = args
                row.text = line(call.function.name, input)
                chat.show()
                signal.throwIfAborted()
                result = await Promise.race([use(call.function.name, input, chat, signal), stopped])
            } catch (error) { result = { output: signal.aborted ? 'stopped' : (error as Error).message, failed: true } }
            row.output = cut(result.shown ?? result.output)
            row.status = result.failed ? 'failed' : 'completed'
            messages.push({ role: 'tool', tool_call_id: call.id, content: cut(result.output) }) // also when stopped: a call without its answer is refused
            chat.show()
        }
        chat.used = Math.min(100, Math.ceil(size(messages) / MOST * 100))
        signal.throwIfAborted()
        if (!calls.length && !heard.length) return
    }
    chat.add('note', `stopped after ${STEPS} steps. say something to go on`)
}
