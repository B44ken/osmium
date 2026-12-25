// passwords, sessions and devices for the remote door. only the hash of each session token is kept.
import { mkdir } from 'node:fs/promises'
import { readFileSync } from 'node:fs'
import { homedir } from 'node:os'
import { dirname, join } from 'node:path'
import { createHash, randomBytes, timingSafeEqual } from 'node:crypto'
import { atomicWrite } from '../agent/web/chats'

export type Device = { hash: string; created: number; lastUsed: number; label: string }
export type Store = { password?: string; token?: string; enabled?: boolean; devices?: Device[]; tunnelPid?: number; tunnelPath?: string }

export const SESSION_DAYS = 90
export const SESSION_MS = SESSION_DAYS * 24 * 60 * 60 * 1000
export const COOKIE = '__Host-osmium'
export const LOCAL_COOKIE = 'osmium_session'
export const MAX_AGE = SESSION_DAYS * 24 * 60 * 60

export const storeFile = (home = homedir()) => join(home, '.osm', 'remote.json')
export const readStore = (home = homedir()): Store => {
    try { return JSON.parse(readFileSync(storeFile(home), 'utf8')) ?? {} } catch { return {} }
}

// inside a change only a missing file counts as empty; a locked or half-written one is retried, then the change is refused
async function readForChange(home: string): Promise<Store> {
    const path = storeFile(home)
    for (let tries = 0; ; tries++) {
        try { return JSON.parse(readFileSync(path, 'utf8')) ?? {} }
        catch (error) {
            if ((error as NodeJS.ErrnoException).code === 'ENOENT') return {}
            if (tries >= 40) throw error
            await Bun.sleep(25)
        }
    }
}

const queues = new Map<string, Promise<unknown>>()
// every change reads the file inside this queue, right before writing, so two changes never overwrite each other
export async function changeStore<T>(home: string, change: (store: Store) => T | Promise<T>): Promise<{ store: Store; result: T }> {
    const path = storeFile(home)
    const work = async () => {
        const store = await readForChange(home)
        const result = await change(store)
        await mkdir(dirname(path), { recursive: true })
        await atomicWrite(path, JSON.stringify(store, null, 2))
        return { store, result }
    }
    const previous = queues.get(path) ?? Promise.resolve()
    const run = previous.then(work, work)
    queues.set(path, run.then(() => {}, () => {}))
    return run
}
export async function updateStore(home: string, change: (store: Store) => void | Promise<void>) {
    return (await changeStore(home, change)).store
}

export function generatePassword() {
    return randomBytes(18).toString('base64url')
}

export async function hashPassword(password: string) {
    if (typeof password !== 'string' || Array.from(password).length < 10) throw new Error('password must be at least 10 characters')
    return Bun.password.hash(password, { algorithm: 'argon2id' })
}

export async function verifyPassword(hash: string, password: string) {
    if (!hash || typeof password !== 'string') return false
    try { return await Bun.password.verify(password, hash) } catch { return false }
}

// a new password signs every device out
export async function setPasswordHash(home: string, hash: string) {
    await changeStore(home, store => { store.password = hash; store.devices = [] })
    return hash
}
export async function setPassword(home: string, password: string) {
    return setPasswordHash(home, await hashPassword(password))
}

export const tokenHash = (token: string) => createHash('sha256').update(token).digest('hex')

export function deviceLabel(ua = '') {
    const os = /iPhone|iPad|iPod/.test(ua) ? 'iPhone' : /Android/.test(ua) ? 'Android' : /Windows/.test(ua) ? 'Windows' : /Mac OS X|Macintosh/.test(ua) ? 'Mac' : /Linux/.test(ua) ? 'Linux' : ''
    const browser = /Edg\//.test(ua) ? 'Edge' : /OPR\//.test(ua) ? 'Opera' : /Firefox\//.test(ua) ? 'Firefox' : /Chrome\//.test(ua) ? 'Chrome' : /Safari\//.test(ua) ? 'Safari' : /curl\//i.test(ua) ? 'curl' : ''
    if (browser && os) return `${browser} on ${os}`
    return browser || os || (ua.trim().slice(0, 32) || 'unknown device')
}

