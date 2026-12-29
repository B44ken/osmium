// the password-protected second port. remote traffic can only reach osmium through here.
import { homedir } from 'node:os'
import {
    COOKIE, LOCAL_COOKIE, PasswordGate, SESSION_MS, authenticate, cookieToken, createDevice, isLocalHost,
    readStore, safeNext, sessionCookie, signInPage, verifyPassword,
} from './password'
import { API } from './hello'
import { SITE } from './name'

export type DoorOptions = {
    port?: number
    target?: string
    home?: string
    gate?: PasswordGate
    touchEvery?: number
    now?: () => number
    hello?: (nonce: string) => string | undefined // proof that this pc holds its name
}

export type Door = {
    server: Bun.Server<any>
    port: number
    url: string
    sync(): void
    close(): Promise<void>
}

export const doorPort = () => (Number(process.env.OSM_PORT) || 7222) + 3
export const defaultTarget = () => `http://127.0.0.1:${Number(process.env.OSM_PORT) || 7222}`

const OPEN = new Set(['/manifest.webmanifest', '/sw.js', '/icon-192.png', '/icon-512.png', '/icon-maskable.png'])
const OWN = {
    'cache-control': 'no-store',
    'x-content-type-options': 'nosniff',
    'referrer-policy': 'no-referrer',
    'content-security-policy': "default-src 'none'; style-src 'unsafe-inline'; form-action 'self'; base-uri 'none'; frame-ancestors 'none'",
}
const HOP = new Set(['connection', 'keep-alive', 'proxy-authenticate', 'proxy-authorization', 'te', 'trailer', 'transfer-encoding', 'upgrade'])
const SESSION_COOKIES = new Set([COOKIE, LOCAL_COOKIE])
const MAX_PAYLOAD = 1 << 28

const html = (body: string, status = 200, extra: Record<string, string> = {}) =>
    new Response(body, { status, headers: { ...OWN, 'content-type': 'text/html; charset=utf-8', ...extra } })
const text = (body: string, status = 200, extra: Record<string, string> = {}) =>
    new Response(body, { status, headers: { ...OWN, 'content-type': 'text/plain; charset=utf-8', ...extra } })

const forwarded = (name: string) => name === 'forwarded' || name.startsWith('forwarded-') || name.startsWith('cf-') || name.startsWith('x-forwarded-')

async function readLimitedBody(request: Request, limit: number): Promise<string | null> {
    const declared = request.headers.get('content-length')
    if (declared !== null) {
        const size = Number(declared)
        if (Number.isFinite(size) && size > limit) return null
    }
    if (!request.body) return ''
    const reader = request.body.getReader()
    const chunks: Uint8Array[] = []
    let total = 0
    for (;;) {
        const { done, value } = await reader.read()
        if (done) break
        total += value.byteLength
        if (total > limit) { void reader.cancel().catch(() => {}); return null }
        chunks.push(value)
    }
    const out = new Uint8Array(total)
    let at = 0
    for (const chunk of chunks) { out.set(chunk, at); at += chunk.byteLength }
    return new TextDecoder().decode(out)
}

export function originAllowed(origin: string, host: string) {
    let url: URL
    try { url = new URL(origin) } catch { return false }
    if (url.origin !== origin) return false
    const local = isLocalHost(host)
    if (url.protocol !== 'https:' && !(local && url.protocol === 'http:')) return false
    try { return url.host === new URL(`${url.protocol}//${host}`).host } catch { return false }
}

function keptCookie(header: string | null) {
    if (!header) return undefined
    const kept: string[] = []
    for (const part of header.split(';')) {
        const at = part.indexOf('=')
        const name = (at < 0 ? part : part.slice(0, at)).trim()
        if (!name || SESSION_COOKIES.has(name)) continue
        kept.push(part.trim())
    }
    return kept.length ? kept.join('; ') : undefined
}

function innerHeaders(request: Request, target: URL, websocket = false) {
    const out = new Headers()
    for (const [name, value] of request.headers) {
        const key = name.toLowerCase()
        if (HOP.has(key) || key === 'host' || key === 'origin' || key === 'cookie' || forwarded(key)) continue
        if (key === 'authorization' && request.headers.get('origin') === SITE) continue // the door's own token
        if (websocket && key.startsWith('sec-websocket-')) continue
        out.append(name, value)
    }
    const cookie = keptCookie(request.headers.get('cookie'))
    if (cookie) out.set('cookie', cookie)
    out.set('host', target.host)
    out.set('origin', target.origin)
    // the door already judged cross-site; the app must not refuse a top-level link to /
    if (out.has('sec-fetch-site')) out.set('sec-fetch-site', 'same-origin')
    return out
}

