import { expect, test } from 'bun:test'
import { mkdtempSync, rmSync } from 'node:fs'
import { connect as tcp } from 'node:net'
import { tmpdir } from 'node:os'
import { join } from 'node:path'
import { openDoor } from './door'
import {
    PasswordGate, authenticate, cookieName, createDevice, hashPassword, readStore, revokeDevice, sessionCookie,
    setPassword, setPasswordHash, verifyPassword,
} from './password'

const home = () => mkdtempSync(join(tmpdir(), 'osmium-door-'))
const cleanup = (dir: string) => rmSync(dir, { recursive: true, force: true })
const REMOTE = 'osmium.example.com'
const ORIGIN = 'https://osmium.example.com'
const UA = 'Mozilla/5.0 (X11; Linux x86_64) AppleWebKit/537.36 Chrome/130.0 Safari/537.36'

type Hit = { method: string; path: string; headers: Record<string, string>; body?: string }
type TargetState = { hits: Hit[]; slow: boolean; lastClose?: { code: number; reason: string }; opened: number }

function startTarget() {
    const state: TargetState = { hits: [], slow: false, opened: 0 }
    const server = Bun.serve({
        hostname: '127.0.0.1', port: 0,
        async fetch(request, server) {
            const url = new URL(request.url)
            const path = url.pathname + url.search
            const headers = Object.fromEntries(request.headers.entries())
            const upgrade = request.headers.get('upgrade')?.toLowerCase() === 'websocket'
            if (upgrade && url.pathname.startsWith('/ws')) {
                state.hits.push({ method: request.method, path, headers })
                if (url.pathname === '/ws-slow') await Bun.sleep(180)
                if (server.upgrade(request, { data: { host: headers.host, origin: headers.origin, cookie: headers.cookie } as any })) return
                return new Response('upgrade failed', { status: 400 })
            }
            if (url.pathname === '/stream') {
                state.hits.push({ method: request.method, path, headers })
                const stream = new ReadableStream({
                    async start(controller) {
                        controller.enqueue(new TextEncoder().encode('one'))
                        await Bun.sleep(200)
                        controller.enqueue(new TextEncoder().encode('two'))
                        controller.close()
                    },
                })
                return new Response(stream, { headers: { 'content-type': 'text/plain' } })
            }
            if (url.pathname === '/cached') {
                state.hits.push({ method: request.method, path, headers })
                return new Response('cached', { headers: { 'cache-control': 'public, max-age=3600' } })
            }
            if (url.pathname === '/redirect') {
                state.hits.push({ method: request.method, path, headers })
                return new Response(null, { status: 302, headers: { location: '/moved' } })
            }
            if (url.pathname === '/echo') {
                const body = await request.text()
                state.hits.push({ method: request.method, path, headers, body })
                return new Response(body, { headers: { 'x-echo': 'yes' } })
            }
            if (url.pathname === '/upload') {
                const reader = request.body!.getReader()
                const started = Date.now(), times: number[] = [], pieces: string[] = []
                for (;;) {
                    const { done, value } = await reader.read()
                    if (done) break
                    times.push(Date.now() - started)
                    pieces.push(new TextDecoder().decode(value))
                }
                state.hits.push({ method: request.method, path, headers, body: pieces.join('') })
                return Response.json({ text: pieces.join(''), first: times[0], last: times.at(-1) })
            }
            const body = await request.text().catch(() => '')
            state.hits.push({ method: request.method, path, headers, body })
            return new Response(`target:${path}`, { headers: { 'x-target': 'yes' } })
        },
        websocket: {
            data: {} as { host?: string; origin?: string; cookie?: string },
            maxPayloadLength: 1 << 28,
            open(ws: any) { state.opened++ },
            message(ws: any, message: string | Buffer) {
                if (typeof message === 'string') {
                    if (message.startsWith('close:')) {
                        const [, code, reason] = message.split(':')
                        ws.close(Number(code), reason)
                    } else if (message === 'who') ws.send(JSON.stringify(ws.data))
                    else ws.send(`echo:${message}`)
                } else ws.send(message)
            },
            close(ws: any, code: number, reason: string) { state.lastClose = { code, reason } },
        },
    })
    return { server, state, port: server.port! }
}

