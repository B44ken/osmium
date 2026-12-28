// osm.boratto.ca/demo: the real client on a pretend server, inside this page. nothing here reaches a computer or a model
import './trust'
import type { PC } from '../core/client/shell/pc'
import type { Command, Entry, ModelGroup, Models, PastChat, Row, Saved, Settings, ShellMessage, ShellRequest, State, TermMessage } from '../core/types'
import { files } from './demo-files'

const HOME = '/demo', PROJECT = `${HOME}/feeds`, INSTALL = 'curl -fsSL osm.boratto.ca/install | bash'
const settings: Settings = { home: HOME, mono: 'Menlo', size: 14, sizes: { term: 15, edit: 14, agent: 14 }, sidebar: { width: 250, slidedelay: .12, slideduration: .06 } }
const names: Record<string, string> = { opus: 'Opus 5.6', sonnet: 'Sonnet 5.6', haiku: 'Haiku 5.5' }
const groups: ModelGroup[] = [{ name: 'claude', models: Object.entries(names).map(([id, name]) => ({ spec: `claude/${id}`, name })) }]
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
class Chat {
    rows: Row[] = []
    queued: State['queued'] = []
    sockets = new Set<Socket>()
    viewing = false; unseen = false; loop = false
    working = 0; turns = 0 // turns goes up when they are stopped
    effort = 'low'; used = 0
    constructor(readonly id: string, public name: string, public title = '', public model = 'sonnet', readonly parent?: string, readonly cwd = PROJECT, readonly at = Date.now()) { chats.set(id, this) }
    get state(): State {
        const models: Models = { current: this.model, list: Object.entries(names).map(([value, name]) => ({ value, name })),
            effort: { current: this.effort, list: ['low', 'medium', 'high'].map(value => ({ value, name: value })) } }
        return { id: this.id, name: this.name, title: this.title, cwd: this.cwd, spec: `claude/${this.model}`, rows: this.rows, queued: this.queued,
            buttonState: this.working ? 'thinking' : 'send', ask: null, askq: null, unseen: this.unseen, loop: this.loop, models, plan: [],
            context: this.used ? { used: this.used, size: 100 } : null, commands: [] }
    }
    get saved(): Saved { return { id: this.id, type: 'agent', path: this.cwd, at: this.at, parent: this.parent, name: this.name, label: this.title || undefined, spec: `claude/${this.model}` } }
    show() { const state = JSON.stringify(this.state); for (const socket of this.sockets) socket.say(state) }
    add(kind: Row['kind'], text: string, more: Partial<Row> = {}) {
        const row: Row = { id: crypto.randomUUID(), kind, text, ...more }
        this.rows.push(row)
        this.show()
        return row
    }
    // one turn: pauses between its steps, and ends at the next one when it is stopped
    async turn(steps: (step: { pause(ms: number): Promise<void>; type(text: string): Promise<void> }) => Promise<void>) {
        const turns = this.turns
        const pause = async (ms: number) => { await wait(ms); if (turns !== this.turns) throw stopped }
        this.working++; this.loop = true
        this.show()
        try {
            await steps({ pause, type: async text => {
                const row = this.add('assistant', '')
                for (const word of text.match(/\S+\s*/g)!) { row.text += word; this.show(); await pause(38) }
            } })
        } catch (error) { if (error !== stopped) throw error; return }
        this.working--
        this.used = Math.min(99, this.used + 1)
        if (!this.working && !this.viewing) this.unseen = true
        this.show()
        const next = !this.working && this.queued.shift()
        if (next) this.asked(next.text, next.images)
    }
    asked(text: string, images?: string[]) {
        this.title ||= text.slice(0, 80) || '[image]'
        this.add('user', text, { images })
        void this.turn(async ({ pause, type }) => {
            await pause(500)
            await type(`this is a demo, and no model read that. install osmium: \`${INSTALL}\``)
        })
    }
    hear(command: Command) {
        if (command.t === 'say') {
            if (!command.queue || !this.working) return this.asked(command.text, command.images)
            this.queued.push({ id: crypto.randomUUID(), from: '', text: command.text, images: command.images })
        }
        else if (command.t === 'stop') { this.turns++; this.working = 0 }
        else if (command.t === 'viewing') { this.viewing = command.active; if (this.viewing) this.unseen = false }
        else if (command.t === 'model') this.model = command.value
        else if (command.t === 'switch') this.model = command.spec.split('/').at(-1)!
        else if (command.t === 'effort') this.effort = command.value
        else if (command.t === 'unqueue') this.queued = this.queued.filter(message => message.id !== command.id)
        else return
        this.show()
    }
}
const stopped = Symbol()

const session = (at: URLSearchParams) => new Socket(socket => {
    const id = at.get('id')!
    const chat = chats.get(id) ?? new Chat(id, pool[chats.size % pool.length]!, '', at.get('spec')?.split('/').at(-1), undefined, at.get('cwd') ?? PROJECT)
    chat.sockets.add(socket)
    socket.left = () => { chat.sockets.delete(socket); chat.viewing = false }
    socket.heard = text => chat.hear(JSON.parse(text))
    socket.say(JSON.stringify(chat.state))
})