type WsHandle = { close(code: number, reason: string): void }
type WsData = {
    path: string
    hash?: string
    target: URL
    headers: Record<string, string>
    protocols?: string[]
    inner?: WebSocket
    handle?: WsHandle
    pendingClose?: { code?: number; reason?: string }
    queue: (string | Buffer)[]
    innerOpen: boolean
    closed: boolean
    closing: boolean
}

export function openDoor(options: DoorOptions = {}): Door {
    const home = options.home ?? homedir()
    const target = new URL(options.target ?? defaultTarget())
    const port = options.port ?? doorPort()
    const now = options.now ?? (() => Date.now())
    const touchEvery = options.touchEvery ?? 60_000
    const gate = options.gate ?? new PasswordGate()
    const controllers = new Map<string, Set<AbortController>>()
    const sockets = new Map<string, Set<WsHandle>>()

    const track = <T>(map: Map<string, Set<T>>, hash: string, item: T) => {
        let set = map.get(hash)
        if (!set) map.set(hash, set = new Set())
        set.add(item)
    }
    const untrack = <T>(map: Map<string, Set<T>>, hash: string, item: T) => {
        const set = map.get(hash)
        if (!set) return
        set.delete(item)
        if (!set.size) map.delete(hash)
    }

    async function proxyHttp(request: Request, url: URL, host: string, auth: { device: { hash: string }; token: string } | undefined, cookie: boolean) {
        const hash = auth?.device.hash
        const controller = new AbortController()
        if (hash) track(controllers, hash, controller)
        const hasBody = request.method !== 'GET' && request.method !== 'HEAD'
        let upstream: Response
        try {
            upstream = await fetch(target.origin + url.pathname + url.search, {
                method: request.method,
                headers: innerHeaders(request, target),
                body: hasBody ? request.body : undefined,
                signal: controller.signal,
                redirect: 'manual',
                decompress: false,
            } as RequestInit)
        } catch {
            if (hash) untrack(controllers, hash, controller)
            return controller.signal.aborted ? text('signed out', 401) : text('bad gateway', 502)
        }

        const headers = new Headers()
        for (const [name, value] of upstream.headers) {
            const key = name.toLowerCase()
            if (HOP.has(key) || key === 'set-cookie') continue
            headers.append(name, value)
        }
        const cookies = typeof (upstream.headers as any).getSetCookie === 'function' ? (upstream.headers as any).getSetCookie() as string[] : []
        for (const cookie of cookies) headers.append('set-cookie', cookie)
        // the tunnel in front must never cache anything from the app
        headers.set('cache-control', 'no-store')
        if (auth && cookie) headers.append('set-cookie', sessionCookie(host, auth.token))

        const empty = request.method === 'HEAD' || upstream.body === null || upstream.status === 204 || upstream.status === 304
        if (empty) {
            if (hash) untrack(controllers, hash, controller)
            return new Response(null, { status: upstream.status, statusText: upstream.statusText, headers })
        }

        const reader = upstream.body!.getReader()
        let cleaned = false
        const cleanup = () => {
            if (cleaned) return
            cleaned = true
            controller.signal.removeEventListener('abort', onAbort)
            if (hash) untrack(controllers, hash, controller)
        }
        const onAbort = () => { void reader.cancel().catch(() => {}) }
        controller.signal.addEventListener('abort', onAbort, { once: true })
        const stream = new ReadableStream<Uint8Array>({
            async pull(out) {
                try {
                    const { done, value } = await reader.read()
                    if (done) { cleanup(); out.close(); return }
                    out.enqueue(value)
                } catch (error) { cleanup(); out.error(error) }
            },
            cancel(reason) { void reader.cancel(reason).catch(() => {}); cleanup() },
        })
        return new Response(stream, { status: upstream.status, statusText: upstream.statusText, headers })
    }

    async function fetchHandler(request: Request, server: any): Promise<Response | undefined> {
        const url = new URL(request.url)
        const path = url.pathname
        const host = request.headers.get('host') ?? url.host
        const method = request.method
        const upgrade = request.headers.get('upgrade')?.toLowerCase() === 'websocket'
        const mode = request.headers.get('sec-fetch-mode')
        const dest = request.headers.get('sec-fetch-dest')
        const navigation = method === 'GET' && !upgrade && (mode === 'navigate' || dest === 'document'
            || (mode === null && dest === null && (request.headers.get('accept') ?? '').includes('text/html')))

        // same-origin only, but for the hosted page: no other site may drive the door, including upgrades.
        // the sign-in form posts with Origin: null because our own replies are no-referrer; cross-site is refused below.
        const origin = request.headers.get('origin')
        const site = origin === SITE // it signs in with a token it holds, never with a cookie
        const loginPost = path === '/login' && method === 'POST'
        if (origin !== null && !site && !(loginPost && origin === 'null') && !originAllowed(origin, host)) return text('forbidden', 403)
        if (!site && request.headers.get('sec-fetch-site')?.toLowerCase() === 'cross-site') {
            const topLevel = method === 'GET' && (path === '/' || path === '/login') && (mode === 'navigate' || dest === 'document')
            if (!topLevel) return text('forbidden', 403)
        }
        // `/remote` belongs to the local port alone
        if (path === '/remote') return text('not found', 404)
        if (site && method === 'OPTIONS') return new Response(null, { status: 204, headers: {
            'access-control-allow-methods': 'GET, POST, DELETE', 'access-control-allow-headers': 'authorization, content-type', 'access-control-max-age': '600',
        } })
        // asked before any password is typed: a stale or borrowed address cannot sign this
        if (path === '/hello' && method === 'GET') {
            const nonce = url.searchParams.get('nonce') ?? ''
            const proof = /^[\w-]{1,100}$/.test(nonce) ? options.hello?.(nonce) : undefined
            return proof ? Response.json({ proof, api: API }, { headers: OWN }) : text('not found', 404)
        }

        // a websocket cannot carry headers, so there the token rides as a second subprotocol
        const protocols = (request.headers.get('sec-websocket-protocol') ?? '').split(',').map(s => s.trim()).filter(Boolean)
        const bearer = upgrade ? (protocols[0] === 'osmium' ? protocols[1] : undefined) : /^Bearer (\S+)$/.exec(request.headers.get('authorization') ?? '')?.[1]
        const auth = await authenticate(home, site ? bearer : cookieToken(request.headers.get('cookie'), host), now(), touchEvery)

        if (path === '/login') {
            if (method === 'GET') {
                if (auth) return html('', 303, { location: safeNext(url.searchParams.get('next')) })
                return html(signInPage({ next: safeNext(url.searchParams.get('next')) }))
            }
            if (method === 'POST') {
                const raw = await readLimitedBody(request, 64 * 1024)
                if (raw === null) return text('too large', 413)
                let next = safeNext(url.searchParams.get('next'))
                let password = ''
                const type = request.headers.get('content-type') ?? ''
                if (!type || type.includes('application/x-www-form-urlencoded')) {
                    const form = new URLSearchParams(raw)
                    password = form.get('password') ?? ''
                    if (form.has('next')) next = safeNext(form.get('next'))
                } else return text('unsupported form', 415)
                // the hosted page reads the answer; a browser here is shown it
                const refuse = (error: string, status = 401, extra: Record<string, string> = {}) => site
                    ? Response.json({ error }, { status, headers: { ...OWN, ...extra } })
                    : status === 429 ? text(error, status, extra) : html(signInPage({ next, error }), status)
                const store = readStore(home)
                if (!store.password) return refuse('no password has been set')
                const checkedHash = store.password
                const result = await gate.attempt(() => verifyPassword(checkedHash, password))
                if ('busy' in result) return refuse('too many attempts', 429, { 'retry-after': '1' })
                if (!result.ok) return refuse('wrong password')
                const token = await createDevice(home, now(), checkedHash)
                if (!token) return refuse('wrong password')
                if (site) return Response.json({ token }, { headers: OWN })
                return html('', 303, { location: next, 'set-cookie': sessionCookie(host, token) })
            }
            return text('method not allowed', 405, { allow: 'GET, POST' })
        }

        // the phone job's install files are open to everyone at the door
        if (!OPEN.has(path) && !auth) {
            if (navigation) return html(signInPage({ next: safeNext(url.pathname + url.search) }))
            return text('password required', 401)
        }

        if (upgrade) {
            const headers = Object.fromEntries(innerHeaders(request, target, true))
            const upgraded = server.upgrade(request, {
                data: { path: url.pathname + url.search, hash: auth?.device.hash, target, headers, protocols: site ? [] : protocols, queue: [], innerOpen: false, closed: false, closing: false } as WsData,
                headers: auth && !site ? { 'set-cookie': sessionCookie(host, auth.token) } : undefined,
            })
            return upgraded ? undefined : text('websocket required', 400)
        }

        return proxyHttp(request, url, host, auth, !site)
    }

    const server = Bun.serve({
        hostname: '127.0.0.1',
        port,
        async fetch(request, server) {
            const response = await fetchHandler(request, server)
            // only the hosted page may read what another origin is sent
            if (response && request.headers.get('origin') === SITE) { response.headers.set('access-control-allow-origin', SITE); response.headers.set('access-control-expose-headers', 'x-osmium-version'); response.headers.set('vary', 'origin') }
            return response
        },
        websocket: {
            data: {} as WsData,
            maxPayloadLength: MAX_PAYLOAD,
            perMessageDeflate: false,
            idleTimeout: 60,
            sendPings: true,
            open(ws: any) {
                const data = ws.data as WsData
                // closing while the inner socket is still connecting waits for open, so its close code is kept
                const closeInner = (code?: number, reason?: string) => {
                    const inner = data.inner
                    if (!inner) return
                    if (inner.readyState === 0) { data.pendingClose = { code, reason }; return }
                    if (inner.readyState !== 1) return
                    try {
                        if (code && code !== 1005 && code !== 1006) inner.close(code, reason)
                        else inner.close()
                    } catch { try { inner.close() } catch {} }
                }
                const handle: WsHandle = {
                    close(code, reason) {
                        if (data.closed) return
                        data.closed = true
                        data.closing = true
                        closeInner(code, reason)
                        try { ws.close(code, reason) } catch { try { ws.close() } catch {} }
                        data.queue.length = 0
                        if (data.hash) untrack(sockets, data.hash, handle)
                    },
                }
                data.handle = handle
                if (data.hash) track(sockets, data.hash, handle)
                const targetWs = `${data.target.protocol === 'https:' ? 'wss:' : 'ws:'}//${data.target.host}${data.path}`
                const inner = new WebSocket(targetWs, {
                    headers: data.headers,
                    protocols: data.protocols?.length ? data.protocols : undefined,
                    perMessageDeflate: false,
                } as any)
                data.inner = inner
                const send = (message: string | Buffer) => {
                    if (inner.readyState !== 1) return
                    inner.send(message as any)
                }
                inner.onopen = () => {
                    if (data.closed) {
                        const pending = data.pendingClose
                        data.pendingClose = undefined
                        try {
                            if (pending?.code && pending.code !== 1005 && pending.code !== 1006) inner.close(pending.code, pending.reason)
                            else inner.close()
                        } catch { try { inner.close() } catch {} }
                        return
                    }
                    data.innerOpen = true
                    for (const message of data.queue.splice(0)) send(message)
                }
                inner.onmessage = event => {
                    if (ws.readyState !== 1) return
                    const value = (event as MessageEvent).data
                    if (typeof value === 'string') ws.send(value)
                    else if (value instanceof ArrayBuffer) ws.send(new Uint8Array(value))
                    else if (ArrayBuffer.isView(value)) ws.send(value)
                    else if (value instanceof Blob) void value.arrayBuffer().then(buffer => { if (ws.readyState === 1) ws.send(new Uint8Array(buffer)) })
                }
                inner.onclose = event => {
                    data.innerOpen = false
                    if (data.closed || data.closing) return
                    data.closed = true
                    data.closing = true
                    try { ws.close(event.code, event.reason) } catch { try { ws.close() } catch {} }
                }
                inner.onerror = () => {
                    if (data.innerOpen || data.closed) return
                    data.closed = true
                    data.closing = true
                    try { ws.close(1011, 'app not reachable') } catch {}
                }
            },
            message(ws: any, raw: string | Buffer) {
                const data = ws.data as WsData
                if (data.closed) return
                if (data.innerOpen && data.inner?.readyState === 1) {
                    data.inner.send(raw as any)
                } else data.queue.push(typeof raw === 'string' ? raw : Buffer.from(raw))
            },
            close(ws: any, code: number, reason: string) {
                const data = ws.data as WsData
                if (data.hash && data.handle) untrack(sockets, data.hash, data.handle)
                if (data.closed) return
                data.closed = true
                data.closing = true
                data.pendingClose = { code, reason }
                const inner = data.inner
                if (inner && inner.readyState === 1) {
                    try {
                        if (code && code !== 1005 && code !== 1006) inner.close(code, reason)
                        else inner.close()
                    } catch { try { inner.close() } catch {} }
                }
                data.queue.length = 0
            },
        },
    })

    const clean = (code: number, reason: string) => {
        for (const set of controllers.values()) for (const controller of set) controller.abort()
        controllers.clear()
        for (const set of sockets.values()) for (const handle of set) handle.close(code, reason)
        sockets.clear()
    }

    return {
        server,
        port: server.port!,
        url: `http://127.0.0.1:${server.port}`,
        sync() {
            const store = readStore(home)
            const at = now()
            const valid = new Set((store.devices ?? []).filter(device => at - device.lastUsed <= SESSION_MS).map(device => device.hash))
            for (const hash of [...controllers.keys()]) if (!valid.has(hash)) {
                const set = controllers.get(hash)!
                controllers.delete(hash)
                for (const controller of set) controller.abort()
            }
            for (const hash of [...sockets.keys()]) if (!valid.has(hash)) {
                const set = sockets.get(hash)!
                sockets.delete(hash)
                for (const handle of set) handle.close(4000, 'signed out')
            }
        },
        async close() {
            clean(1001, 'door closed')
            await server.stop(true)
        },
    }
}