async function setup(options: { gate?: PasswordGate; password?: string } = {}) {
    const dir = home()
    if (options.password !== '') await setPassword(dir, options.password ?? 'correct horse battery')
    const target = startTarget()
    const door = openDoor({ port: 0, target: `http://127.0.0.1:${target.port}`, home: dir, gate: options.gate ?? new PasswordGate(() => Promise.resolve(), 10) })
    const token = (await createDevice(dir, UA)).token
    const url = (path: string) => `http://127.0.0.1:${door.port}${path}`
    const cookie = `__Host-osmium=${token}`
    const remote = (extra: Record<string, string> = {}): Record<string, string> => ({ Host: REMOTE, Origin: ORIGIN, ...extra })
    const signed = (extra: Record<string, string> = {}): Record<string, string> => remote({ Cookie: cookie, ...extra })
    const navigation = { 'sec-fetch-mode': 'navigate', 'sec-fetch-dest': 'document', accept: 'text/html' }
    const done = async () => { await door.close(); await target.server.stop(true); cleanup(dir) }
    return { dir, target, door, token, url, remote, signed, navigation, done }
}

function expectDoorHeaders(response: Response) {
    expect(response.headers.get('cache-control')).toBe('no-store')
    expect(response.headers.get('x-content-type-options')).toBe('nosniff')
    expect(response.headers.get('referrer-policy')).toBe('no-referrer')
    expect(response.headers.get('content-security-policy')).toBe("default-src 'none'; style-src 'unsafe-inline'; form-action 'self'; base-uri 'none'; frame-ancestors 'none'")
}

test('without a session no protected path or spelling of it ever reaches the target', async () => {
    const s = await setup()
    try {
        const paths = ['/', '/term', '/events', '/session', '/agents', '/mcp', '/agent', '/ls', '/local/x', '/local/a/b', '/_bun/x',
            '/LOGIN', '/Login', '/TERM', '/Term', '/Agents', '/%2f', '/term%2f', '/x%2fy', '/%2e%2e/agents', '/../agents', '/foo/..%2fterm',
            '//', '//term', '//agents', '/agents/..%2f..', '/remote', '/%72emote', '/login/', '/manifest.webmanifest/', '/agents/name']
        for (const path of paths) {
            const response = await fetch(s.url(path), { headers: s.remote() })
            if (path === '/remote') expect(response.status).toBe(404)
            else expect(response.status).toBe(401)
            expectDoorHeaders(response)
        }
        for (const method of ['POST', 'PUT', 'DELETE']) {
            const response = await fetch(s.url('/agents'), { method, headers: s.remote(), body: method === 'POST' ? JSON.stringify({ action: 'list' }) : method === 'DELETE' ? undefined : 'x' })
            expect(response.status).toBe(401)
            expectDoorHeaders(response)
        }
        // /remote is always 404 through the door, even signed in
        const blocked = await fetch(s.url('/remote'), { method: 'POST', headers: s.signed(), body: '{"cmd":"off"}' })
        expect(blocked.status).toBe(404)
        expectDoorHeaders(blocked)
        expect(s.target.state.hits.length).toBe(0)
    } finally { await s.done() }
})

