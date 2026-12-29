import { Terminal } from '@xterm/xterm'
import { FitAddon } from '@xterm/addon-fit'
import '@xterm/xterm/css/xterm.css'
import './style.css'
import type { Entry, Layout, PastChat, Places, Saved, Settings, ShellMessage, ShellRequest, TermMessage } from '../../types'
import { address as site } from '../../address'
import { coarse } from '../gestures'
import { touch } from './touch'
import { agents, ask, dial, pc } from './pc'
import { usageBars } from './usage-bars'

type Type = Saved['type']
export type Tab = {
    parent?: string // the agent that started this one
    path: string; at: number // tabs stand in the order they were first opened, so one that comes back finds its place
    id: string; type: Type; title: string; cwd: string; el: HTMLElement
    focus(): void; font(size: number): void; close(): void; name?: string; label?: string; model?: string; busy?: boolean; unseen?: boolean
    spec?: string   // the model a brand new chat starts with; a saved chat keeps its own
    load?(): void   // an agent whose page, and so process, has not been started yet
    revive?(): void // a terminal whose server went away
}
const settings: Settings = await ask('/shell.json').then(r => r.json())
const views = document.querySelector<HTMLElement>('#views')!, aside = document.querySelector('aside')!, edge = document.querySelector<HTMLElement>('#edge')!, list = aside.querySelector<HTMLElement>('.list')!, menu = document.querySelector('dialog')!
document.documentElement.style.setProperty('--sidebar-width', `${settings.sidebar.width}px`)
document.documentElement.style.setProperty('--slide-duration', `${settings.sidebar.slideduration}s`)
const usage = usageBars()
aside.append(usage.el)

let tabs: Tab[] = [], current: Tab | undefined, restored = false
let events: WebSocket, places: Places = {}, sent = ''
// the parent a closed subagent is waiting for the server to bring back
let awaiting: { from: string; parent: string } | undefined
let quitting = false
// one id per page load, so a reconnecting socket of the same page can take its window back from a dead one
const pageId = crypto.randomUUID()
const kind = matchMedia('(pointer: coarse)').matches ? 'phone' : 'desk'
const tell = (message: ShellRequest) => { if (events?.readyState === WebSocket.OPEN) events.send(JSON.stringify(message)) }
const size = (type: Type) => settings.sizes[type] ?? settings.size
const parent = (path: string) => path.replace(/[\\/][^\\/]*$/, '') || path
const tilde = (path: string) => path.startsWith(settings.home) ? `~${path.slice(settings.home.length)}` : path

// one dark, same palette as the mac app
const theme = {
    background: '#00000000', scrollbarSliderBackground: '#00000000', scrollbarSliderHoverBackground: '#00000000', scrollbarSliderActiveBackground: '#00000000',
    foreground: '#abb2bf', cursor: '#528bff', selectionBackground: '#3e4451',
    black: '#1e2127', red: '#e06c75', green: '#98c379', yellow: '#d19a66', blue: '#61afef', magenta: '#c678dd', cyan: '#56b6c2', white: '#abb2bf',
    brightBlack: '#5c6370', brightRed: '#e06c75', brightGreen: '#98c379', brightYellow: '#d19a66', brightBlue: '#61afef', brightMagenta: '#c678dd', brightCyan: '#56b6c2', brightWhite: '#ffffff',
}

// webkit's canvas cannot see fonts the user installed, so xterm would size its cells for times and space the letters out.
// without this it measures in the page instead, where the real font is
delete (window as any).OffscreenCanvas