// the turn a visitor sees. it is a real one, from when the homepage's picture was taken
const ask = 'posts without a date end up on top. have haiku fix the sorting and sonnet write a test for it'
const tasks = ['fix the sorting in feeds.ts so undated posts stop landing on top, then message lark when done.', 'write a test in feeds.test.ts that checks undated posts sort last, then message lark when done.']
const started = "juno is on the sorting fix and luna is on the test. both will message me when they're done."
const news = [
    ['luna: i added the test to feeds.test.ts and it fails because undated posts currently sort first.', "luna added the test, and it fails for now because undated posts still sort first. juno's fix is still to come."],
    ['juno: undated posts now sort last in feeds.ts, and bun test passes (4/4).', 'juno fixed the sorting so undated posts now sort last. juno reports that all four tests pass with bun test.'],
] as const
const work = { juno: ['[Read] feeds.ts', '[Edit] feeds.ts', '[Bash] Run the tests'], luna: ['[Read] feeds.test.ts', '[Edit] feeds.test.ts', '[Bash] Run the new test'] }

const lark = new Chat('lark', 'lark', 'undated posts go last', 'sonnet', undefined, PROJECT, 2)
lark.used = 1
lark.add('user', ask)
const start = (name: 'juno' | 'luna') => {
    const chat = name === 'juno' ? new Chat('juno', 'juno', 'fix the sorting', 'haiku', 'lark', PROJECT, 3) : new Chat('luna', 'luna', 'test for undated posts', 'sonnet', 'lark', PROJECT, 4)
    chat.add('peer', `lark: ${tasks[name === 'juno' ? 0 : 1]}`)
    return chat
}
const done = { juno: 'undated posts now sort last, and all four tests pass. i told lark.', luna: 'the new test is in, and fails until the sorting is fixed. i told lark.' }

function finish() {
    lark.add('tool', `[agent] start claude/haiku: ${tasks[0]}`); lark.add('tool', `[agent] start claude/sonnet: ${tasks[1]}`)
    lark.add('assistant', started)
    for (const [message, reply] of news) { lark.add('peer', message); lark.add('assistant', reply) }
    for (const name of ['juno', 'luna'] as const) {
        const chat = start(name)
        for (const text of work[name]) chat.add('tool', text)
        chat.add('assistant', done[name])
        chat.used = 2; chat.loop = true
    }
    lark.used = 4; lark.loop = true
}

async function play() {
    const helper = async (name: 'juno' | 'luna', pace: number) => {
        const chat = start(name)
        tell({ ...chat.saved, background: true })
        await chat.turn(async ({ pause, type }) => {
            for (const text of work[name]) { await pause(pace); chat.add('tool', text) }
            await pause(pace)
            await type(done[name])
        })
        const [message, reply] = news[name === 'luna' ? 0 : 1]
        if (!chat.rows.some(row => row.text === done[name])) return // it was stopped
        lark.add('peer', message)
        await lark.turn(async ({ pause, type }) => { await pause(600); await type(reply) })
    }
    const helpers: Promise<void>[] = []
    await lark.turn(async ({ pause, type }) => {
        await pause(900)
        lark.add('tool', `[agent] start claude/haiku: ${tasks[0]}`)
        helpers.push(helper('juno', 1900))
        await pause(700)
        lark.add('tool', `[agent] start claude/sonnet: ${tasks[1]}`)
        helpers.push(helper('luna', 800))
        await pause(500)
        await type(started)
    })
    await Promise.all(helpers)
}

// terminals
const screens = new Map<string, string>()
const tests = ['newest post comes first', 'undated posts come last', 'undated posts keep their order', 'reads rss and atom']
const list = (dir: string): Entry[] => dir === HOME ? [{ name: 'feeds', path: PROJECT, isDir: true }]
    : dir === PROJECT ? Object.keys(files).map(name => ({ name, path: `${PROJECT}/${name}`, isDir: false })) : []