test('sign in hands out a __Host- session cookie, returns to a safe path, and keeps open redirects out', async () => {
    const s = await setup()
    try {
        const page = await fetch(s.url('/term?x=1'), { headers: { ...s.remote(), ...s.navigation } })
        expect(page.status).toBe(200)
        expectDoorHeaders(page)
        const html = await page.text()
        expect(html).toContain('autocomplete=current-password')
        expect(html).toContain('name=next value="/term?x=1"')
        expect(s.target.state.hits.length).toBe(0)

        const form = (password: string, next: string) => new URLSearchParams({ password, next })
        const wrong = await fetch(s.url('/login'), { method: 'POST', headers: s.remote({ 'content-type': 'application/x-www-form-urlencoded' }), body: form('wrong password x', '/term?x=1') })
        expect(wrong.status).toBe(401)
        expectDoorHeaders(wrong)
        expect(await wrong.text()).toContain('wrong password')
        expect(wrong.headers.get('set-cookie')).toBeNull()

        const ok = await fetch(s.url('/login'), { method: 'POST', redirect: 'manual', headers: s.remote({ 'content-type': 'application/x-www-form-urlencoded', 'user-agent': UA }), body: form('correct horse battery', '/term?x=1') })
        expect(ok.status).toBe(303)
        expectDoorHeaders(ok)
        expect(ok.headers.get('location')).toBe('/term?x=1')
        const setCookie = ok.headers.get('set-cookie')!
        expect(setCookie).toContain('__Host-osmium=')
        expect(setCookie).toContain('Secure')
        expect(setCookie).toContain('HttpOnly')
        expect(setCookie).toContain('SameSite=Lax')
        expect(setCookie).toContain('Path=/')
        expect(setCookie).toContain('Max-Age=7776000')
        const token = /__Host-osmium=([^;]+)/.exec(setCookie)![1]!
        const stored = readStore(s.dir).devices![0]!
        expect(stored.label).toBe('Chrome on Linux')
        expect(await authenticate(s.dir, `__Host-osmium=${token}`, REMOTE)).toBeDefined()

        // the cookie gets the app, with a renewed Set-Cookie
        const check = await fetch(s.url('/check'), { headers: s.remote({ Cookie: `__Host-osmium=${token}` }) })
        expect(check.status).toBe(200)
        expect(await check.text()).toBe('target:/check')
        expect(check.headers.get('set-cookie')).toContain('__Host-osmium=')

        for (const bad of ['//evil.example', '///evil.example', 'https://evil.example/x', 'http://evil.example', '/\\evil.example', '/%5Cevil.example']) {
            const response = await fetch(s.url('/login'), { method: 'POST', redirect: 'manual', headers: s.remote({ 'content-type': 'application/x-www-form-urlencoded' }), body: form('correct horse battery', bad) })
            expect(response.status).toBe(303)
            expect(response.headers.get('location')).toBe('/')
        }

        // the form never carries an off-site next
        const evilPage = await fetch(s.url('/%2f%2fevil.example/x'), { headers: { ...s.remote(), ...s.navigation } })
        expect(await evilPage.text()).toContain('name=next value="/"')
        // our no-referrer replies make browsers post the form with Origin: null; same-site posts still work, cross-site does not
        const nullOrigin = await fetch(s.url('/login'), { method: 'POST', redirect: 'manual', headers: s.remote({ Origin: 'null', 'content-type': 'application/x-www-form-urlencoded' }), body: form('correct horse battery', '/term') })
        expect(nullOrigin.status).toBe(303)
        expect(nullOrigin.headers.get('location')).toBe('/term')
        const crossNull = await fetch(s.url('/login'), { method: 'POST', headers: s.remote({ Origin: 'null', 'sec-fetch-site': 'cross-site', 'content-type': 'application/x-www-form-urlencoded' }), body: form('correct horse battery', '/term') })
        expect(crossNull.status).toBe(403)

        // signed-in /login goes back to next
        const again = await fetch(s.url('/login?next=/agents'), { redirect: 'manual', headers: s.remote({ Cookie: `__Host-osmium=${token}` }) })
        expect(again.status).toBe(303)
        expect(again.headers.get('location')).toBe('/agents')
    } finally { await s.done() }
})

test('plain http localhost uses a non-__Host cookie and still asks for the password', async () => {
    const s = await setup()
    try {
        const host = `localhost:${s.door.port}`, origin = `http://${host}`
        const page = await fetch(s.url('/'), { headers: { Host: host, Origin: origin, ...s.navigation } })
        expect(page.status).toBe(200)
        expect(await page.text()).toContain('autocomplete=current-password')
        expect(s.target.state.hits.length).toBe(0)
        const ok = await fetch(s.url('/login'), {
            method: 'POST', redirect: 'manual', headers: { Host: host, Origin: origin, 'content-type': 'application/x-www-form-urlencoded' },
            body: new URLSearchParams({ password: 'correct horse battery', next: '/' }),
        })
        expect(ok.status).toBe(303)
        const setCookie = ok.headers.get('set-cookie')!
        expect(setCookie).toContain('osmium_session=')
        expect(setCookie).not.toContain('Secure')
        const token = /osmium_session=([^;]+)/.exec(setCookie)![1]!
        expect(cookieName('127.0.0.1:7225')).toBe('osmium_session')
        expect((await fetch(s.url('/x'), { headers: { Host: host, Origin: origin, Cookie: `osmium_session=${token}` } })).status).toBe(200)

        // a cookie for another name does not pass on localhost
        expect((await fetch(s.url('/x'), { headers: { Host: host, Origin: origin, Cookie: `__Host-osmium=${token}` } })).status).toBe(401)
    } finally { await s.done() }
})

