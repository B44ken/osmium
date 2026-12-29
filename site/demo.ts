// osm.boratto.ca/demo: the real client on a pretend server and a pretend computer (demo-shell.ts), inside this page. only the model is elsewhere (demo-agent.ts)
import './trust'
import type { PC } from '../core/client/shell/pc'
import type { Command, PastChat, Row, Saved, Settings, ShellMessage, ShellRequest, State, TermMessage, Update } from '../core/types'
import { MODEL, line, quota, reply, type Message, type Worker } from './demo-agent'
import { HOME, PROJECT, SOURCE, disk, tabs, terminal } from './demo-shell'
import recorded from './demo-chat.json'

const settings: Settings = { home: HOME, mono: 'Menlo', size: 14, sizes: { term: 15, edit: 14, agent: 14 }, sidebar: { width: 250, slidedelay: .12, slideduration: .06 } }
const NAME = 'DeepSeek V4.1 Flash'
const wait = (ms: number) => new Promise<void>(resolve => setTimeout(resolve, ms))

// what the client holds instead of a websocket
class Socket extends EventTarget {
    readyState = 0
    binaryType = ''
    onopen?: (event: Event) => void
    onmessage?: (event: MessageEvent) => void
    onclose?: (event: CloseEvent) => void
    heard = (_: string) => {}
    left = () => {}
    constructor(opened: (socket: Socket) => void) {
        super()
        setTimeout(() => {
            if (this.readyState) return
            this.readyState = 1
            this.fire('open', new Event('open'))
            opened(this)
        })
    }
    private fire(name: 'open' | 'message' | 'close', event: any) { this[`on${name}`]?.(event); this.dispatchEvent(event) }
    send(data: string) { if (this.readyState === 1) this.heard(data) }
    say(data: unknown) { if (this.readyState === 1) this.fire('message', new MessageEvent('message', { data })) }
    close(code = 1000) {
        if (this.readyState === 3) return
        this.readyState = 3
        this.left()
        this.fire('close', new CloseEvent('close', { code }))
    }
}

// agents
const chats = new Map<string, Chat>()
const pool = ['iris', 'milo', 'otto', 'remy', 'cleo', 'hugo', 'vera', 'finn', 'opal', 'wren']
class Chat implements Worker {
    rows: Row[] = []
    queued: State['queued'] = []
    messages: Message[] = []
    heard: string[] = []
    sockets = new Set<Socket>()
    viewing = false; unseen = false
    used = 0; title = ''
    abort?: AbortController // of the turn it is in
    readonly name = pool[chats.size % pool.length]!
    readonly at = Date.now()
    private sent: string[] = []
    private timer?: ReturnType<typeof setTimeout>
    constructor(readonly id: string = crypto.randomUUID(), readonly cwd = PROJECT) { chats.set(id, this) }
    get state(): State {
        return { id: this.id, name: this.name, title: this.title, cwd: this.cwd, spec: MODEL, rows: this.rows, queued: this.queued,
            buttonState: this.abort ? 'thinking' : 'send', ask: null, askq: null, unseen: this.unseen, loop: false, models: { current: MODEL, list: [{ value: MODEL, name: NAME }] }, plan: [],
            context: this.used ? { used: this.used, size: 100 } : null, commands: [] }
    }
    get saved(): Saved { return { id: this.id, type: 'agent', path: this.cwd, at: this.at, name: this.name, spec: MODEL } }
    // text comes in small pieces, so they go out a few at a time, with only the rows that changed
    show() {
        this.timer ??= setTimeout(() => {
            this.timer = undefined
            const { rows, ...rest } = this.state, now = rows.map(row => JSON.stringify(row))
            let from = 0
            while (from < now.length && now[from] === this.sent[from]) from++
            this.sent = now
            const update = JSON.stringify({ ...rest, from, tail: rows.slice(from) } satisfies Update)
            for (const socket of this.sockets) socket.say(update)
        }, 30)
    }
    add(kind: Row['kind'], text: string) {
        const row: Row = { id: crypto.randomUUID(), kind, text }
        this.rows.push(row)
        this.show()
        return row
    }
    private hears(text: string) {
        this.title ||= text.slice(0, 80)
        this.add('user', text)
        this.heard.push(text)
    }
    // one turn at a time. what was queued meanwhile starts the next
    private async deliver() {
        if (this.abort || !this.queued.length) return
        for (const { text } of this.queued.splice(0)) this.hears(text)
        const { signal } = this.abort = new AbortController()
        await reply(this, signal).catch(error => { if (!signal.aborted) this.add('note', error.message) })
        this.abort = undefined
        if (!this.viewing) this.unseen = true
        this.show()
        void this.deliver()
    }
    hear(command: Command) {
        if (command.t === 'say') {
            if (command.images) this.add('note', 'this demo sends no pictures, only text')
            if (!command.text) return
            // said during a turn it joins that turn
            if (this.abort && !this.abort.signal.aborted && !command.queue) return this.hears(command.text)
            this.queued.push({ id: crypto.randomUUID(), from: '', text: command.text })
            void this.deliver()
        }
        else if (command.t === 'stop') this.abort?.abort()
        else if (command.t === 'viewing') { this.viewing = command.active; if (this.viewing) this.unseen = false }
        else if (command.t === 'unqueue') this.queued = this.queued.filter(message => message.id !== command.id)
        else return
        this.show()
    }
    // its tab was closed. it can be opened again from the past chats, and spends nothing until then
    close() { this.sockets.clear(); this.viewing = false; this.queued = []; this.abort?.abort() }
}