function run(line: string, cwd: string) {
    const [command = '', ...rest] = line.trim().split(/\s+/)
    if (!command) return ''
    if (command === 'ls' && !rest.length) return list(cwd).map(entry => entry.name).join('  ')
    if (command === 'pwd') return cwd
    if (command === 'cat' && rest.length) return rest.map(name => cwd === PROJECT && Object.hasOwn(files, name) ? files[name]!.trimEnd() : `cat: ${name}: No such file or directory`).join('\n')
    if (line.trim() === 'bun test' && cwd === PROJECT) return `\nfeeds.test.ts:\n${tests.map(name => `\x1b[32m✓\x1b[0m ${name}`).join('\n')}\n\n\x1b[32m 4 pass\x1b[0m\n 0 fail`
    return `this is a demo, so that does nothing here. it knows ls, cat, pwd and bun test.\nto get the real one: ${INSTALL}`
}
const terminal = (at: URLSearchParams) => new Socket(socket => {
    const id = at.get('id')!, cwd = at.get('cwd') || HOME, prompt = `\x1b[34m${cwd.replace(HOME, '~')}\x1b[0m % `
    const write = (text: string) => { text = text.replace(/\n/g, '\r\n'); screens.set(id, (screens.get(id) ?? '') + text); socket.say(new TextEncoder().encode(text).buffer) }
    let line = ''
    const kept = screens.get(id)
    if (kept) { screens.set(id, ''); write(kept.replace(/\r\n/g, '\n')) }
    else write(`a demo terminal. try ls, cat feeds.ts or bun test\n${prompt}`)
    socket.heard = text => {
        const { input } = JSON.parse(text) as TermMessage
        for (const key of input?.replace(/\x1b(\[[\d;?]*[ -/]*[@-~]|O?.)/g, '') ?? '') {
            if (key === '\r') {
                if (line.trim() === 'exit') return socket.close()
                if (line.trim() === 'clear') { screens.delete(id); write(`\x1b[2J\x1b[3J\x1b[H${prompt}`) }
                else { const out = run(line, cwd); write(`\n${out && `${out}\n`}${prompt}`) }
                line = ''
            }
            else if (key === '\x7f') { if (line) { line = line.slice(0, -1); write('\b \b') } }
            else if (key === '\x03') { line = ''; write(`^C\n${prompt}`) }
            else if (key >= ' ') { line += key; write(key) }
        }
    }
})

// the window
let page: Socket | undefined
const tell = (message: ShellMessage) => page?.say(JSON.stringify(message))
const term: Saved = { id: 'term', type: 'term', path: PROJECT, at: 1 }
// this very page, with osmium in it, with this page in it. each is numbered, because browsers won't nest one address in itself for long
const self: Saved = { id: 'page', type: 'web', path: `${location.origin}/?${(Number(location.search.slice(1)) || 0) + 1}`, at: 2, label: location.host }
// it loads only once its tab is open, or it would never stop
let opened = () => {}
const open = new Promise<void>(resolve => { opened = resolve })
const events = () => new Socket(socket => {
    page = socket
    socket.heard = text => {
        const { save, family } = JSON.parse(text) as ShellRequest
        // with its last tab closed the window is empty, which looks broken here
        if (save && !save.tabs.length) tell({ type: 'term', path: PROJECT, id: crypto.randomUUID() })
        if (save?.tabs.some(tab => tab.id === save.current && tab.type === 'web')) opened()
        const chat = family && chats.get(family)
        if (!chat) return
        const above: Saved[] = []
        for (let up = chat.parent && chats.get(chat.parent); up; up = up.parent && chats.get(up.parent)) above.unshift(up.saved)
        tell({ id: chat.id, parent: chat.parent, above, family: [...chats.values()].filter(other => other.parent === chat.id).map(other => other.saved) })
    }
    tell({ window: 'demo', layout: { current: 'lark', folded: [], tabs: [term, self, ...[...chats.values()].map(chat => chat.saved)] }, places: {}, running: [...chats.keys()] })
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
        case '/models': return { groups }
        case '/ls': return { dir: at('dir'), up: at('dir') === PROJECT ? HOME : null, entries: list(at('dir')) }
        case '/chats': return [...chats.values()].filter(chat => chat.cwd === at('cwd') && chat.rows.length && !chat.sockets.size)
            .map((chat): PastChat => ({ id: chat.id, title: chat.title, cwd: chat.cwd, updated: new Date().toISOString(), name: chat.name }))
        case '/file': {
            const name = at('path').replace(`${PROJECT}/`, '')
            if (init?.method === 'POST') { files[name] = String(init.body); return null }
            return new Response(Object.hasOwn(files, name) ? files[name] : '')
        }
        case '/agents': {
            const { action, name, text } = JSON.parse(String(init?.body)), chat = chats.get(name)
            if (chat && action === 'rename') chat.title = text
            if (chat && action === 'end_loop') chat.loop = false
            chat?.show()
            return {}
        }
        case '/framable': { // this page may show no site but its own (_headers)
            const ok = new URL(JSON.parse(String(init?.body)).url).origin === location.origin
            if (ok) await open
            return { ok }
        }
        case '/quit': sessionStorage.quit = '1'; location.reload(); return null
        case '/usage': return {}
        default: return null
    }
}

const sockets: Record<string, (at: URLSearchParams) => Socket> = { '/events': events, '/session': session, '/term': terminal, '/lsp': languages }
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

// after quitting it comes back finished, like tabs do
const still = matchMedia('(prefers-reduced-motion: reduce)').matches || !!sessionStorage.quit
delete sessionStorage.quit
delete sessionStorage.window
if (still) finish()
await import(['/app', 'shell.js'].join('/')) // built apart, as in pc.ts, and only now that it has something to talk to
// the homepage shows this in place of its picture once there is something to see, and then the turn begins
const seen = () => document.querySelector<HTMLIFrameElement>('.view.active iframe')?.contentDocument?.querySelector('.row')
while (!seen()) await new Promise(requestAnimationFrame)
await new Promise(requestAnimationFrame); await new Promise(requestAnimationFrame)
if (parent !== window) {
    const shown = new Promise<void>(resolve => addEventListener('message', event => { if (event.source === parent && event.data === 'shown') resolve() }))
    parent.postMessage('painted', location.origin)
    if (!still) await shown
}
if (!still) await play()
