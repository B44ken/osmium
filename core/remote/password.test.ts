import { expect, test } from 'bun:test'
import { mkdtempSync, readFileSync, rmSync, writeFileSync } from 'node:fs'
import { tmpdir } from 'node:os'
import { join } from 'node:path'
import {
    PasswordGate, SESSION_DAYS, authenticate, cookieName, createDevice, deviceLabel, generatePassword,
    hashPassword, isLocalHost, listDevices, readStore, revokeAllDevices, revokeDevice, safeNext,
    sessionCookie, setPassword, setPasswordHash, signInPage, storeFile, updateStore, verifyPassword,
} from './password'

const home = () => mkdtempSync(join(tmpdir(), 'osmium-password-'))
const cleanup = (dir: string) => rmSync(dir, { recursive: true, force: true })
const ua = 'Mozilla/5.0 (Windows NT 10.0; Win64; x64) AppleWebKit/537.36 (KHTML, like Gecko) Chrome/120.0 Safari/537.36'

test('password is saved as an argon2id hash with atomic write and every device is signed out', async () => {
    const dir = home()
    try {
        await expect(setPassword(dir, 'short')).rejects.toThrow()
        await setPassword(dir, 'correct horse battery')
        const raw = readFileSync(storeFile(dir), 'utf8')
        expect(raw).not.toContain('correct horse battery')
        const store = readStore(dir)
        expect(store.password).toStartWith('$argon2id$')
        expect(await verifyPassword(store.password!, 'correct horse battery')).toBe(true)
        expect(await verifyPassword(store.password!, 'wrong horse battery')).toBe(false)

        const first = await createDevice(dir, ua)
        await createDevice(dir, 'curl/8.0')
        expect(listDevices(dir).length).toBe(2)
        await setPassword(dir, 'a much longer password')
        expect(listDevices(dir).length).toBe(0)
        expect(await authenticate(dir, `osmium_session=${first.token}`, '127.0.0.1:7225')).toBeUndefined()
        expect(await verifyPassword(readStore(dir).password!, 'a much longer password')).toBe(true)
    } finally { cleanup(dir) }
})

test('a generated password is strong and unique', async () => {
    const a = generatePassword(), b = generatePassword()
    expect(a.length).toBeGreaterThanOrEqual(20)
    expect(a).not.toBe(b)
    await expect(hashPassword('')).rejects.toThrow()
})

test('next only allows a path on this site', () => {
    expect(safeNext('/term?cwd=C:%5Cx#top')).toBe('/term?cwd=C:%5Cx#top')
    expect(safeNext('/')).toBe('/')
    expect(safeNext('/a/b')).toBe('/a/b')
    for (const bad of ['//evil.com', '///evil.com', 'https://evil.com', 'http://evil.com/x', 'javascript:alert(1)', '/\\evil.com', '/%5Cevil.com', '/%2f%2fevil.com', '', null, undefined, '/\r\nLocation: https://evil.com'])
        expect(safeNext(bad)).toBe('/')
})

test('session cookie is __Host- on a remote host and a plain host cookie only for localhost', () => {
    expect(isLocalHost('localhost')).toBe(true)
    expect(isLocalHost('localhost:7225')).toBe(true)
    expect(isLocalHost('127.0.0.1:7225')).toBe(true)
    expect(isLocalHost('[::1]:7225')).toBe(true)
    expect(isLocalHost('osmium.example.com')).toBe(false)
    expect(isLocalHost('localhost.evil.com')).toBe(false)
    expect(cookieName('osmium.example.com')).toBe('__Host-osmium')
    expect(cookieName('127.0.0.1:7225')).not.toStartWith('__Host-')

    const secure = sessionCookie('osmium.example.com', 'tok')
    expect(secure).toContain('__Host-osmium=tok')
    expect(secure).toContain('Secure')
    expect(secure).toContain('HttpOnly')
    expect(secure).toContain('SameSite=Lax')
    expect(secure).toContain('Path=/')
    expect(secure).toContain(`Max-Age=${SESSION_DAYS * 86400}`)

    const local = sessionCookie('localhost:7225', 'tok')
    expect(local).toContain(`${cookieName('localhost:7225')}=tok`)
    expect(local).not.toContain('Secure')
})

