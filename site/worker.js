// osm.boratto.ca: where each named pc's quick tunnel is right now. the pages are static files (build.ts)
import { DurableObject } from 'cloudflare:workers'

const TUNNEL = /^https:\/\/[a-z0-9]+(-[a-z0-9]+)+\.trycloudflare\.com$/

export class Name extends DurableObject {
    // however old: the page makes a pc prove who it is before it trusts an address
    async address() { return await this.ctx.storage.get('tunnel') ?? null }
    async set(address) { await this.ctx.storage.put('tunnel', address) }
    // only its own address: an osmium that is quitting must not clear the one that has just started
    async clear(address) { if (await this.address() === address) await this.ctx.storage.delete('tunnel') }
}

const reply = (error, status) => Response.json({ ok: false, error }, { status, headers: { 'cache-control': 'no-store' } })
const done = address => Response.json({ ok: true, address }, { headers: { 'cache-control': 'no-store' } })

// the same derivation as core/server/remote/name.ts
async function publicKey(key) {
    const seed = new Uint8Array(await crypto.subtle.digest('SHA-256', new TextEncoder().encode(`osmium identity ${key}`)))
    const pkcs8 = new Uint8Array([48, 46, 2, 1, 0, 48, 5, 6, 3, 43, 101, 112, 4, 34, 4, 32, ...seed])
    const imported = await crypto.subtle.importKey('pkcs8', pkcs8, 'Ed25519', true, ['sign'])
    return (await crypto.subtle.exportKey('jwk', imported)).x
}

async function register(request, env, name) {
    const key = /^Bearer (\S+)$/.exec(request.headers.get('authorization') ?? '')?.[1]
    if (!key || !Object.hasOwn(env.KEYS, name) || await publicKey(key) !== env.KEYS[name]) return reply('wrong name or key', 401)
    const address = (await request.json().catch(() => null))?.address
    if (typeof address !== 'string' || !TUNNEL.test(address)) return reply('not a quick tunnel address', 400)
    const names = env.NAMES.getByName(name)
    await (request.method === 'PUT' ? names.set(address) : names.clear(address))
    return done(`https://osm.boratto.ca/remote/${name}`)
}

export default {
    async fetch(request, env) {
        const name = /^\/names\/([a-z0-9]{1,30})$/.exec(new URL(request.url).pathname)?.[1]
        if (!name) return reply('not found', 404)
        if (request.method === 'PUT' || request.method === 'DELETE') return register(request, env, name)
        if (request.method !== 'GET') return reply('method not allowed', 405)
        if (!Object.hasOwn(env.KEYS, name)) return reply('nobody has this name', 404)
        return done(await env.NAMES.getByName(name).address())
    },
}