test('the open paths work without signing in and nothing private is open', async () => {
    const s = await setup()
    try {
        for (const path of ['/manifest.webmanifest', '/sw.js', '/icon-192.png', '/icon-512.png', '/icon-maskable.png']) {
            const response = await fetch(s.url(path + '?v=1'), { headers: s.remote({ Cookie: 'other=kept; __Host-osmium=forged' }) })
            expect(response.status).toBe(200)
            expect(await response.text()).toBe(`target:${path}?v=1`)
            expect(response.headers.get('cache-control')).toBe('no-store')
        }
        // open paths strip the session cookie and rewrite host/origin
        const hit = s.target.state.hits.at(-1)!
        expect(hit.headers.host).toBe(`127.0.0.1:${s.target.port}`)
        expect(hit.headers.origin).toBe(`http://127.0.0.1:${s.target.port}`)
        expect(hit.headers.cookie).toBe('other=kept')
        // exact paths only: odd casing and trailing slashes stay closed
        for (const path of ['/MANIFEST.WEBMANIFEST', '/SW.JS', '/Icon-192.png', '/manifest.webmanifest/', '/manifest.webmanifest%2f', '/login/'])
            expect((await fetch(s.url(path), { headers: s.remote() })).status).toBe(401)
    } finally { await s.done() }
})

test('a Host of localhost or 127.0.0.1 sent to the door still needs a password', async () => {
    const s = await setup()
    try {
        for (const host of [`localhost:${s.door.port}`, `127.0.0.1:${s.door.port}`]) {
            const page = await fetch(s.url('/'), { headers: { Host: host, Origin: `http://${host}`, ...s.navigation } })
            expect(page.status).toBe(200)
            expect(await page.text()).toContain('autocomplete=current-password')
            for (const path of ['/term', '/events', '/agents', '/shell.js', '/health']) {
                const response = await fetch(s.url(path), { headers: { Host: host } })
                expect(response.status).toBe(401)
                expectDoorHeaders(response)
            }
            // a real remote cookie does not authenticate under the local host name
            const remoteCookie = await fetch(s.url('/agents'), { headers: { Host: host, Cookie: s.signed().Cookie! } })
            expect(remoteCookie.status).toBe(401)
        }
        expect(s.target.state.hits.length).toBe(0)
    } finally { await s.done() }
})