test('devices store only the sha-256 of the token, carry a short label, and sessions renew on use', async () => {
    const dir = home()
    try {
        await setPassword(dir, 'correct horse battery')
        const now = Date.now()
        const { token, device } = await createDevice(dir, ua, now)
        expect(token.length).toBe(43)
        const stored = readStore(dir)
        expect(JSON.stringify(stored)).not.toContain(token)
        expect(stored.devices![0]!.hash).toMatch(/^[0-9a-f]{64}$/)
        expect(stored.devices![0]!.label).toBe('Chrome on Windows')

        const found = await authenticate(dir, `a=1; osmium_session=${token}; b=2`, '127.0.0.1:7225', now + 1000)
        expect(found?.device.hash).toBe(device.hash)
        // renewed: lastUsed moved forward when used
        const later = now + 10 * 60 * 1000
        await authenticate(dir, `osmium_session=${token}`, '127.0.0.1:7225', later)
        expect(readStore(dir).devices![0]!.lastUsed).toBe(later)
    } finally { cleanup(dir) }
})

test('forged, expired and revoked cookies are refused', async () => {
    const dir = home()
    try {
        await setPassword(dir, 'correct horse battery')
        const { token } = await createDevice(dir, ua)
        const host = '127.0.0.1:7225'
        expect(await authenticate(dir, `osmium_session=${'x'.repeat(43)}`, host)).toBeUndefined()
        expect(await authenticate(dir, 'osmium_session=', host)).toBeUndefined()
        expect(await authenticate(dir, '', host)).toBeUndefined()
        expect(await authenticate(dir, `__Host-osmium=${'f'.repeat(43)}`, 'osmium.example.com')).toBeUndefined()

        // expired
        await updateStore(dir, current => { current.devices![0]!.lastUsed = Date.now() - (SESSION_DAYS + 1) * 86400 * 1000 })
        expect(await authenticate(dir, `osmium_session=${token}`, host)).toBeUndefined()

        // revoked
        const second = await createDevice(dir, ua)
        expect(listDevices(dir).length).toBe(2)
        const removed = await revokeDevice(dir, 2)
        expect(removed?.hash).toBe(second.device.hash)
        expect(await authenticate(dir, `osmium_session=${second.token}`, host)).toBeUndefined()
        expect(await revokeDevice(dir, 9)).toBeUndefined()

        await revokeAllDevices(dir)
        expect(listDevices(dir).length).toBe(0)
        expect(await authenticate(dir, `osmium_session=${token}`, host)).toBeUndefined()
    } finally { cleanup(dir) }
})

test('device labels are short', () => {
    expect(deviceLabel('Mozilla/5.0 (iPhone; CPU iPhone OS 18_0 like Mac OS X) AppleWebKit/605.1.15 Version/18.0 Mobile/15E148 Safari/604.1')).toBe('Safari on iPhone')
    expect(deviceLabel('Mozilla/5.0 (Linux; Android 15; Pixel 9) AppleWebKit/537.36 Chrome/130.0 Mobile Safari/537.36')).toBe('Chrome on Android')
    expect(deviceLabel('')).toBe('unknown device')
    expect(deviceLabel('x'.repeat(200)).length).toBeLessThanOrEqual(32)
})

test('sign-in page is a dark no-script form that works at 360px and escapes next', () => {
    const html = signInPage({ next: '/term?x="><script>alert(1)</script>', error: 'wrong password' })
    expect(html).toContain('autocomplete=current-password')
    expect(html).toContain('method=post')
    expect(html).toContain('action=/login')
    expect(html).toContain('name=viewport')
    expect(html).toContain('#282c34')
    expect(html).toContain('wrong password')
    expect(html).not.toContain('<script>')
    expect(html).toContain('&lt;script&gt;')
    expect(html).toContain('max-width:340px')
})

test('password gate checks one at a time, delays wrong guesses 1s then doubles to 30s after ten, and refuses more than five waiting', async () => {
    const waits: number[] = []
    const gate = new PasswordGate(ms => { waits.push(ms); return Promise.resolve() }, 1000)
    let active = 0, most = 0
    const attempt = (ok: boolean, hold = 0) => gate.attempt(async () => {
        active++; most = Math.max(most, active)
        if (hold) await Bun.sleep(hold)
        active--
        return ok
    })

    for (let i = 0; i < 15; i++) expect(await attempt(false)).toEqual({ ok: false })
    expect(waits).toEqual([1000, 1000, 1000, 1000, 1000, 1000, 1000, 1000, 1000, 1000, 2000, 4000, 8000, 16000, 30000])
    expect(await attempt(true)).toEqual({ ok: true })
    expect(await attempt(false)).toEqual({ ok: false })
    expect(waits.at(-1)).toBe(1000)   // a success resets the streak

    // serialization: only one verify runs at a time
    const held = [attempt(true, 15), attempt(true, 15), attempt(true, 15)]
    await Promise.all(held)
    expect(most).toBe(1)

    // 1 active + 5 waiting are accepted, a 7th attempt is refused at once
    let release!: () => void
    const blocker = new Promise<void>(r => { release = r })
    const running = gate.attempt(async () => { await blocker; return true })
    const queued = Array.from({ length: 5 }, () => gate.attempt(async () => true))
    expect(await gate.attempt(async () => true)).toEqual({ busy: true })
    release()
    await Promise.all([running, ...queued])
    expect(await gate.attempt(async () => true)).toEqual({ ok: true })
})

