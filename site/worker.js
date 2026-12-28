// osm.boratto.ca: which pc holds each name, where its quick tunnel is right now, and the homepage's demo agent (router.js). the app itself is static files (build.ts)
import { DurableObject } from 'cloudflare:workers'
import { demo, Spend } from './router.js'

export { Spend }

const TUNNEL = /^https:\/\/[a-z0-9]+(-[a-z0-9]+)+\.trycloudflare\.com$/
const ITERATIONS = 100_000 // the most Workers allows
const GUESSES = 5, WAIT = 15 * 60_000 // ms

const derive = async (password, salt) => crypto.subtle.deriveBits({ name: 'PBKDF2', hash: 'SHA-512', salt, iterations: ITERATIONS },
    await crypto.subtle.importKey('raw', new TextEncoder().encode(password), 'PBKDF2', false, ['deriveBits']), 256)

// storage: `owner` { key, salt, hash } and `tunnel`. a name stored before names had passwords has no owner, so it is unclaimed
export class Name extends DurableObject {
    // however old the address: the page makes a pc prove who it is before it trusts it. the salt and hash never leave
    async look() {
        const owner = await this.ctx.storage.get('owner')
        return owner ? { key: owner.key, address: await this.ctx.storage.get('tunnel') ?? null } : null
    }
    async set(key, address) {
        if ((await this.ctx.storage.get('owner'))?.key !== key) return false
        await this.ctx.storage.put('tunnel', address)
        return true
    }
    // only its own address: an osmium that is quitting must not clear the one that has just started
    async clear(key, address) {
        if ((await this.ctx.storage.get('owner'))?.key !== key) return false
        if (await this.ctx.storage.get('tunnel') === address) await this.ctx.storage.delete('tunnel')
        return true
    }
    // an unclaimed name goes to whoever asks first, with the password they give. after that only the password moves it to another key,
    // and only the owner, who `proved` to have the key, sets a new password. one at a time, as the hashing is slow
    claim(key, password, proved) { return this.ctx.blockConcurrencyWhile(() => this.change(key, password, proved)) }
    async change(key, password, proved) {
        const storage = this.ctx.storage, owner = await storage.get('owner')
        if (owner && !(proved && owner.key === key)) {
            const now = Date.now(), last = await storage.get('guesses'), count = last && now < last.until ? last.count : 0
            if (count >= GUESSES) return 429
            await storage.put('guesses', { count: count + 1, until: now + WAIT })
            if (!crypto.subtle.timingSafeEqual(await derive(password, owner.salt), owner.hash)) return 403
            await storage.delete('guesses')
            await storage.put('owner', { ...owner, key })
        } else {
            const salt = crypto.getRandomValues(new Uint8Array(16))
            await storage.put('owner', { key, salt, hash: await derive(password, salt) })
        }
        await storage.delete('tunnel')
        return 200
    }
}

const answer = (body, status = 200) => Response.json(body, { status, headers: { 'cache-control': 'no-store' } })
const reply = (error, status) => answer({ ok: false, error }, status)

// the same derivation as core/server/remote/name.ts
async function publicKey(key) {
    const seed = new Uint8Array(await crypto.subtle.digest('SHA-256', new TextEncoder().encode(`osmium identity ${key}`)))
    const pkcs8 = new Uint8Array([48, 46, 2, 1, 0, 48, 5, 6, 3, 43, 101, 112, 4, 34, 4, 32, ...seed])
    const imported = await crypto.subtle.importKey('pkcs8', pkcs8, 'Ed25519', true, ['sign'])
    return (await crypto.subtle.exportKey('jwk', imported)).x
}

const bearer = request => /^Bearer (\S+)$/.exec(request.headers.get('authorization') ?? '')?.[1]

// a pc tells where it is, proving itself with its key
async function register(request, names) {
    const secret = bearer(request)
    const address = (await request.json().catch(() => null))?.address
    if (typeof address !== 'string' || !TUNNEL.test(address)) return reply('not a quick tunnel address', 400)
    const done = secret && await names[request.method === 'PUT' ? 'set' : 'clear'](await publicKey(secret), address)
    return done ? answer({ ok: true }) : reply('this pc does not hold that name', 401)
}

async function claim(request, names) {
    const { key, password } = await request.json().catch(() => null) ?? {}
    if (typeof key !== 'string' || !/^[\w-]{43}$/.test(key)) return reply('not a public key', 400)
    if (typeof password !== 'string' || password.length < 10 || password.length > 1000) return reply('the password needs 10 characters or more', 400)
    const secret = bearer(request) // older osmiums send none
    if (secret && await publicKey(secret) !== key) return reply('that is not the key of this pc', 401)
    const status = await names.claim(key, password, !!secret)
    if (status === 403) return reply('wrong password for this name', status)
    if (status === 429) return reply(`too many wrong passwords. try again in ${WAIT / 60_000} minutes`, status)
    return answer({ ok: true })
}

export default {
    async fetch(request, env, ctx) {
        const url = new URL(request.url)
        if (url.pathname === '/demo/quota' || url.pathname === '/demo/agent' && request.method === 'POST') return demo(request, env, ctx)
        // the page at /demo/agent.html is served as /demo/agent
        if (url.pathname === '/demo/agent') return env.ASSETS.fetch(request)
        const api = /^\/names\/([a-z0-9]{1,30})$/.exec(url.pathname)?.[1]
        if (api) {
            const names = env.NAMES.getByName(api)
            if (request.method === 'PUT' || request.method === 'DELETE') return register(request, names)
            if (request.method === 'POST') return claim(request, names)
            if (request.method !== 'GET') return reply('method not allowed', 405)
            const held = await names.look()
            return held ? answer({ ok: true, ...held }) : reply('nobody has this name', 404)
        }
        // every name gets the same page. its manifest is what makes each one an app of its own
        const [, name, slash, manifest] = /^\/remote\/([a-z0-9]{1,30})(\/(manifest\.webmanifest)?)?$/.exec(url.pathname) ?? []
        if (!name) return reply('not found', 404)
        if (!slash) return new Response(null, { status: 307, headers: { location: `/remote/${name}/` } })
        if (!await env.NAMES.getByName(name).look()) return new Response('nobody has this name', { status: 404 })
        if (!manifest) return env.ASSETS.fetch(new URL('/remote/_page', url))
        const at = `/remote/${name}/`, base = await env.ASSETS.fetch(new URL('/app/manifest.webmanifest', url)).then(r => r.json())
        return Response.json({ ...base, id: at, start_url: at, scope: at, short_name: name }, { headers: { 'content-type': 'application/manifest+json' } })
    },
}