test('Origin and Sec-Fetch-Site are checked on every request and upgrade', async () => {
    const s = await setup()
    try {
        // wrong origin, http origin on a remote host, null origin
        for (const origin of ['https://evil.example', 'http://osmium.example.com', 'https://osmium.example.com.evil.example', 'null', `http://127.0.0.1:${s.door.port}`]) {
            const response = await fetch(s.url('/agents'), { headers: s.remote({ Cookie: s.signed().Cookie!, Origin: origin }) })
            expect(response.status).toBe(403)
            expectDoorHeaders(response)
        }
        expect(s.target.state.hits.length).toBe(0)
        // no Origin is fine (curl, same-site GET)
        expect((await fetch(s.url('/agents'), { headers: { Host: REMOTE, Cookie: s.signed().Cookie! } })).status).toBe(200)

        // cross-site: refused except a top-level GET of / or /login
        const nav = { 'sec-fetch-mode': 'navigate', 'sec-fetch-dest': 'document', accept: 'text/html' }
        const crossPost = await fetch(s.url('/agents'), { method: 'POST', headers: s.signed({ 'sec-fetch-site': 'cross-site' }), body: JSON.stringify({ action: 'list' }) })
        expect(crossPost.status).toBe(403)
        const crossFetch = await fetch(s.url('/agents'), { headers: s.signed({ 'sec-fetch-site': 'cross-site' }) })
        expect(crossFetch.status).toBe(403)
        const hitsBefore = s.target.state.hits.length
        const crossAgents = await fetch(s.url('/agents'), { headers: s.signed({ 'sec-fetch-site': 'cross-site', ...nav }) })
        expect(crossAgents.status).toBe(403)
        const crossManifest = await fetch(s.url('/manifest.webmanifest'), { headers: s.remote({ 'sec-fetch-site': 'cross-site', ...nav }) })
        expect(crossManifest.status).toBe(403)
        const crossRootPost = await fetch(s.url('/'), { method: 'POST', headers: s.signed({ 'sec-fetch-site': 'cross-site' }), body: 'x' })
        expect(crossRootPost.status).toBe(403)
        const crossRootFetch = await fetch(s.url('/'), { headers: s.signed({ 'sec-fetch-site': 'cross-site' }) })
        expect(crossRootFetch.status).toBe(403)
        expect(s.target.state.hits.length).toBe(hitsBefore)

        // a link from another site to / still opens osmium, and the app sees same-origin
        const crossNav = await fetch(s.url('/'), { headers: s.signed({ 'sec-fetch-site': 'cross-site', ...nav }) })
        expect(crossNav.status).toBe(200)
        expect(await crossNav.text()).toBe('target:/')
        expect(s.target.state.hits.at(-1)!.headers['sec-fetch-site']).toBe('same-origin')
        const crossLogin = await fetch(s.url('/login?next=%2Fagents'), { headers: s.remote({ 'sec-fetch-site': 'cross-site', ...nav }) })
        expect(crossLogin.status).toBe(200)
        expect(await crossLogin.text()).toContain('autocomplete=current-password')
        const same = await fetch(s.url('/agents'), { headers: s.signed({ 'sec-fetch-site': 'same-site' }) })
        expect(same.status).toBe(200)
        expect(s.target.state.hits.at(-1)!.headers['sec-fetch-site']).toBe('same-origin')

        // wrong Origin on a websocket upgrade with a valid cookie is refused before upgrade
        const status = await new Promise<number>((resolve, reject) => {
            const ws = new WebSocket(`ws://127.0.0.1:${s.door.port}/ws`, { headers: s.remote({ Cookie: s.signed().Cookie!, Origin: 'https://evil.example' }) } as any)
            ws.onopen = () => { ws.close(); resolve(101) }
            ws.onerror = () => resolve(403)
            setTimeout(() => reject(new Error('upgrade timed out')), 2000)
        })
        expect(status).toBe(403)
        // and without a cookie
        const noCookie = await new Promise<number>(resolve => {
            const ws = new WebSocket(`ws://127.0.0.1:${s.door.port}/ws`, { headers: s.remote() } as any)
            ws.onopen = () => { ws.close(); resolve(101) }
            ws.onerror = () => resolve(401)
            setTimeout(() => resolve(-1), 2000)
        })
        expect(noCookie).toBe(401)
        expect(s.target.state.opened).toBe(0)
    } finally { await s.done() }
})

test('proxying streams both ways, rewrites Host and Origin, strips session and forward headers, and never lets the tunnel cache', async () => {
    const s = await setup()
    try {
        const headers = s.signed({
            Cookie: `other=1; __Host-osmium=${s.token}; more=2`,
            Forwarded: 'for=1.2.3.4', 'Forwarded-Host': 'evil', 'X-Forwarded-For': '1.2.3.4', 'X-Forwarded-Proto': 'https',
            'CF-Connecting-IP': '1.2.3.4', 'cf-ray': 'abc', 'X-Custom': 'kept',
        })
        const check = await fetch(s.url('/check?a=1&b=2'), { headers })
        expect(check.status).toBe(200)
        expect(check.headers.get('cache-control')).toBe('no-store')
        expect(check.headers.get('set-cookie')).toContain('__Host-osmium=')
        const hit = s.target.state.hits.at(-1)!
        expect(hit.path).toBe('/check?a=1&b=2')
        expect(hit.headers.host).toBe(`127.0.0.1:${s.target.port}`)
        expect(hit.headers.origin).toBe(`http://127.0.0.1:${s.target.port}`)
        expect(hit.headers.cookie).toBe('other=1; more=2')
        expect(hit.headers.forwarded).toBeUndefined()
        expect(hit.headers['forwarded-host']).toBeUndefined()
        expect(hit.headers['x-forwarded-for']).toBeUndefined()
        expect(hit.headers['x-forwarded-proto']).toBeUndefined()
        expect(hit.headers['cf-connecting-ip']).toBeUndefined()
        expect(hit.headers['cf-ray']).toBeUndefined()
        expect(hit.headers['x-custom']).toBe('kept')

        // request body streams through
        const post = await fetch(s.url('/echo'), { method: 'POST', headers: s.signed({ 'content-type': 'text/plain' }), body: 'hello body' })
        expect(await post.text()).toBe('hello body')
        expect(s.target.state.hits.at(-1)!.body).toBe('hello body')
        // and it is not buffered on the way in: the app sees the first chunk before the second is sent
        const encoder = new TextEncoder()
        const upload = new ReadableStream<Uint8Array>({
            async start(controller) { controller.enqueue(encoder.encode('one')); await Bun.sleep(200); controller.enqueue(encoder.encode('two')); controller.close() },
        })
        const sent = await fetch(s.url('/upload'), { method: 'POST', headers: s.signed(), body: upload, duplex: 'half' } as any)
        const timing = await sent.json() as { text: string; first: number; last: number }
        expect(timing.text).toBe('onetwo')
        expect(timing.first).toBeLessThan(150)
        expect(timing.last).toBeGreaterThanOrEqual(180)

        // response body streams: first chunk arrives before the delayed second one
        const started = Date.now()
        const stream = await fetch(s.url('/stream'), { headers: s.signed() })
        const reader = stream.body!.getReader()
        const first = await reader.read()
        const firstAt = Date.now() - started
        expect(new TextDecoder().decode(first.value)).toBe('one')
        expect(firstAt).toBeLessThan(150)
        const second = await reader.read()
        expect(new TextDecoder().decode(second.value)).toBe('two')
        expect(Date.now() - started).toBeGreaterThanOrEqual(180)

        // app caching headers are replaced by no-store
        const cached = await fetch(s.url('/cached'), { headers: s.signed() })
        expect(cached.headers.get('cache-control')).toBe('no-store')
        // redirects stay untouched
        const redirect = await fetch(s.url('/redirect'), { headers: s.signed(), redirect: 'manual' })
        expect(redirect.status).toBe(302)
        expect(redirect.headers.get('location')).toBe('/moved')
        expect(redirect.headers.get('cache-control')).toBe('no-store')
    } finally { await s.done() }
})