// the first chat has a real exchange in it, word for word, which costs nothing until the visitor goes on with it
let first: Chat | undefined, length = 0
function opening() {
    if (first?.rows.length === length) return first // untouched, so there is no need for another
    const chat = first = new Chat(undefined, SOURCE), calls = new Map<string, Row>()
    for (const message of chat.messages = structuredClone(recorded) as Message[]) {
        if (message.role === 'tool') Object.assign(calls.get(message.tool_call_id)!, { output: message.content, status: 'completed' })
        else if (message.content) chat.add(message.role, message.content)
        if (message.role === 'assistant') for (const { id, function: { name, arguments: args } } of message.tool_calls ?? []) calls.set(id, chat.add('tool', line(name, JSON.parse(args))))
    }
    chat.title = 'what is osmium?'
    length = chat.rows.length
    return chat
}

// a tab opened from the about page would start at home, and the project is what there is to see. `osm` means the folder it is in
const placed = new Set<string>()
const folder = (at: URLSearchParams) => { const cwd = at.get('cwd'); return !cwd || cwd === HOME && !placed.has(at.get('id')!) ? PROJECT : cwd }
const session = (at: URLSearchParams) => new Socket(socket => {
    const id = at.get('id')!, chat = chats.get(id) ?? new Chat(id, folder(at))
    chat.sockets.add(socket)
    socket.left = () => { chat.sockets.delete(socket); chat.viewing = false }
    socket.heard = text => chat.hear(JSON.parse(text))
    socket.say(JSON.stringify(chat.state))
})

// a terminal starts once it is looked at, since its shell is a big download (demo-shell.ts)
let looking: string | undefined
const waiting = new Map<string, () => void>()
const terminals = (at: URLSearchParams) => new Socket(socket => {
    const id = at.get('id')!, cwd = folder(at), write = (text: string) => socket.say(new TextEncoder().encode(text).buffer)
    const start = () => {
        write(`\x1b]9;9;${cwd}\x07`) // tells the tab where it is
        const type = terminal(cwd, write, () => socket.close())
        socket.heard = text => { const { input } = JSON.parse(text) as TermMessage; if (input) type(input) }
    }
    if (looking === id) start(); else waiting.set(id, start)
})

// the window
let page: Socket | undefined
const tell = (message: ShellMessage) => page?.say(JSON.stringify(message))
quota.tell = () => tell({ usage: quota.usage })
tabs.open = (type, path) => { const id = crypto.randomUUID(); placed.add(id); tell({ type, path, id }) }
const about: Saved = { id: 'about', type: 'web', path: `${location.origin}/about`, at: 0, label: 'about' }
const term: Saved = { id: 'term', type: 'term', path: PROJECT, at: 1 }
const events = () => new Socket(socket => {
    page = socket
    socket.heard = text => {
        const { save } = JSON.parse(text) as ShellRequest
        if (!save) return
        looking = save.current
        if (looking) { waiting.get(looking)?.(); waiting.delete(looking) }
        if (save.tabs.length) return
        // the last tab was closed, so the first ones come back. `family` adds tabs as they were saved, but shows and loads none
        const chat = opening().saved
        tell({ id: '', above: [], family: [about, term, chat] })
        tell({ type: about.type, path: about.path, id: about.id })
        tell({ ...chat, background: true })
    }
    const chat = opening().saved
    tell({ window: 'demo', layout: { current: about.id, folded: [], tabs: [about, term, chat] }, places: {}, running: [chat.id] })
    quota.tell()
})