export async function createDevice(home: string, ua?: string, now?: number): Promise<{ token: string; device: Device }>
export async function createDevice(home: string, ua: string | undefined, now: number | undefined, checkedHash: string): Promise<{ token: string; device: Device } | undefined>
export async function createDevice(home: string, ua = '', now = Date.now(), checkedHash?: string) {
    const token = randomBytes(32).toString('base64url')
    const device: Device = { hash: tokenHash(token), created: now, lastUsed: now, label: deviceLabel(ua) }
    const { result } = await changeStore(home, store => {
        if (checkedHash !== undefined && store.password !== checkedHash) return false
        ;(store.devices ??= []).push(device)
        return true
    })
    return result ? { token, device } : undefined
}

export function listDevices(home: string) {
    return [...(readStore(home).devices ?? [])].sort((a, b) => a.created - b.created)
}

export async function revokeDeviceHash(home: string, hash: string) {
    const { result } = await changeStore(home, store => {
        const devices = store.devices ?? []
        const removed = devices.find(device => device.hash === hash)
        if (removed) store.devices = devices.filter(device => device.hash !== hash)
        return removed
    })
    return result
}

export async function revokeDevice(home: string, number: number) {
    const { result } = await changeStore(home, store => {
        if (!Number.isInteger(number) || number < 1) return undefined
        const devices = [...(store.devices ?? [])].sort((a, b) => a.created - b.created)
        const removed = devices[number - 1]
        if (!removed) return undefined
        store.devices = (store.devices ?? []).filter(device => device.hash !== removed.hash)
        return removed
    })
    return result
}

export async function revokeAllDevices(home: string) {
    await changeStore(home, store => { store.devices = [] })
}

export function isLocalHost(host: string) {
    let name = host.trim().toLowerCase()
    if (name.startsWith('[')) name = name.slice(0, name.indexOf(']') + 1)
    else if (name.includes(':') && name.indexOf(':') === name.lastIndexOf(':')) name = name.slice(0, name.indexOf(':'))
    return name === 'localhost' || name === '127.0.0.1' || name === '[::1]' || name === '::1'
}

// __Host- needs Secure, which plain http localhost does not have
export const cookieName = (host: string) => isLocalHost(host) ? LOCAL_COOKIE : COOKIE

export function sessionCookie(host: string, token: string) {
    const parts = [`${cookieName(host)}=${token}`, 'Path=/', 'HttpOnly', 'SameSite=Lax', `Max-Age=${MAX_AGE}`]
    if (!isLocalHost(host)) parts.push('Secure')
    return parts.join('; ')
}

export function cookieToken(header: string | null | undefined, host: string) {
    if (!header) return undefined
    const name = cookieName(host)
    let found: string | undefined
    for (const part of header.split(';')) {
        const at = part.indexOf('=')
        if (at < 0 || part.slice(0, at).trim() !== name) continue
        const value = part.slice(at + 1).trim()
        found = value.startsWith('"') && value.endsWith('"') ? value.slice(1, -1) : value
    }
    return found || undefined
}

// compares every stored hash in constant time, so timing says nothing about which devices exist
export function findDevice(store: Store, token: string, now = Date.now()) {
    if (!token) return undefined
    const wanted = Buffer.from(tokenHash(token), 'hex')
    let found: Device | undefined
    for (const device of store.devices ?? []) {
        const have = Buffer.from(device.hash, 'hex')
        if (have.length === wanted.length && timingSafeEqual(have, wanted)) found = device
    }
    if (!found || now - found.lastUsed > SESSION_MS) return undefined
    return found
}