test('websockets pass text, binary, close codes and reasons, queue early messages, and carry a 20 MB frame', async () => {
    const s = await setup()
    try {
        const open = (path: string) => new Promise<WebSocket>((resolve, reject) => {
            const ws = new WebSocket(`ws://127.0.0.1:${s.door.port}${path}`, { headers: s.signed(), perMessageDeflate: false } as any)
            ws.binaryType = 'arraybuffer'
            const timer = setTimeout(() => reject(new Error('ws open timed out')), 3000)
            ws.onopen = () => { clearTimeout(timer); resolve(ws) }
            ws.onerror = () => { clearTimeout(timer); reject(new Error('ws failed')) }
        })
        const next = (ws: WebSocket) => new Promise<{ data: any; binary: boolean }>((resolve, reject) => {
            const timer = setTimeout(() => reject(new Error('no ws message')), 5000)
            ws.onmessage = event => { clearTimeout(timer); resolve({ data: event.data, binary: typeof event.data !== 'string' }) }
        })
        const closed = (ws: WebSocket) => new Promise<{ code: number; reason: string }>(resolve => {
            ws.onclose = event => resolve({ code: event.code, reason: event.reason })
        })

        const ws = await open('/ws?x=1')
        ws.send('who')
        const who = JSON.parse((await next(ws)).data)
        expect(who.host).toBe(`127.0.0.1:${s.target.port}`)
        expect(who.origin).toBe(`http://127.0.0.1:${s.target.port}`)
        expect(who.cookie).toBeUndefined()

        ws.send('hello')
        const text = await next(ws)
        expect(text).toEqual({ data: 'echo:hello', binary: false })

        ws.send(new Uint8Array([0, 1, 2, 255]))
        const binary = await next(ws)
        expect(binary.binary).toBe(true)
        expect([...new Uint8Array(binary.data)]).toEqual([0, 1, 2, 255])

        // a 20 MB binary frame in and out
        const big = new Uint8Array(20 * 1024 * 1024)
        for (let i = 0; i < big.length; i += 4096) big[i] = i & 255
        const echoed = next(ws)
        ws.send(big)
        const back = await echoed
        expect(back.binary).toBe(true)
        expect(back.data.byteLength).toBe(big.length)
        const backBytes = new Uint8Array(back.data)
        for (let i = 0; i < big.length; i += 4096) expect(backBytes[i]).toBe(big[i])

        // close codes and reasons from the app are kept
        for (const [code, reason] of [[1000, 'exit'], [1012, 'server stopping'], [4000, 'agent stopped']] as const) {
            const socket = await open('/ws')
            const done = closed(socket)
            socket.send(`close:${code}:${reason}`)
            expect(await done).toEqual({ code, reason })
        }
        // and from the page towards the app
        const socket = await open('/ws')
        socket.close(4000, 'page gone')
        await Bun.sleep(120)
        expect(s.target.state.lastClose).toEqual({ code: 4000, reason: 'page gone' })

        // messages sent before the inner socket is ready are queued, not lost
        const slow = await open('/ws-slow?q=1')
        const first = next(slow)
        slow.send('first')
        slow.send(new Uint8Array([9, 8, 7]))
        slow.send('second')
        expect((await first).data).toBe('echo:first')
        const queuedBinary = await next(slow)
        expect(queuedBinary.binary).toBe(true)
        expect([...new Uint8Array(queuedBinary.data)]).toEqual([9, 8, 7])
        const queuedText = await next(slow)
        expect(queuedText).toEqual({ data: 'echo:second', binary: false })
        slow.close()
        ws.close()
    } finally { await s.done() }
})

