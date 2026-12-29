// osm.boratto.ca/remote/NAME: finds the pc with that name, has it prove it is that pc, signs in, and then is the app
import './trust'
import './pc.css'
import type { PC } from '../core/client/shell/pc'

// what this page and a pc must agree on. the pc has its own copy in core/server/remote/hello.ts: change both together
const API = 2
const helloText = (host: string, nonce: string) => `osmium hello ${host} ${nonce}`
const RETRY = 3000, LOOKUP = 60_000, TIMEOUT = 8000 // ms
const name = location.pathname.split('/')[2]!, stored = `pc ${name}`
type Held = PC & { key?: string } // the name's public key, as the site last gave it
const keep = (change: Partial<Held>) => { localStorage[stored] = JSON.stringify({ ...JSON.parse(localStorage[stored] ?? '{}'), ...change }) }
// the app's bundles find this and reach the pc through it
const pc: Held = (window as any).osmPC = { name, address: '', pages: '/app', ...JSON.parse(localStorage[stored] ?? '{}'), ready }

// in a window of the homepage. what the shell calls to close its window reaches the page around it
const framed = parent !== window
if (framed) {
    document.documentElement.classList.add('glass')
    window.close = () => parent.postMessage('closed', location.origin)
}
// the homepage's windows share one sessionStorage, so each pc's shell gets its own place in it for the window's id
const session = sessionStorage
Object.defineProperty(window, 'sessionStorage', { value: { get window() { return session[stored] }, set window(id) { session[stored] = id } } })

const base64url = (bytes: Uint8Array) => btoa(String.fromCharCode(...bytes)).replaceAll('+', '-').replaceAll('/', '_').replaceAll('=', '')
const bytes = (text: string) => Uint8Array.from(atob(text.replaceAll('-', '+').replaceAll('_', '/')), c => c.charCodeAt(0))

// an address is only believed once whatever is there has signed for it with the name's key
async function prove(address: string) {
    const nonce = base64url(crypto.getRandomValues(new Uint8Array(32)))
    try {
        const reply = await fetch(`${address}/hello?nonce=${nonce}`, { signal: AbortSignal.timeout(TIMEOUT) }).then(r => r.json()) as { proof: string; api: number }
        const key = await crypto.subtle.importKey('raw', bytes(pc.key!), 'Ed25519', false, ['verify'])
        if (await crypto.subtle.verify('Ed25519', key, bytes(reply.proof), new TextEncoder().encode(helloText(new URL(address).host, nonce)))) return reply
    } catch {}
}

let listed = '', looked = -Infinity, lookup = 0
async function look() {
    if (document.hidden || !navigator.onLine || Date.now() - looked < LOOKUP) return
    looked = Date.now()
    try {
        const reply = await fetch(`/names/${name}`, { signal: AbortSignal.timeout(TIMEOUT) })
        lookup = reply.status
        if (!reply.ok) return
        const { key, address } = await reply.json() as { key: string; address: string | null }
        if (key !== pc.key) keep({ key: pc.key = key, address: pc.address = '', token: pc.token = undefined }) // the name is another pc's now
        listed = address ?? ''
    } catch { lookup = 0 }
}

async function find() {
    if (looked < 0) await look() // before a stored address is trusted: the name may have moved
    const known = pc.address ? await prove(pc.address) : undefined
    if (known) return known
    await look()
    const moved = listed && listed !== pc.address ? await prove(listed) : undefined
    if (moved) keep({ address: pc.address = listed })
    return moved
}

let wake = () => {}
const pause = () => new Promise<void>(resolve => { wake = resolve; setTimeout(resolve, RETRY) })
addEventListener('online', () => wake())
document.addEventListener('visibilitychange', () => { if (!document.hidden) wake() })

// waits for the pc to answer. says what stands in the way of using it, if anything does
async function reach(waiting?: () => void) {
    while (true) {
        const hello = await find()
        if (hello) {
            if (hello.api !== API) return 'version'
            if (!pc.token) return 'password'
            const status = await fetch(`${pc.address}/health`, { headers: { authorization: `Bearer ${pc.token}` }, signal: AbortSignal.timeout(TIMEOUT) }).then(r => r.status, () => 0)
            if (status === 200) return
            if (status === 401) { keep({ token: pc.token = undefined }); return 'password' }
        }
        waiting?.()
        await pause()
    }
}

// for the app, before it opens a socket again. a pc that wants the password, or a new page, gets this one loaded again
let trying: Promise<void> | undefined
function ready(): Promise<void> {
    return trying ??= reach().then(state => {
        if (!state) { trying = undefined; return }
        location.reload()
        return new Promise<never>(() => {})
    })
}

const make = <K extends keyof HTMLElementTagNameMap>(tag: K, set: Record<string, unknown> = {}): HTMLElementTagNameMap[K] => Object.assign(document.createElement(tag), set)
const screen = make('main', { id: 'pc' }), title = make('h1', { textContent: "can't reach your pc" }), why = make('p')
const again = make('button', { textContent: 'try now', onclick: () => wake() })
function away(text = lookup >= 400 ? 'names cannot be looked up right now. “osm remote” on your pc shows its direct address.' : 'it may be off, asleep or offline. this page keeps trying.') {
    why.textContent = text
    if (!again.isConnected) screen.replaceChildren(title, why, again)
}
const different = () => screen.replaceChildren(make('h1', { textContent: 'versions differ' }),
    make('p', { textContent: 'this page and the osmium on your pc are different versions. your pc serves a page that matches it:' }),
    make('a', { href: pc.address, textContent: pc.address, target: framed ? '_blank' : '' }))

// resolves once there is a token, or the pc is no longer there to ask
const password = () => new Promise<void>(resolve => {
    const error = make('p', { className: 'error', role: 'alert' }), button = make('button', { textContent: 'unlock' })
    const user = make('input', { name: 'username', autocomplete: 'username', value: name, hidden: true }) // for password managers
    const field = make('input', { type: 'password', name: 'password', autocomplete: 'current-password', required: true, ariaLabel: 'password' })
    const form = make('form')
    form.onsubmit = async event => {
        event.preventDefault()
        button.disabled = true
        try {
            if (!await prove(pc.address)) return resolve() // asked again: the address may have changed hands while the form sat here
            const reply = await fetch(`${pc.address}/login`, { method: 'POST', body: new URLSearchParams({ password: field.value }) })
            const answer = await reply.json() as { token?: string; error?: string }
            if (reply.ok) { keep({ token: pc.token = answer.token }); return resolve() }
            error.textContent = answer.error ?? ''
        } catch { return resolve() }
        button.disabled = false
        field.focus()
    }
    form.append(make('h1', { textContent: 'osmium' }), error, user, field, button)
    screen.replaceChildren(form)
    field.focus()
})

async function start() {
    document.body.append(screen)
    for (let state = await reach(away); state; state = await reach(away)) {
        if (state === 'version') return different()
        await password()
    }
    try { await import(`${pc.pages}/shell.js`) } // built apart, and only now that it has a pc to talk to
    catch (failure) {
        console.error(failure)
        again.onclick = () => location.reload()
        return away('it may be off, asleep or offline.')
    }
    screen.remove()
    // closing the last tab closes the window. a moment later, since closing an agent may bring back the one that started it
    const views = document.querySelector('#views')!, empty = () => !views.childElementCount
    if (framed) new MutationObserver(() => { if (empty()) setTimeout(() => { if (empty()) window.close() }, 500) }).observe(views, { childList: true })
}

if (isSecureContext) void start()
else location.replace(location.href.replace(/^http:/, 'https:'))
