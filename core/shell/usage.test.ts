import { expect, test } from 'bun:test'
import { mkdir, mkdtemp, rm, writeFile } from 'node:fs/promises'
import { tmpdir } from 'node:os'
import { join } from 'node:path'
import { Usage, parseCredits, readKey, stripJsonc } from './usage'
import { percentText, resetText, tone } from './usage-bars'

const dir = () => mkdtemp(join(tmpdir(), 'osmium-usage-'))
const credits = (pass: any) => ({ balance: '4.9', token_pass: pass, total_used: '0.1' })

test('vercel credits become a monthly percent and reset time, with null and missing fields handled', () => {
    const value = parseCredits(credits({ granted: '5', remaining: '4.999842338', resets_at: '2027-01-24T08:00:00.000Z' }))
    expect(value!.percent).toBeCloseTo((5 - 4.999842338) / 5 * 100, 10)
    expect(value!.resets).toBe(Date.parse('2027-01-24T08:00:00.000Z'))
    expect(parseCredits(credits(null))).toBeNull()
    expect(parseCredits(credits({ remaining: '4', resets_at: '2027-01-24T08:00:00.000Z' }))).toBeNull()
    expect(parseCredits(credits({ granted: '0', remaining: '0', resets_at: '2027-01-24T08:00:00.000Z' }))).toBeNull()
    expect(parseCredits(credits({ granted: '5', remaining: null, resets_at: '2027-01-24T08:00:00.000Z' }))).toBeUndefined()
    expect(parseCredits(credits({ granted: '5', remaining: '4' }))).toBeNull()
})

test('the vercel key is read from jsonc, falls back to the environment, and is never needed when absent', async () => {
    const home = await dir(), config = join(home, '.config', 'opencode', 'opencode.jsonc')
    await mkdir(join(home, '.config', 'opencode'), { recursive: true })
    await writeFile(config, `{
        // comment
        "provider": { "vercel": { "options": { "apiKey": "file-key", "url": "https://example.com//still-a-string", }, }, },
        /* block */
    }`)
    expect(stripJsonc('{ "a": "https://x//y", // tail\n "b": 1, }')).toBe('{ "a": "https://x//y", \n "b": 1 }')
    expect(readKey(home, { AI_GATEWAY_API_KEY: 'env-key' })).toBe('file-key')
    expect(readKey(home, {})).toBe('file-key')

    const calls: string[] = []
    const fetch = async (_url: string, init: any) => {
        calls.push(init.headers.Authorization)
        return { ok: true, status: 200, json: async () => credits({ granted: '5', remaining: '4', resets_at: '2027-01-24T08:00:00.000Z' }) }
    }
    const usage = new Usage({ home, env: { AI_GATEWAY_API_KEY: 'env-key' }, fetch })
    await usage.refreshVercel()
    await writeFile(config, '{ "provider": { "vercel": { "options": { "apiKey": "next-key" } } } }')
    await usage.refreshVercel()
    await rm(config)
    await usage.refreshVercel()
    expect(calls).toEqual(['Bearer file-key', 'Bearer next-key', 'Bearer env-key'])
    await usage.flush()
    await rm(config, { force: true })
    const missing = new Usage({ home, env: {}, fetch: async () => { throw new Error('must not fetch') } })
    missing.record('vercel', 10, Date.now() + 60_000)
    await missing.refreshVercel()
    expect(missing.snapshot().vercel).toBeUndefined()
    await missing.flush()
    await rm(home, { recursive: true, force: true })
})

test('usage keeps the latest values and reset times on disk, drops expired ones, and tells pages', async () => {
    const home = await dir()
    let now = Date.parse('2026-12-24T10:00:00.000Z')
    const sent: { usage: any }[] = []
    const usage = new Usage({ home, env: {}, now: () => now, send: message => sent.push(message) })
    usage.record('claude', 42, now + 3 * 60 * 60_000)
    expect(sent.at(-1)).toEqual({ usage: { claude: { percent: 42, resets: now + 3 * 60 * 60_000, at: now } } })
    await usage.flush()
    const file = JSON.parse(await Bun.file(join(home, '.osm', 'usage.json')).text())
    expect(file.claude).toEqual({ percent: 42, resets: now + 3 * 60 * 60_000, at: now })

    const reopened = new Usage({ home, env: {}, now: () => now })
    expect(reopened.snapshot()).toEqual({ claude: { percent: 42, resets: now + 3 * 60 * 60_000, at: now } })
    const messages: string[] = []
    reopened.connect({ send: data => messages.push(data) })
    expect(JSON.parse(messages[0]!)).toEqual({ usage: reopened.snapshot() })

    now += 3 * 60 * 60_000
    expect(reopened.snapshot()).toEqual({})
    sent.length = 0
    usage.record('claude', 50, now - 1)
    expect(sent.at(-1)?.usage).toEqual({})
    await usage.flush()
    await rm(home, { recursive: true, force: true })
})

