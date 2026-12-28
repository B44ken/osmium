// the name this pc goes by on the site, and the key that proves it is the pc holding that name
import { createHash, createPrivateKey, createPublicKey, randomBytes, scryptSync, sign } from 'node:crypto'
import { helloText } from './hello'
import { setPasswordHash, updateStore } from './password'

export const SITE = process.env.OSM_SITE || 'https://osm.boratto.ca' // the variable is for trying it against `wrangler dev`

// an ed25519 key made from the secret, the same way publicKey() in site/worker.js makes it
const identity = (key: string) => createPrivateKey({ format: 'der', type: 'pkcs8', key: Buffer.concat([
    Buffer.from('302e020100300506032b657004220420', 'hex'), createHash('sha256').update(`osmium identity ${key}`).digest()]) })
export const publicKey = (key: string) => createPublicKey(identity(key)).export({ format: 'jwk' }).x!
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

// the public key of the pc that holds this name, if one does
export async function holder(name: string) {
    const held = await askSite(name, {})
    if (!held.ok && held.status !== 404) throw new Error(held.error)
    return held.key
}

// what the site is given as the name's password: the real one signs in here, so the site must not be able to work it out
export const sitePassword = (name: string, password: string) =>
    scryptSync(password, `osmium name ${name}`, 32, { N: 2 ** 17, r: 8, p: 1, maxmem: 2 ** 28 }).toString('base64url')

// makes `name` this pc's, with `password` from sitePassword(), and then `hash` the one that signs in. nothing is saved here
// until the site agrees, so a refusal leaves the old ones working. the key stays in remote.json when the name changes
export async function claimName(home: string, name: string, password: string, hash: string) {
    const { key } = await updateStore(home, saved => { saved.key ??= randomBytes(32).toString('base64url') })
    const claimed = await askSite(name, { method: 'POST', headers: { authorization: `Bearer ${key}`, 'content-type': 'application/json' }, body: JSON.stringify({ key: publicKey(key!), password }) })
    if (claimed.status === 403) throw new Error(`${claimed.error}. if an older osmium registered it, register it again on that pc first`)
    if (!claimed.ok) throw new Error(claimed.error)
    await setPasswordHash(home, hash, name).catch(failure => {
        throw new Error(`the site has the new password for ${name}, but it could not be saved on this pc, where the old one still signs in: ${failure.message}. register again`)
    })
}
