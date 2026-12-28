// the name this pc goes by on the site, and the key that proves it is the pc holding that name
import { createHash, createPrivateKey, createPublicKey, randomBytes, sign } from 'node:crypto'
import { helloText } from './hello'
import { updateStore } from './password'

export const SITE = process.env.OSM_SITE || 'https://osm.boratto.ca' // the variable is for trying it against `wrangler dev`

// an ed25519 key made from the secret, the same way publicKey() in site/worker.js makes it
const identity = (key: string) => createPrivateKey({ format: 'der', type: 'pkcs8', key: Buffer.concat([
    Buffer.from('302e020100300506032b657004220420', 'hex'), createHash('sha256').update(`osmium identity ${key}`).digest()]) })
export const publicKey = (key: string) => createPublicKey(identity(key)).export({ format: 'jwk' }).x!
export const prove = (key: string, host: string, nonce: string) => sign(null, Buffer.from(helloText(host, nonce)), identity(key)).toString('base64url')

// the secret stays in remote.json, and is kept when the name changes. only the public half is given out
export async function setName(home: string, name: string) {
    const store = await updateStore(home, saved => { saved.name = name; saved.key ??= randomBytes(32).toString('base64url') })
    return publicKey(store.key!)
}
export const validName = (name: unknown): name is string => typeof name === 'string' && /^[a-z0-9]{1,30}$/.test(name)

export async function tellSite(method: 'PUT' | 'DELETE', { name, key, address }: { name: string; key: string; address: string }) {
    const response = await fetch(`${SITE}/names/${name}`, {
        method, headers: { authorization: `Bearer ${key}`, 'content-type': 'application/json' }, body: JSON.stringify({ address }),
        signal: AbortSignal.timeout(method === 'PUT' ? 10_000 : 3000), // a quit does not wait long
    })
    if (!response.ok) throw new Error(((await response.json().catch(() => null)) as { error?: string } | null)?.error ?? `${response.status}`)
}