// alt or ctrl with left or right moves by a word. zsh and macos's bash know only the older esc b and esc f for that.
// a full screen program gets the keys as they are, and so does powershell, which knows them
const atPrompt = (term: Terminal) => term.buffer.active.type === 'normal' && settings.home.startsWith('/')
const byWord = (term: Terminal, input: string) => {
    const [, way] = /^\x1b\[1;[35]([CD])$/.exec(input) ?? []
    return way && atPrompt(term) ? way === 'D' ? '\x1bb' : '\x1bf' : input
}

function makeTerm(tab: Tab) {
    const box = document.createElement('div')
    box.className = 'term'
    tab.el.append(box)
    const term = new Terminal({ theme, allowTransparency: true, macOptionIsMeta: true, scrollback: 10_000, fontSize: size('term'), fontFamily: `${JSON.stringify(settings.mono)}, Menlo, Consolas, monospace` })
    const fit = new FitAddon()
    term.loadAddon(fit); term.open(box); phone?.term(tab, term); fit.fit()
    let socket: WebSocket | undefined, pending: ReturnType<typeof setTimeout> | undefined
    let replaying = false, closed = false
    // typing starts before the socket is open, and waits for it
    const send = (message: TermMessage) => {
        const ws = socket, text = JSON.stringify(message)
        if (ws?.readyState === WebSocket.OPEN) ws.send(text)
        else if (ws?.readyState === WebSocket.CONNECTING) ws.addEventListener('open', () => ws.send(text))
    }
    const connect = () => {
        clearTimeout(pending); pending = undefined
        if (closed || quitting || socket) return
        const ws = socket = dial('/term', { id: tab.id, cwd: tab.cwd, cols: String(term.cols), rows: String(term.rows) })
        ws.binaryType = 'arraybuffer'
        let first = true
        ws.onopen = () => { if (ws === socket) send({ size: [term.cols, term.rows] }) }
        ws.onmessage = event => {
            if (ws !== socket) return
            const bytes = new Uint8Array(event.data)
            if (!first) { term.write(bytes); return }
            // the first message is the screen so far: clear ours, and keep xterm's answers to old queries out of the shell
            first = false
            replaying = true
            term.reset()
            term.write(bytes, () => { if (ws === socket) replaying = false })
        }
        // a clean exit closes the tab like the mac app; a lost socket comes back, and the server replays the screen
        ws.onclose = event => {
            if (ws !== socket) return
            socket = undefined
            replaying = false
            if (closed || quitting) return
            if (event.code === 1000) return remove(tab)
            term.write('\r\n\x1b[31mterminal disconnected\x1b[0m\r\n')
            tab.revive = () => { if (!socket && !closed) connect() }
            pending = setTimeout(() => void pc.ready().then(connect), 1000)
        }
    }
    connect()
    term.onData(input => { if (!replaying && !closed) send({ input: byWord(term, phone?.typed(term, input) ?? input) }) })
    // cmd with left or right goes to the end of the line, which xterm leaves out: ctrl a and ctrl e at a prompt, else home and end
    term.attachCustomKeyEventHandler(event => {
        const way = ['ArrowLeft', 'ArrowRight'].indexOf(event.key)
        if (way < 0 || !event.metaKey || event.ctrlKey || event.altKey || event.shiftKey) return true
        event.preventDefault()
        if (event.type === 'keydown') term.input(atPrompt(term) ? '\x01\x05'[way]! : `\x1b${term.modes.applicationCursorKeysMode ? 'O' : '['}${'HF'[way]}`)
        return false
    })
    term.onResize(({ cols, rows }) => send({ size: [cols, rows] }))
    term.parser.registerOscHandler(9, data => {
        if (!data.startsWith('9;')) return false
        tab.cwd = tab.title = tab.path = data.slice(2)
        draw()
        return true
    })
    const observer = new ResizeObserver(() => fit.fit())
    observer.observe(box)
    tab.focus = () => term.focus()
    tab.font = value => { term.options.fontSize = value; fit.fit() }
    tab.close = () => {
        closed = true
        clearTimeout(pending)
        observer.disconnect()
        const ws = socket; socket = undefined
        if (ws) { ws.onclose = null; ws.close() }
        term.dispose()
        void ask(`/term?${new URLSearchParams({ id: tab.id })}`, { method: 'DELETE' })
    }
}

function makeFrame(tab: Tab, src: string, sandbox?: string) {
    const frame = document.createElement('iframe')
    let loaded = false
    frame.addEventListener('load', () => {
        loaded = true
        // our own pages share this origin, so shortcuts keep working while they have focus
        try { listen(frame.contentWindow!); phone?.loaded(tab, frame.contentWindow!) } catch {}
        if (tab === current) focus()
    })
    if (sandbox) frame.setAttribute('sandbox', sandbox)
    frame.src = src.startsWith('/') ? pc.pages + src : src
    tab.el.append(frame)
    // before it loads there is nothing to type into, and focus there would swallow the shell's shortcuts
    tab.focus = () => { if (loaded) frame.contentWindow?.focus() }
    tab.font = value => (frame.contentWindow as any).osmFont?.(value)
    return frame
}

// loading the frame resumes the chat, so a stopped agent waits until its tab is first looked at
function makeAgent(tab: Tab) {
    tab.load = () => {
        tab.load = undefined
        makeFrame(tab, `/agent?${new URLSearchParams({ id: tab.id, cwd: tab.cwd, ...(tab.spec ? { spec: tab.spec } : {}) })}`)
    }
    tab.close = () => void agents({ action: 'stop', name: tab.id })
}

// web tabs show files of this pc. sites are the browser's, but for our own pages, as the homepage's demo has in one
const foreign = (path: string) => /^https?:/i.test(path) && !path.startsWith(`${location.origin}/`)
const gone = (saved: Saved) => saved.type === 'web' && foreign(saved.path) // saved when tabs still showed sites
const browse = (url: string) => window.open(url, '_blank', 'noopener,noreferrer')
// a typed path as a file address, from a folder. ~ is home, and windows has drives and backslashes
function fileURL(path: string, cwd: string) {
    let full = path.replace(/^~(?=$|[\\/])/, settings.home)
    if (!/^([\\/]|[a-z]:)/i.test(full)) full = `${cwd}/${full}`
    if (!settings.home.startsWith('/')) full = full.replaceAll('\\', '/')
    return new URL(`file://${full.replace(/^(?!\/)/, '/').replace(/[%#?\\]/g, encodeURIComponent)}`).href
}
// where the server has a file, and the file at an address
const served = (url: string) => `/local/${new URL(url).pathname.slice(1)}`
const filePath = (url: string) => decodeURIComponent(new URL(url).pathname).replace(/^\/(?=[a-z]:)/i, '')

function makeWeb(tab: Tab, address: string) {
    const note = document.createElement('p')
    tab.el.append(note)
    // focus stays on the tab until the page is clicked, because shortcuts die inside other origins
    tab.el.tabIndex = -1
    const focus = () => tab.el.focus()
    const go = (url: string) => {
        const local = url.startsWith('file:')
        tab.path = url
        tab.title = local ? filePath(url) : url
        if (local) tab.cwd = parent(tab.title) // what the sidebar lists, and new tabs start in
        tab.focus = focus
        if (tab === current) focus()
        draw()
        if (!local) { makeFrame(tab, url); tab.focus = focus; return }
        // a frame cannot carry the hosted page's token to the pc
        if (pc.token) { note.textContent = 'files on your pc open only from its own address.'; return }
        if (/\.(step|stp|stl|glb)$/i.test(tab.title)) { makeFrame(tab, `/model?${new URLSearchParams({ path: tab.title })}`); return }
        // no sandbox around a pdf, which a browser would not show in one. the server shuts in all the rest itself too
        makeFrame(tab, served(url), /\.pdf$/i.test(tab.title) ? undefined : 'allow-scripts allow-forms allow-popups allow-popups-to-escape-sandbox')
        tab.focus = focus
    }
    if (address) { go(address); return }
    // a new tab asks for a file, once
    const bar = document.createElement('form'), input = document.createElement('input')
    bar.className = 'address'
    input.placeholder = 'path'; input.setAttribute('aria-label', 'path'); input.spellcheck = false
    bar.append(input); tab.el.prepend(bar)
    const leave = (url: string) => { browse(url); remove(tab) }
    bar.onsubmit = async event => {
        event.preventDefault()
        const typed = input.value.trim()
        if (!typed) return
        // at once while the browser still counts it as the user's doing, unless it may yet be a file's name
        const web = site(typed)
        if (web && (/^https?:/i.test(typed) || /^(localhost|127\.|\[::1\]|www\.)/i.test(typed))) return leave(web)
        const url = /^file:\/\//i.test(typed) ? typed : fileURL(typed, tab.cwd)
        if (!pc.token && !(await ask(served(url), { method: 'HEAD' })).ok) {
            if (web) return leave(web)
            note.textContent = `no file at ${filePath(url)}`
            return
        }
        if (!bar.isConnected) return
        bar.remove(); note.textContent = ''
        go(url)
    }
    tab.focus = () => input.focus()
}

function add({ type, path, id, parent: from, at, label, name, spec }: Saved & { spec?: string }) {
    const el = document.createElement('section')
    el.className = 'view'
    el.inert = true
    views.append(el)
    const tab: Tab = { id, type, path, at, label, name, spec, parent: from, el, title: path || (type === 'web' ? 'new page' : settings.home), focus() {}, font() {}, close() {},
        cwd: type === 'edit' ? parent(path) : type === 'web' ? current?.cwd ?? settings.home : path || settings.home }
    const after = tabs.findIndex(other => other.at > at)
    tabs.splice(after < 0 ? tabs.length : after, 0, tab)
    if (type === 'term') makeTerm(tab)
    if (type === 'edit') makeFrame(tab, `/edit?${new URLSearchParams({ path })}`)
    if (type === 'agent') makeAgent(tab)
    if (type === 'web') makeWeb(tab, path)
    return tab
}

function open(type: Type, path: string, id: string = crypto.randomUUID(), background = false, from?: string, name?: string, spec?: string) {
    if (type === 'web' && foreign(path)) return void browse(path)
    const existing = tabs.find(tab => tab.id === id)
    // in the background it is an agent that is running again, which must not take the user from their tab
    if (existing) { if (!background) return show(existing); existing.load?.(); (existing.el.querySelector('iframe')?.contentWindow as any)?.osmResume?.(); return draw() }
    const place = places[id]
    const tab = add({ type, path, id, name, parent: from ?? place?.parent, at: place?.at ?? Math.max(Date.now(), (tabs.at(-1)?.at ?? 0) + 1), spec })
    if (background && current) { tab.load?.(); draw() } else show(tab)
    // the agents above and below it come from the server, which knows the closed ones
    if (type === 'agent') tell({ family: id })
}

// a chat opened again brings its family: the agents under it and the parents over it
function reopen(chat: { id: string; cwd: string }) {
    open('agent', chat.cwd, chat.id)
}

// the parents of a tab, folded open so it can be seen
function reveal(tab: Tab) {
    const seen = new Set<string>()
    for (let up: Tab | undefined = tab; up?.type === 'agent' && !seen.has(up.id); up = tabs.find(other => other.id === up!.parent)) {
        seen.add(up.id)
        if (up.parent) closed.delete(up.parent)
    }
    closed.delete(headings[tab.type]) // also when a parent is not open here
}

// a tab asked for by name. a phone's sidebar covers it, and there is no alt key to let go of
function show(tab: Tab) { if (phone) sidebar(false); pick(tab) }

function pick(tab: Tab | undefined, unfold = true) {
    current = tab
    tab?.load?.()
    if (unfold && tab) reveal(tab)
    for (const other of tabs) {
        const active = other === tab
        other.el.classList.toggle('active', active); other.el.inert = !active
        if (other.type === 'agent') activate(other)
    }
    if (tab) { tab.unseen = false; focus() }
    document.title = tab ? `${titled(tab)} · osmium` : 'osmium'
    draw()
    if (shown) void loadList()
}
const activate = (tab: Tab) => (tab.el.querySelector('iframe')?.contentWindow as any)?.osmActive?.(tab === current && !document.hidden)
document.addEventListener('visibilitychange', () => tabs.filter(tab => tab.type === 'agent').forEach(activate))

function remove(tab: Tab) {
    if (tab.type === 'agent') places[tab.id] = { at: tab.at, parent: tab.parent }
    tab.close(); tab.el.remove()
    tabs = tabs.filter(other => other !== tab)
    if (current !== tab) return draw()
    const parent = tab.type === 'agent' ? tab.parent : undefined
    if (!parent) return pick(tabs.at(-1))
    const open = tabs.find(other => other.id === parent)
    if (open) return pick(open)
    if (events?.readyState !== WebSocket.OPEN) return pick(tabs.at(-1))
    // its parent was closed: the server knows where it lives, so it arrives first and then takes focus
    current = undefined
    awaiting = { from: tab.id, parent }
    draw()
    tell({ family: tab.id })
}

window.addEventListener('message', event => {
    if (event.origin !== location.origin) return
    const tab = tabs.find(tab => tab.id === event.data?.agent)
    if (!tab) return
    if (event.data.ready) { phone?.loaded(tab, event.source as Window); return activate(tab) }
    tab.name = event.data.name; tab.label = event.data.title; tab.model = event.data.model; tab.busy = event.data.busy; tab.unseen = event.data.unseen && tab !== current
    if (tab === current) document.title = `${titled(tab)} · osmium`
    draw()
})

// a phone's keyboard covers half of it, so there it comes only for a tap on something to type in
const focus = () => { if (!phone) current?.focus() }

// sidebar
// a heading for each kind of tab, in the sidebar's order
const headings: Record<Type, string> = { term: 'terminals', web: 'web', edit: 'editors', agent: 'agents' }
// collapsed sections and agents, by heading or tab id
const closed = new Set<string>()
const toggle = (key: string) => { if (!closed.delete(key)) closed.add(key); draw() }
const titled = (tab: Tab) => tab.label || (tab.name ? `${tab.name} · ` : '') + tilde(tab.title)
// a model id without its provider and version: vercel/deepseek/deepseek-v4.1-flash is deepseek
const brand = ({ model = '' }: Pick<Tab, 'model'>) => {
    const id = model.split('/').at(-1)!.replace(/^claude-/, '')
    return id === 'default' ? 'claude' : /^[a-z]+(-[a-z]{2,})*?(?=-?[a-z]?\d|\[|$)/i.exec(id)?.[0] ?? id
}
const children = (tab: Tab) => tabs.filter(other => other !== tab && other.parent === tab.id)
const family = (tab: Tab, seen = new Set<string>()): Tab[] => {
    if (seen.has(tab.id)) return []
    seen.add(tab.id)
    return [tab, ...children(tab).flatMap(child => family(child, seen))]
}
// agents whose line ends are roots; a circle in stored parents shows once, from its first tab
const roots = () => {
    const out: Tab[] = [], done = new Set<string>()
    for (const tab of tabs) {
        if (tab.type !== 'agent' || done.has(tab.id)) continue
        const path: Tab[] = [], at = new Map<string, number>()
        let node: Tab | undefined = tab
        while (node && !at.has(node.id) && !done.has(node.id)) {
            at.set(node.id, path.length); path.push(node)
            node = node.parent === node.id ? undefined : tabs.find(other => other.id === node!.parent)
        }
        for (const seen of path) done.add(seen.id)
        if (!node) out.push(path.at(-1)!)
        else if (at.has(node.id)) out.push(path[at.get(node.id)!]!)
    }
    return out
}
// the tabs right under a heading, and all of them from top to bottom
const under = (type: string) => type === 'agent' ? roots() : tabs.filter(tab => tab.type === type)
const ordered = () => Object.keys(headings).flatMap(type => under(type).flatMap(tab => family(tab)))
let shown = false, dismissed = false, listing: { up: string | null; entries: Entry[] } | undefined, past: PastChat[] = []
let renaming: Tab | undefined // the sidebar stays open, and is not redrawn, while a name is being typed
let timer: ReturnType<typeof setTimeout> | undefined
// zsh does not say where it is, so the server looks. powershell's prompt does
async function locate(tab?: Tab) {
    if (tab?.type !== 'term') return
    const dir = await ask(`/cwd?${new URLSearchParams({ id: tab.id, dir: tab.cwd })}`).then(r => r.json())
    if (dir && dir !== tab.cwd) { tab.cwd = tab.title = tab.path = dir; draw() }
}
async function loadList(dir?: string) {
    const tab = current
    if (!dir) await locate(tab)
    if (tab?.type === 'agent') {
        const found = await ask(`/chats?${new URLSearchParams({ cwd: tab.cwd })}`).then(r => r.json())
        if (tab === current) { past = found; listing = undefined }
    } else {
        const found = await ask(`/ls?${new URLSearchParams({ dir: dir ?? tab?.cwd ?? settings.home })}`).then(r => r.json())
        if (tab === current) { listing = found; past = [] }
    }
    draw()
}
// clicked into, the sidebar stays open until a click or a key goes to the tab instead
let pinned = false
const leave = () => { if (!pinned) sidebar(false) }
// a key or the mouse holds on for a moment before it opens, so a quick shortcut neither flashes it nor looks anything up
let opening: ReturnType<typeof setTimeout> | undefined
const soon = (then = () => {}) => { opening ??= setTimeout(() => { sidebar(true, 0); then() }, settings.sidebar.slidedelay * 1000) }
function sidebar(on: boolean, delay = settings.sidebar.slidedelay) {
    clearTimeout(opening); opening = undefined
    if (on === shown || renaming || (dragged && !on)) return
    shown = on; pinned = false
    aside.classList.toggle('visible', on); aside.inert = !on
    phone?.sidebar(on)
    if (!on) edge.classList.remove('wide')
    clearTimeout(timer)
    if (on) timer = setTimeout(() => void loadList(), delay * 1000)
}
// a tab dragged onto another of its kind takes that one's place
let dragged: Tab | undefined
const above = (tab: Tab) => tabs.find(other => other.id === tab.parent)?.id ?? headings[tab.type]
function reorder(tab: Tab, to: Tab) {
    if (tab === to || above(tab) !== above(to)) return
    const times = tabs.map(other => other.at), at = tabs.indexOf(to)
    tabs = tabs.filter(other => other !== tab)
    tabs.splice(at, 0, tab)
    tabs.forEach((other, i) => { other.at = times[i]! })
    const rows = () => [...list.querySelectorAll<HTMLElement>('[data-tab]')], was = new Map(rows().map(row => [row.dataset.tab, row.getBoundingClientRect().top]))
    draw()
    for (const row of rows()) {
        const by = (was.get(row.dataset.tab) ?? NaN) - row.getBoundingClientRect().top
        if (!by) continue
        // one sliding past under the mouse would swap them back
        row.style.pointerEvents = 'none'
        row.animate({ transform: [`translateY(${by}px)`, 'none'] }, { duration: 40, easing: 'ease-out' }).onfinish = () => { row.style.pointerEvents = '' }
    }
}
window.addEventListener('mouseup', event => {
    if (!dragged) return
    dragged = undefined
    if (!event.altKey && !edge.classList.contains('wide')) leave()
}, true)
// the server keeps what this window shows, for when it reloads or is opened again
function save() {
    if (!restored || events.readyState !== WebSocket.OPEN) return
    const layout: Layout = { current: current?.id, folded: [...closed].filter(key => sections.includes(key) || tabs.some(tab => tab.id === key)),
        tabs: tabs.map(({ id, type, path, at, parent, label, name, spec }) => ({ id, type, path, at, parent, label, name, spec })) }
    const message = JSON.stringify({ save: layout } satisfies ShellRequest)
    if (message !== sent) events.send(sent = message)
}
// the models at work, else those done and not looked at yet, else all of them
function mark(speaks: Pick<Tab, 'model' | 'busy' | 'unseen'>[]) {
    const working = speaks.filter(t => t.busy), unseen = speaks.filter(t => t.unseen)
    const loud = working.length ? working : unseen, names = [...new Set((loud.length ? loud : speaks).map(brand))].filter(Boolean).join(' ')
    if (!loud.length && !names) return
    const mark = document.createElement(names ? 'b' : 'i')
    mark.textContent = names; mark.className = working.length ? 'busy' : unseen.length ? 'unseen' : ''
    // rows are redrawn with every piece of a reply, so the breathing picks up where it was
    mark.style.animationDelay = `-${performance.now() % 2200}ms`
    return mark
}
function draw() {
    save()
    phone?.draw()
    if (renaming) return
    const row = (text: string, click: (event: MouseEvent) => void, kind = '') => {
        const button = document.createElement('button'), label = document.createElement('span')
        button.className = `row ${kind}`; label.textContent = text; button.append(label)
        button.onmousedown = event => event.preventDefault() // keep focus, and so held keys, where they are
        button.onclick = click
        return button
    }
    // a collapsible heading and, while it is open, what is under it
    const section = (name: string, rows: () => HTMLElement[]) => {
        const head = row(name, () => toggle(name), 'heading')
        head.setAttribute('aria-expanded', String(!closed.has(name)))
        head.append(chevron())
        return [head, ...(closed.has(name) ? [] : rows())]
    }
    const tabRow = (tab: Tab, depth = 0, seen = new Set<string>()): HTMLElement[] => {
        if (seen.has(tab.id)) return []
        seen.add(tab.id)
        const item = row(titled(tab), event => event.detail === 2 ? rename(tab) : show(tab), tab === current ? 'selected' : '')
        item.title = [tab.name, tab.title].filter(Boolean).join(' · ')
        item.dataset.tab = tab.id
        if (!phone) {
            item.onmousedown = event => { event.preventDefault(); if (event.button === 0) dragged = tab }
            item.onmouseenter = () => { if (dragged) reorder(dragged, tab) }
        }
        const below = children(tab), folded = closed.has(tab.id)
        item.style.marginLeft = `${depth * 16}px`
        if (below.length) {
            const fold = document.createElement('span')
            fold.className = 'fold'; fold.title = folded ? 'show the agents it started' : 'hide the agents it started'
            fold.setAttribute('aria-expanded', String(!folded))
            fold.append(chevron(), folded ? String(family(tab).length - 1) : '')
            fold.onclick = event => { event.stopPropagation(); toggle(tab.id) }
            item.append(fold)
        }
        // a folded agent also speaks for the ones it hides
        item.append(mark(folded ? family(tab) : [tab]) ?? '')
        return [item, ...(folded ? [] : below.flatMap(child => tabRow(child, depth + 1, seen)))]
    }
    const items = Object.entries(headings).flatMap(([type, name]) => under(type).length ? section(name, () => under(type).flatMap(tab => tabRow(tab))) : []), files = listing, elsewhere = phone?.elsewhere() ?? [], chats = past.filter(chat => !elsewhere.some(agent => agent.id === chat.id))
    if (elsewhere.length) items.push(...section('running elsewhere', () => elsewhere.map(agent => {
        const item = row([agent.name, agent.title || tilde(agent.cwd)].filter(Boolean).join(' · '), () => open('agent', agent.cwd, agent.id, false, agent.parentId, agent.name))
        item.append(mark([agent]) ?? '')
        return item
    })))
    if (chats.length) items.push(...section('past chats', () => chats.map(chat => row(chat.name ? `${chat.name} · ${chat.title}` : chat.title, () => reopen(chat)))))
    if (files) items.push(...section('files', () => [
        ...(files.up ? [row('../', () => void loadList(files.up!), 'dim')] : []),
        ...files.entries.map(e => row(e.isDir ? `${e.name}/` : e.name, () => e.isDir ? void loadList(e.path) : open('edit', e.path), e.isDir ? 'dim' : '')),
    ]))
    list.replaceChildren(...items)
}
function rename(tab: Tab) {
    if (renaming) return
    if (current !== tab || !list.querySelector(`[data-tab="${tab.id}"]`)) pick(tab)
    sidebar(true)
    const row = list.querySelector<HTMLElement>(`[data-tab="${tab.id}"]`)!, input = document.createElement('input')
    input.className = 'rename'; input.value = titled(tab); input.setAttribute('aria-label', 'tab name'); input.spellcheck = false
    input.style.marginLeft = row.style.marginLeft
    row.replaceWith(input); renaming = tab
    window.focus(); input.focus(); input.select()
    const before = input.value
    const finish = (save: boolean) => {
        if (!renaming) return
        renaming = undefined
        const label = input.value.trim()
        if (save && label !== before) {
            tab.label = label
            if (tab.type === 'agent') void agents({ action: 'rename', name: tab.id, text: label })
        }
        dismissed = false
        document.title = `${titled(current!)} · osmium`
        draw(); sidebar(false); focus()
    }
    input.onkeydown = event => { if (event.key === 'Enter') finish(true); if (event.key === 'Escape') finish(false) }
    input.onblur = () => finish(true)
}
const sections = [...Object.values(headings), 'running elsewhere', 'past chats', 'files']
const chevron = () => {
    const span = document.createElement('span')
    span.className = 'icon chevron'
    span.innerHTML = '<svg viewBox="0 0 16 16"><path d="m4 6 4 4 4-4"/></svg>'
    return span
}

// new tab menu
const kinds: { type: Type; label: string; key: string }[] = [
    { type: 'term', label: 'terminal', key: 't' }, { type: 'agent', label: 'agent', key: 'a' },
    { type: 'web', label: 'web', key: 'w' }, { type: 'edit', label: 'editor', key: 'e' },
]
const make = (type: Type) => {
    menu.close()
    const cwd = current?.cwd ?? settings.home
    open(type, type === 'web' ? '' : type === 'edit' ? `${cwd}/untitled.txt` : cwd)
}
menu.append(...kinds.map(({ type, label, key }) => {
    const button = document.createElement('button'), hint = document.createElement('kbd')
    hint.textContent = key
    button.append(label, hint); button.onclick = () => make(type)
    return button
}))
menu.onkeydown = event => {
    const buttons = [...menu.querySelectorAll('button')], at = buttons.indexOf(document.activeElement as HTMLButtonElement)
    const offset = event.key === 'ArrowDown' ? 1 : event.key === 'ArrowUp' ? -1 : 0
    if (offset) { event.preventDefault(); buttons[(at + offset + buttons.length) % buttons.length].focus(); return }
    // by position, so it works with alt still held: alt+t t is a new terminal
    const kind = kinds.find(({ key }) => event.code === `Key${key.toUpperCase()}`)
    if (kind && !event.repeat && !event.ctrlKey) { event.preventDefault(); make(kind.type) }
}
menu.onclick = event => { if (event.target === menu) menu.close() } // the backdrop
menu.oncancel = () => setTimeout(focus)
const showMenu = () => { void locate(current); sidebar(false); phone?.rest(); window.focus(); menu.showModal() }
aside.querySelector<HTMLElement>('.new')!.onclick = showMenu

// local pages are shut in their own origin and swallow the keyboard, so the left edge opens the sidebar by mouse too
// while it is open the edge widens to cover the page, since frames also swallow the mouse leaving
edge.onmousemove = event => {
    if (!shown && event.clientX <= 12) soon(() => edge.classList.add('wide'))
    else if (shown && event.clientX > aside.getBoundingClientRect().right) leave()
}
edge.onmouseleave = event => { if (!shown && !event.altKey) sidebar(false) }
aside.onmouseleave = event => { if (event.clientX > 12) leave() }
document.documentElement.onmouseleave = () => { if (edge.classList.contains('wide')) leave() }
aside.onmousedown = () => { if (!phone) { pinned = true; edge.classList.remove('wide') } }

const step = (offset: number) => { const all = ordered(); if (current) pick(all[(all.indexOf(current) + offset + all.length) % all.length]) }
const resize = (type: Type, to: number) => {
    const next = settings.sizes[type] = Math.min(48, Math.max(6, to))
    for (const tab of tabs) if (tab.type === type) tab.font(next)
    return next
}
const bump = (delta: number) => {
    const type = current?.type
    if (!type || type === 'web') return
    void ask('/font', { method: 'POST', body: JSON.stringify({ type, size: resize(type, size(type) + delta) }) })
}
const keys: Record<string, () => void> = {
    KeyT: showMenu, KeyW: () => { if (current) remove(current) },
    KeyR: () => { if (current) rename(current) },
    KeyQ: () => { void ask('/quit', { method: 'POST' }) },
    BracketLeft: () => step(-1), BracketRight: () => step(1), Equal: () => bump(1), Minus: () => bump(-1),
}
const phone = coarse ? touch({ aside, sizes: settings.sizes, tabs: () => tabs, current: () => current, shown: () => shown, renaming: () => !!renaming,
    titled, mark, sidebar, menu: showMenu, step, rename, remove, resize, draw }) : undefined
function listen(target: Window) {
    phone?.watch(target)
    target.addEventListener('keydown', event => {
        if (menu.open || renaming) { if (event.key === 'Alt') event.preventDefault(); return }
        if (pinned && !event.altKey && !['Alt', 'Shift', 'Control', 'Meta'].includes(event.key)) sidebar(false)
        // ctrl+alt is altgr, which types characters. webkitgtk does not count alt as held on its own keydown
        if (!event.altKey && event.key !== 'Alt' || event.ctrlKey) return
        if (event.key === 'Alt') { event.preventDefault(); if (!event.repeat && !dismissed) soon(); return }
        const action = keys[event.code]
        if (!event.code.startsWith('Bracket')) { dismissed = true; sidebar(false) }
        // the agent page handles this itself when focused; forward it when the shell has focus
        if (event.code === 'KeyM' && target === window && current?.type === 'agent' && !event.repeat) {
            event.preventDefault()
            current.focus()
            ;(current.el.querySelector('iframe')?.contentWindow as any)?.osmModels?.()
        }
        if (!action) return
        event.preventDefault(); event.stopImmediatePropagation()
        if (!event.repeat) action()
    }, true)
    target.addEventListener('keyup', event => {
        if (event.key !== 'Alt') return
        event.preventDefault(); dismissed = false; leave()
    }, true)
    target.addEventListener('mousedown', event => { if (pinned && !(target === window && aside.contains(event.target as Node))) sidebar(false) }, true)
    // focus moving between our own frames is not leaving the window. a shut in page tells of a click in it only by taking the focus
    target.addEventListener('blur', () => setTimeout(() => {
        const frame = document.activeElement
        if (!document.hasFocus()) { dismissed = false; sidebar(false) }
        else if (pinned && frame instanceof HTMLIFrameElement && !frame.contentDocument) sidebar(false)
    }))
}
listen(window)
// a local page in its sandbox keeps its keys to itself, so the native windows pass alt's on from there
;(window as any).osmKey = ({ type, ...event }: KeyboardEventInit & { type: string }) => {
    const frame = document.activeElement
    if (frame instanceof HTMLIFrameElement && !frame.contentDocument) window.dispatchEvent(new KeyboardEvent(type, event))
}
aside.inert = true

// the same tabs as last time: running agents reattach, stopped ones resume when picked, terminals start again in their directory
function restore({ folded, tabs: kept, current: at }: Layout, running: string[]) {
    for (const key of folded) closed.add(key)
    for (const saved of kept.filter(saved => !gone(saved))) { const tab = add(saved); if (running.includes(tab.id)) tab.load?.() }
    restored = true
    pick(tabs.find(tab => tab.id === at) ?? tabs.at(-1), false)
    // the server sends anything the cli queued right after this; otherwise start with a terminal
    setTimeout(() => { if (!tabs.length) open('term', settings.home) }, 150)
}

let renew = false
// the window's id survives a reload, and goes with the window
function connect() {
    events = dial('/events', { window: sessionStorage.window ?? '', held: restored ? '1' : '', kind, page: pageId })
    events.onmessage = event => {
        const message: ShellMessage = JSON.parse(event.data)
        if ('quit' in message) {
            // the server is quitting: this window goes with it and does not try to come back
            quitting = true
            events.onclose = null
            events.close()
            // a tab the browser will not close must not have its agents wake them again in a server started after this one
            for (const tab of tabs) if (tab.type === 'agent') tab.el.querySelector('iframe')?.remove()
            window.close()
            phone?.quit()
            return
        }
        if ('restart' in message) { renew = true; return }
        if ('window' in message) {
            // new code came with the new server. text not saved in an editor is worth more than that
            const unsaved = () => tabs.some(tab => tab.type === 'edit' && (tab.el.querySelector('iframe')?.contentWindow as any)?.osmUnsaved?.())
            if (renew && !unsaved()) { location.reload(); return }
            renew = false
            sessionStorage.window = message.window
            places = { ...message.places, ...places }
            if (!restored) return restore(message.layout, message.running)
            // the server is back: tell it what is here, and start new shells where the old ones died
            sent = ''; save()
            for (const tab of tabs) { const revive = tab.revive; tab.revive = undefined; revive?.() }
        } else if ('family' in message) {
            const trigger = tabs.find(tab => tab.id === message.id)
            if (trigger && message.parent) trigger.parent = message.parent
            for (const saved of [...message.above, ...message.family]) if (!gone(saved) && !tabs.some(tab => tab.id === saved.id)) add(saved)
            if (trigger && trigger === current && trigger.type === 'agent') reveal(trigger)
            if (awaiting?.from === message.id) {
                const parent = tabs.find(tab => tab.id === awaiting!.parent)
                awaiting = undefined
                if (!current) pick(parent ?? tabs.at(-1))
            }
            draw()
        } else if ('usage' in message) usage.show(message.usage)
        else open(message.type, message.path, message.id, message.background, message.parent, message.name, message.spec)
    }
    events.onclose = () => {
        if (awaiting) {
            awaiting = undefined
            if (!current) pick(tabs.at(-1))
        }
        phone?.lost()
        if (!quitting) setTimeout(() => void pc.ready().then(connect), 1000)
    }
}
connect()