test('revoking a device or changing the password closes its sockets at once; signed-in requests ignore the password queue', async () => {
    const s = await setup()
    try {
        const open = () => new Promise<WebSocket>((resolve, reject) => {
            const ws = new WebSocket(`ws://127.0.0.1:${s.door.port}/ws`, { headers: s.signed(), perMessageDeflate: false } as any)
            ws.onopen = () => resolve(ws)
            ws.onerror = () => reject(new Error('ws failed'))
            setTimeout(() => reject(new Error('ws open timed out')), 3000)
        })
        const ws = await open()
        const done = new Promise<{ code: number; reason: string }>(resolve => { ws.onclose = event => resolve({ code: event.code, reason: event.reason }) })
        await revokeDevice(s.dir, 1)
        s.door.sync()
        const close = await Promise.race([done, Bun.sleep(1000).then(() => ({ code: -1, reason: 'timeout' }))])
        expect(close.code).toBe(4000)
        expect(close.reason).toBe('signed out')
        expect((await fetch(s.url('/agents'), { headers: s.signed() })).status).toBe(401)

        // changing the password signs every other device out and closes its socket
        const second = await createDevice(s.dir, 'iPhone')
        const ws2 = await new Promise<WebSocket>((resolve, reject) => {
            const socket = new WebSocket(`ws://127.0.0.1:${s.door.port}/ws`, { headers: { Host: REMOTE, Origin: ORIGIN, Cookie: `__Host-osmium=${second.token}` }, perMessageDeflate: false } as any)
            socket.onopen = () => resolve(socket)
            socket.onerror = () => reject(new Error('ws2 failed'))
            setTimeout(() => reject(new Error('ws2 timed out')), 3000)
        })
        const done2 = new Promise<number>(resolve => { ws2.onclose = event => resolve(event.code) })
        await setPassword(s.dir, 'another good password')
        s.door.sync()
        expect(await Promise.race([done2, Bun.sleep(1000).then(() => -1)])).toBe(4000)
        expect((await fetch(s.url('/agents'), { headers: { Host: REMOTE, Origin: ORIGIN, Cookie: `__Host-osmium=${second.token}` } })).status).toBe(401)
    } finally { await s.done() }
})

test('signed-in devices are not affected while password guesses wait, and too many waiters are refused', async () => {
    let release!: () => void
    const blocker = new Promise<void>(r => { release = r })
    const gate = new PasswordGate(() => blocker, 1000)
    const s = await setup({ gate })
    try {
        const headers = s.remote({ 'content-type': 'application/x-www-form-urlencoded' })
        const attempts: Promise<Response>[] = []
        for (let i = 0; i < 6; i++)
            attempts.push(fetch(s.url('/login'), { method: 'POST', headers, body: new URLSearchParams({ password: 'definitely wrong', next: '/' }) }))
        await Bun.sleep(250)   // the first one is now holding the gate inside its 1s wait
        const started = Date.now()
        const signedIn = await fetch(s.url('/agents'), { headers: s.signed() })
        expect(signedIn.status).toBe(200)
        expect(Date.now() - started).toBeLessThan(500)
        // one active + five waiting fill the queue; the next is refused at once
        const extra = await fetch(s.url('/login'), { method: 'POST', headers, body: new URLSearchParams({ password: 'definitely wrong', next: '/' }) })
        expect(extra.status).toBe(429)
        expectDoorHeaders(extra)
        release()
        const results = await Promise.all(attempts)
        for (const response of results) expect(response.status).toBe(401)
    } finally { release(); await s.done() }
})