// answers the editor's language client, so it doesn't wait for one
const languages = () => new Socket(socket => {
    socket.heard = text => {
        const { id, method } = JSON.parse(text) as { id?: number; method: string }
        if (id !== undefined) socket.say(JSON.stringify({ jsonrpc: '2.0', id, result: method === 'initialize' ? { capabilities: {} } : null }))
    }
})

async function answer(path: string, init?: RequestInit): Promise<unknown> {
    const url = new URL(path, location.origin), at = (key: string) => url.searchParams.get(key) ?? ''
    switch (url.pathname) {
        case '/shell.json': case '/settings': return settings
        case '/edit.json': return { mono: settings.mono, sans: 'Inter', size: settings.sizes.edit }
        case '/models': return { groups: [{ name: 'vercel', models: [{ spec: MODEL, name: NAME }] }] }
        case '/ls': return { dir: at('dir'), up: at('dir') === HOME ? null : at('dir').replace(/\/[^/]*$/, '') || '/', entries: await disk.list(at('dir')).catch(() => []) }
        case '/chats': return [...chats.values()].filter(chat => chat.rows.length && !chat.sockets.size)
            .map((chat): PastChat => ({ id: chat.id, title: chat.title, cwd: chat.cwd, updated: new Date().toISOString(), name: chat.name }))
        case '/file': {
            if (init?.method === 'POST') { await disk.write(at('path'), String(init.body)); return null }
            return new Response(await disk.read(at('path')).catch(() => '')) // a new file is empty
        }
        case '/agents': { // a tab was closed or got a new name
            const { action, name, text } = JSON.parse(String(init?.body)), chat = chats.get(name)
            if (action === 'list') return { agents: [] }
            if (action === 'stop') chat?.close()
            if (action === 'rename' && chat) { chat.title = text; chat.show() }
            return {}
        }
        case '/framable': return { ok: new RegExp(`^${location.origin}/(?!remote/)`).test(new URL(JSON.parse(String(init?.body)).url).href) } // no other site (_headers), and nothing that asks for a password
        case '/quit': location.reload(); return null
        default: return null
    }
}

const sockets: Record<string, (at: URLSearchParams) => Socket> = { '/events': events, '/session': session, '/term': terminals, '/lsp': languages }
const pc: PC = {
    name: '', address: location.origin, pages: '/demo', token: 'demo', ready: () => wait(0),
    fetch: async (path, init) => { const found = await answer(path, init); return found instanceof Response ? found : Response.json(found) },
    socket: (path, params) => sockets[path]!(new URLSearchParams(params)) as unknown as WebSocket,
}
;(window as any).osmPC = pc

// tab leaves the terminal and the editor, which keep it for themselves in the app: this one sits in a page
const leave = (target: Window) => target.addEventListener('keydown', event => {
    if (event.key === 'Tab' && (event.target as Element).closest?.('.term, .cm-editor')) event.stopImmediatePropagation()
}, true)
leave(window)
document.addEventListener('load', event => { if (event.target instanceof HTMLIFrameElement) try { leave(event.target.contentWindow!) } catch {} }, true)

// the page around this one doesn't scroll to what gets the focus, and gives it only once this is on show (index.html)
const focus = HTMLElement.prototype.focus
HTMLElement.prototype.focus = function (options) { if (!frameElement?.closest('[inert]')) focus.call(this, { preventScroll: true, ...options }) }

await import(['/app', 'shell.js'].join('/')) // built apart, as in pc.ts, and only now that it has something to talk to
// the homepage shows this in place of its text once that text is here too
const seen = () => document.querySelector<HTMLIFrameElement>('.view.active iframe')?.contentDocument?.querySelector('.about')
while (!seen()) await new Promise(requestAnimationFrame)
await new Promise(requestAnimationFrame); await new Promise(requestAnimationFrame)
if (parent !== window) parent.postMessage('painted', location.origin)
