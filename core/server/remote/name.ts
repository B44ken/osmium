// the name this pc goes by on the site, and the key that proves it is the pc holding that name
import { createHash, createPrivateKey, createPublicKey, randomBytes, sign } from 'node:crypto'
import { helloText } from './hello'
import { updateStore } from './password'

export const SITE = process.env.OSM_SITE || 'https://osm.boratto.ca' // the variable is for trying it against `wrangler dev`

// an ed25519 key made from the secret, the same way publicKey() in site/worker.js makes it
const identity = (key: string) => createPrivateKey({ format: 'der', type: 'pkcs8', key: Buffer.concat([
    Buffer.from('302e020100300506032b657004220420', 'hex'), createHash('sha256').update(`osmium identity ${key}`).digest()]) })
const publicKey = (key: string) => createPublicKey(identity(key)).export({ format: 'jwk' }).x!
export const prove = (key: string, host: string, nonce: string) => sign(null, Buffer.from(helloText(host, nonce)), identity(key)).toString('base64url')
export const validName = (name: unknown): name is string => typeof name === 'string' && /^[a-z0-9]{1,30}$/.test(name)

async function askSite(name: string, init: RequestInit, timeout = 10_000) {
    const response = await fetch(`${SITE}/names/${name}`, { ...init, signal: AbortSignal.timeout(timeout) })
        .catch(failure => { throw new Error(`could not reach ${SITE}: ${failure.message}`) })
    const body = await response.json().catch(() => null) as { error?: string; key?: string } | null
    return { ok: response.ok, status: response.status, key: body?.key, error: body?.error ?? `the site answered ${response.status}` }
}

export async function tellSite(method: 'PUT' | 'DELETE', { name, key, address }: { name: string; key: string; address: string }) {
    const reply = await askSite(name, { method, headers: { authorization: `Bearer ${key}`, 'content-type': 'application/json' }, body: JSON.stringify({ address }) },
        method === 'PUT' ? 10_000 : 3000) // a quit does not wait long
    if (!reply.ok) throw new Error(reply.error)
}

// 'new' and 'taken' mean nothing was claimed: call again with a password, to set the name's or to give it
export type Claim = 'done' | 'new' | 'taken'

// makes `name` this pc's. the site says who holds it, not remote.json, and the name is saved only once the site agrees.
// the key stays in remote.json and is kept when the name changes. the password is sent to the site and kept nowhere
export async function claimName(home: string, name: string, password?: string): Promise<Claim> {
    const { key } = await updateStore(home, saved => { saved.key ??= randomBytes(32).toString('base64url') })
    const mine = publicKey(key!), held = await askSite(name, {})
    if (!held.ok && held.status !== 404) throw new Error(held.error)
    if (held.key !== mine) {
        if (password === undefined) return held.status === 404 ? 'new' : 'taken'
        const claimed = await askSite(name, { method: 'POST', headers: { 'content-type': 'application/json' }, body: JSON.stringify({ key: mine, password }) })
        if (!claimed.ok) throw new Error(claimed.error)
    }
    await updateStore(home, saved => { saved.name = name })
    return 'done'
}