// reads the store every time, so a revoked device or changed password stops working at once
export async function authenticate(home: string, cookieHeader: string | null | undefined, host: string, now = Date.now(), touchEvery = 60_000) {
    const token = cookieToken(cookieHeader, host)
    if (!token) return undefined
    const store = readStore(home)
    const device = findDevice(store, token, now)
    if (!device) return undefined
    if (now - device.lastUsed >= touchEvery) {
        const touched = await changeStore(home, current => {
            const again = findDevice(current, token, now)
            if (again) again.lastUsed = now
            return again
        })
        if (!touched.result) return undefined
        return { device: touched.result, token, store: touched.store }
    }
    return { device, token, store }
}

export function safeNext(value: unknown): string {
    if (typeof value !== 'string' || !value.startsWith('/') || value.startsWith('//')) return '/'
    if (/[\\\x00-\x1f\x7f]/.test(value)) return '/'
    let url: URL
    try { url = new URL(value, 'https://osmium.invalid') } catch { return '/' }
    if (url.origin !== 'https://osmium.invalid') return '/'
    let decoded = ''
    try { decoded = decodeURIComponent(url.pathname) } catch { return '/' }
    if (decoded.startsWith('//') || decoded.includes('\\')) return '/'
    return url.pathname + url.search + url.hash
}

const escapeHtml = (text: string) => text.replace(/[&<>"']/g, c => ({ '&': '&amp;', '<': '&lt;', '>': '&gt;', '"': '&quot;', "'": '&#39;' })[c]!)

export function signInPage({ next = '/', error = '' }: { next?: string; error?: string } = {}) {
    return `<!doctype html><html lang=en><meta charset=utf-8><meta name=viewport content="width=device-width,initial-scale=1"><meta name=color-scheme content=dark><title>osmium</title><style>
*{box-sizing:border-box}html,body{margin:0;min-height:100%}body{background:#282c34;color:#abb2bf;font:16px/1.5 Inter,system-ui,-apple-system,"Segoe UI",sans-serif;display:grid;place-items:center;padding:16px;min-height:100vh}
form{width:100%;max-width:340px}h1{font-size:15px;font-weight:600;letter-spacing:.04em;text-transform:lowercase;margin:0 0 16px;color:#dcdfe4}
input[type=password]{width:100%;padding:12px 14px;border-radius:10px;border:1px solid #3e4451;background:#1e2127;color:#dcdfe4;font:inherit;font-size:16px;outline:none}
input[type=password]:focus{border-color:#528bff}button{width:100%;margin-top:12px;padding:12px;border:0;border-radius:10px;background:#528bff;color:#fff;font:inherit;font-weight:600;cursor:pointer}
button:hover{background:#61afef}.error{color:#e06c75;font-size:14px;margin:0 0 12px}
</style>
<form method=post action=/login><h1>osmium</h1>${error ? `<p class=error role=alert>${escapeHtml(error)}</p>` : ''}<input type=password name=password autocomplete=current-password required autofocus aria-label=password><input type=hidden name=next value="${escapeHtml(next)}"><button type=submit>unlock</button></form>`
}

// serializes password checks: one at a time, 1s after a wrong one, doubling to 30s after ten in a row.
export class PasswordGate {
    private pending = 0
    private active = false
    private failures = 0
    private tail: Promise<void> = Promise.resolve()
    constructor(private wait: (ms: number) => Promise<void> = ms => Bun.sleep(ms), private unit = 1000) {}

    get waiting() { return Math.max(0, this.pending - 1) }

    async attempt(verify: () => Promise<boolean>): Promise<{ ok: boolean } | { busy: true }> {
        // the queue holds the one being checked plus up to five waiting; a sixth waiter is refused
        if (this.pending >= 6) return { busy: true }
        this.pending++
        let release!: () => void
        const mine = new Promise<void>(resolve => { release = resolve })
        const previous = this.tail
        this.tail = previous.then(() => mine)
        try {
            await previous
            this.active = true
            let ok = false
            try { ok = await verify() } catch { ok = false }
            if (ok) { this.failures = 0; return { ok: true } }
            this.failures++
            const seconds = this.failures > 10 ? Math.min(30, 2 ** (this.failures - 10)) : 1
            await this.wait(this.unit * seconds)
            return { ok: false }
        } finally {
            this.active = false
            this.pending--
            release()
        }
    }
}