test('vercel reads: null remaining keeps the last value, null pass/missing granted clears, expired is not sent', async () => {
    const home = await dir()
    let now = Date.parse('2026-12-24T10:00:00.000Z'), body: any
    const sent: { usage: any }[] = []
    const usage = new Usage({ home, env: { AI_GATEWAY_API_KEY: 'test-key' }, now: () => now, send: message => sent.push(message),
        fetch: async () => ({ ok: true, status: 200, json: async () => body }) })
    body = credits({ granted: '5', remaining: '4', resets_at: '2027-01-24T08:00:00.000Z' })
    await usage.refreshVercel()
    expect(usage.snapshot().vercel).toEqual({ percent: 20, resets: Date.parse('2027-01-24T08:00:00.000Z'), at: now })

    body = credits({ granted: '5', remaining: null, resets_at: '2027-02-24T08:00:00.000Z' })
    await usage.refreshVercel()
    expect(usage.snapshot().vercel).toEqual({ percent: 20, resets: Date.parse('2027-01-24T08:00:00.000Z'), at: now })

    body = credits({ granted: '5', remaining: '4', resets_at: '2026-12-24T09:00:00.000Z' })
    await usage.refreshVercel()
    expect(usage.snapshot().vercel).toBeUndefined()
    expect(sent.at(-1)?.usage.vercel).toBeUndefined()

    body = credits({ granted: '5', remaining: '4', resets_at: '2027-01-24T08:00:00.000Z' })
    await usage.refreshVercel()
    expect(usage.snapshot().vercel?.percent).toBe(20)
    body = credits(null)
    await usage.refreshVercel()
    expect(usage.snapshot().vercel).toBeUndefined()
    body = credits({ granted: '5', remaining: '4', resets_at: '2027-01-24T08:00:00.000Z' })
    await usage.refreshVercel()
    body = credits({ remaining: '4', resets_at: '2027-01-24T08:00:00.000Z' })
    await usage.refreshVercel()
    expect(usage.snapshot().vercel).toBeUndefined()
    await usage.flush()
    await rm(home, { recursive: true, force: true })
})

test('a turn refreshes vercel at most every 30 seconds, and the timer polls only while a page is open', async () => {
    const home = await dir()
    let now = Date.parse('2026-12-24T10:00:00.000Z'), calls = 0
    const body = credits({ granted: '5', remaining: '4', resets_at: '2027-01-24T08:00:00.000Z' })
    const fetch = async () => { calls++; return { ok: true, status: 200, json: async () => body } }
    const usage = new Usage({ home, env: { AI_GATEWAY_API_KEY: 'test-key' }, now: () => now, fetch, every: 15 })
    await usage.refreshVercel()
    expect(calls).toBe(1)
    now += 10_000
    await usage.refreshVercel(false)
    now += 19_000
    await usage.refreshVercel(false)
    expect(calls).toBe(1)
    now += 1_000
    await usage.refreshVercel(false)
    expect(calls).toBe(2)

    let pages = 0
    calls = 0
    const polled = new Usage({ home, env: { AI_GATEWAY_API_KEY: 'test-key' }, now: () => now, fetch, pages: () => pages, every: 15 })
    polled.start()
    try {
        await Bun.sleep(50)
        expect(calls).toBe(1)
        pages = 1
        for (let i = 0; i < 100 && calls < 2; i++) await Bun.sleep(10)
        expect(calls).toBeGreaterThan(1)
    } finally { polled.stop() }
    await usage.flush(); await polled.flush()
    await rm(home, { recursive: true, force: true })
})

test('usage bar text, reset formatting and warning tones match the sidebar', () => {
    expect(percentText(0)).toBe('0%')
    expect(percentText(0.01)).toBe('<1%')
    expect(percentText(0.99)).toBe('<1%')
    expect(percentText(1)).toBe('1%')
    expect(percentText(42.4)).toBe('42%')
    expect(tone(79.9)).toBe('')
    expect(tone(80)).toBe('warn')
    expect(tone(94.9)).toBe('warn')
    expect(tone(95)).toBe('hot')
    const now = new Date(2026, 0, 1, 12, 0).getTime()
    expect(resetText(new Date(2026, 0, 2, 2, 40).getTime(), now)).toBe('resets 2:40 AM')
    expect(resetText(new Date(2026, 0, 24, 12).getTime(), now)).toBe('resets Jan 24')
})