test('login refuses bodies over 64 KB by content-length and stops reading chunked bodies at 64 KB', async () => {
    const s = await setup()
    try {
        const before = readStore(s.dir).devices!.length
        const form = (password: string) => new URLSearchParams({ password, next: '/' }).toString()
        // content-length alone is enough to refuse, without waiting for the rest of the body
        const rawStatus = await new Promise<number>((resolve, reject) => {
            const socket = tcp({ host: '127.0.0.1', port: s.door.port }, () => {
                socket.write(`POST /login HTTP/1.1\r\nHost: ${REMOTE}\r\nOrigin: ${ORIGIN}\r\nContent-Type: application/x-www-form-urlencoded\r\nContent-Length: 100000\r\nConnection: close\r\n\r\n${form('correct horse battery')}`)
            })
            const timer = setTimeout(() => { socket.destroy(); resolve(-1) }, 800)
            let data = ''
            socket.on('data', chunk => { data += chunk; const m = /^HTTP\/1\.1 (\d+)/.exec(data); if (m) { clearTimeout(timer); socket.destroy(); resolve(Number(m[1])) } })
            socket.on('error', error => { clearTimeout(timer); reject(error) })
        })
        expect(rawStatus).toBe(413)
        expect(readStore(s.dir).devices!.length).toBe(before)
        const big = form('correct horse battery') + '&pad=' + 'x'.repeat(70 * 1024)
        const byLength = await fetch(s.url('/login'), { method: 'POST', redirect: 'manual', headers: s.remote({ 'content-type': 'application/x-www-form-urlencoded' }), body: big })
        expect(byLength.status).toBe(413)
        expectDoorHeaders(byLength)
        expect(readStore(s.dir).devices!.length).toBe(before)

        const encoder = new TextEncoder()
        const chunked = new ReadableStream<Uint8Array>({
            start(controller) {
                const piece = encoder.encode(big.slice(0, 4096))
                for (let i = 0; i < Math.ceil(big.length / 4096); i++) controller.enqueue(piece)
                controller.close()
            },
        })
        const streamed = await fetch(s.url('/login'), { method: 'POST', redirect: 'manual', headers: s.remote({ 'content-type': 'application/x-www-form-urlencoded' }), body: chunked, duplex: 'half' } as any)
        expect(streamed.status).toBe(413)
        expectDoorHeaders(streamed)
        expect(readStore(s.dir).devices!.length).toBe(before)

        const small = new ReadableStream<Uint8Array>({ start(controller) { controller.enqueue(encoder.encode(form('correct horse battery'))); controller.close() } })
        const ok = await fetch(s.url('/login'), { method: 'POST', redirect: 'manual', headers: s.remote({ 'content-type': 'application/x-www-form-urlencoded' }), body: small, duplex: 'half' } as any)
        expect(ok.status).toBe(303)
        expect(ok.headers.get('set-cookie')).toContain('__Host-osmium=')
        expect(readStore(s.dir).devices!.length).toBe(before + 1)
    } finally { await s.done() }
})

test('a password change during the sign-in check does not let the old password create a device', async () => {
    let changingDir = ''
    let changed = false
    const gate = {
        attempt: async (verify: () => Promise<boolean>) => {
            const ok = await verify()
            if (ok && !changed) {
                changed = true
                await setPasswordHash(changingDir, await hashPassword('new correct horse'))
            }
            return { ok }
        },
    }
    const s = await setup({ gate: gate as any })
    changingDir = s.dir
    try {
        const before = readStore(s.dir).devices!.length
        const response = await fetch(s.url('/login'), {
            method: 'POST', redirect: 'manual',
            headers: { Host: REMOTE, Origin: ORIGIN, 'content-type': 'application/x-www-form-urlencoded' },
            body: new URLSearchParams({ password: 'correct horse battery', next: '/' }),
        })
        expect(response.status).toBe(401)
        expect(await response.text()).toContain('wrong password')
        expect(response.headers.get('set-cookie')).toBeNull()
        expect(readStore(s.dir).devices).toEqual([])
        expect(before).toBe(1)
        expect(await verifyPassword(readStore(s.dir).password!, 'new correct horse')).toBe(true)
    } finally { await s.done() }
})