test('a password change racing 50 touches and sign-ins never comes back and never loses a new sign-in', async () => {
    const dir = home()
    try {
        await setPassword(dir, 'old correct horse')
        const old = await createDevice(dir, 'old phone', 1)
        const newHash = await hashPassword('new correct horse')
        const base = Date.now() + 10 * 60_000
        const touches = Array.from({ length: 50 }, (_, i) => authenticate(dir, `osmium_session=${old.token}`, '127.0.0.1:7225', base + i * 120_000, 1000))
        const change = setPasswordHash(dir, newHash)
        const signIns = change.then(async () => {
            const fresh = await Promise.all(Array.from({ length: 10 }, (_, i) => createDevice(dir, `new phone ${i}`, base + i)))
            const touched = await Promise.all(fresh.map((device, i) => authenticate(dir, `osmium_session=${device.token}`, '127.0.0.1:7225', base + 60 * 60_000 + i * 120_000, 1000)))
            return { fresh, touched }
        })
        const lateOld = Array.from({ length: 50 }, (_, i) => authenticate(dir, `osmium_session=${old.token}`, '127.0.0.1:7225', base + 5 * 60_000 + i * 120_000, 1000))
        const [, , late, signed] = await Promise.all([Promise.all(touches), change, Promise.all(lateOld), signIns])
        expect(late.every(result => result === undefined)).toBe(true)
        expect(signed.touched.every(result => result !== undefined)).toBe(true)
        const store = readStore(dir)
        expect(store.password).toBe(newHash)
        expect(await verifyPassword(store.password!, 'new correct horse')).toBe(true)
        expect(await verifyPassword(store.password!, 'old correct horse')).toBe(false)
        expect(store.devices!.length).toBe(10)
        expect(store.devices!.every(device => device.label.startsWith('new phone'))).toBe(true)
        expect(await authenticate(dir, `osmium_session=${old.token}`, '127.0.0.1:7225', base + 2 * 60 * 60_000, 1000)).toBeUndefined()
    } finally { cleanup(dir) }
})

test('changeStore treats only a missing remote.json as empty, retries a bad read, and never overwrites it with {}', async () => {
    const dir = home()
    try {
        const file = storeFile(dir)
        // missing file is empty and a change creates it
        await updateStore(dir, store => { store.token = 'first' })
        expect(readStore(dir).token).toBe('first')

        // a half-written file is retried; when it becomes readable the change is applied to the real contents
        const good = JSON.stringify({ password: 'keep-me', devices: [{ hash: 'ab', created: 1, lastUsed: 2, label: 'phone' }], token: 'before' })
        writeFileSync(file, '{"password": "half')
        const applying = updateStore(dir, store => { store.token = 'after' })
        await Bun.sleep(40)
        writeFileSync(file, good)
        await applying
        const recovered = readStore(dir)
        expect(recovered.password).toBe('keep-me')
        expect(recovered.devices!.length).toBe(1)
        expect(recovered.token).toBe('after')

        // a file that never becomes readable throws after retries and is left untouched
        const broken = '{"password": "still half'
        writeFileSync(file, broken)
        await expect(updateStore(dir, store => { store.token = 'should not happen' })).rejects.toThrow()
        expect(readFileSync(file, 'utf8')).toBe(broken)
        // later changes still work once the file is valid again
        writeFileSync(file, JSON.stringify({ password: 'back', devices: [] }))
        await updateStore(dir, store => { store.token = 'again' })
        expect(readStore(dir).token).toBe('again')
        expect(readStore(dir).password).toBe('back')
    } finally { cleanup(dir) }
})

test('createDevice adds a device only if the checked password hash is still the current one', async () => {
    const dir = home()
    try {
        await setPassword(dir, 'correct horse battery')
        const oldHash = readStore(dir).password!
        const good = await createDevice(dir, 'Chrome on Windows', Date.now(), oldHash)
        expect(good).toBeDefined()
        expect(listDevices(dir).length).toBe(1)

        const newHash = await hashPassword('new correct horse')
        await setPasswordHash(dir, newHash)
        const stale = await createDevice(dir, 'Safari on iPhone', Date.now(), oldHash)
        expect(stale).toBeUndefined()
        expect(listDevices(dir).length).toBe(0)
        const fresh = await createDevice(dir, 'Safari on iPhone', Date.now(), newHash)
        expect(fresh).toBeDefined()
        expect(listDevices(dir).length).toBe(1)
    } finally { cleanup(dir) }
})
