// who may claim a name, and set its password
import { beforeEach, expect, mock, test } from 'bun:test'
import { timingSafeEqual } from 'node:crypto'
import { publicKey } from '../core/server/remote/name'

mock.module('cloudflare:workers', () => ({ DurableObject: class { constructor(ctx) { this.ctx = ctx } } }))
crypto.subtle.timingSafeEqual ??= (a, b) => timingSafeEqual(new Uint8Array(a), new Uint8Array(b))
const { default: worker, Name } = await import('./worker.js')

let names, stored
beforeEach(() => {
    stored = new Map()
    names = new Name({ blockConcurrencyWhile: work => work(), storage: { get: async key => stored.get(key), put: async (key, value) => void stored.set(key, value), delete: async key => stored.delete(key) } })
})
const claim = async (key, password, bearer) => (await worker.fetch(new Request('https://site/names/mypc', {
    method: 'POST', body: JSON.stringify({ key: publicKey(key), password }), headers: bearer ? { authorization: `Bearer ${bearer}` } : {},
}), { NAMES: { getByName: () => names } })).status

test('the owner sets a new password with its key, and no guess is counted', async () => {
    expect(await claim('a', 'first password', 'a')).toBe(200)
    expect(await claim('a', 'second password', 'a')).toBe(200)
    expect(stored.has('guesses')).toBe(false)
    expect(await claim('b', 'first password', 'b')).toBe(403)
    expect(await claim('b', 'second password', 'b')).toBe(200)
    expect(await claim('a', 'third password', 'a')).toBe(403) // no longer the owner
})
test('the key in the body has to be the one that is proved', async () => {
    await claim('a', 'first password', 'a')
    expect(await claim('a', 'second password', 'b')).toBe(401)
    expect(await claim('b', 'first password', 'a')).toBe(401)
})
test('without a bearer only the password counts, also for the owner', async () => {
    expect(await claim('a', 'first password')).toBe(200)
    expect(await claim('a', 'second password')).toBe(403)
    expect(await claim('b', 'first password')).toBe(200)
})
test('five wrong passwords lock a name, but not for its owner', async () => {
    await claim('a', 'first password', 'a')
    for (let i = 0; i < 5; i++) expect(await claim('b', 'wrong password', 'b')).toBe(403)
    expect(await claim('b', 'first password', 'b')).toBe(429)
    expect(await claim('a', 'second password', 'a')).toBe(200)
    expect(await claim('b', 'second password', 'b')).toBe(429)
})
