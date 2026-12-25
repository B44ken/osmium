import { afterAll, beforeAll, expect, test } from "bun:test"
import { chromium, expect as ui, type Browser, type Page } from "@playwright/test"
import { mkdir, mkdtemp, rm, writeFile } from "node:fs/promises"
import { tmpdir } from "node:os"
import { join } from "node:path"
import { serveAgent } from "../server"
import { wireSocket } from "./wire"
import type { Launch } from "../../launch"
import type { msgIn, msgOut } from "../../proto"

type Fake = { options: any, emit: (event: msgOut) => void, sent: msgIn[], closed: boolean }
const fakeLaunch = (agents: Fake[]): Launch => (options, emit) => {
    const control: Fake = { options, emit, sent: [], closed: false }
    agents.push(control)
    queueMicrotask(() => {
        emit({ t: 'session', id: options.resume || `fake-${agents.length}`, spec: options.spec || 'fixture/model' })
        emit({ t: 'models', models: { current: 'small', list: [{ value: 'small', name: 'Small' }, { value: 'large', name: 'Large' }] } })
        emit({ t: 'ready' })
    })
    const { promise: exited, resolve } = Promise.withResolvers<string>()
    return {
        get alive() { return !control.closed },
        exited,
        send: message => { control.sent.push(message) },
        close: async () => { control.closed = true; resolve('agent closed') },
    }
}
let browser: Browser
beforeAll(async () => { browser = await chromium.launch() })
afterAll(async () => { await browser.close() })

async function setup() {
    const home = await mkdtemp(join(tmpdir(), 'osmium-stream-'))
    const agents: Fake[] = []
    const app = serveAgent({ port: 0, home, launch: fakeLaunch(agents) })
    return { home, agents, app, close: async () => { await app.stop(); await rm(home, { recursive: true, force: true }) } }
}
const socketUrl = (app: ReturnType<typeof serveAgent>, id: string, home: string) => {
    const url = new URL('/session', app.server.url)
    url.protocol = 'ws:'
    url.search = new URLSearchParams({ id, cwd: home }).toString()
    return url.toString()
}
const history = (count = 400) => Array.from({ length: count }, (_, i) => i % 2 === 0
    ? { kind: 'user', text: `question ${i}` }
    : { kind: 'assistant', text: `**reply ${i}** with \`code\` and a [link](https://example.com/${i}) plus enough words for markdown.` })
async function seed(home: string, id: string, rows: object[]) {
    await mkdir(join(home, '.osm/chats'), { recursive: true })
    await writeFile(join(home, '.osm/chats', `${id}.json`), JSON.stringify({ id, cwd: home, name: 'luna', title: 'seeded', updated: new Date().toISOString(), session: '', spec: 'fixture/model', rows }))
}
async function pageFor(app: ReturnType<typeof serveAgent>, home: string, id: string, options: { embedded?: boolean, before?: (page: Page) => Promise<void>, frame?: (message: any) => void } = {}) {
    const page = await browser.newPage({ viewport: { width: 900, height: 600 } })
    if (options.before) await options.before(page)
    if (options.frame) page.on('websocket', ws => ws.on('framereceived', event => { try { options.frame!(JSON.parse(String(event.payload))) } catch {} }))
    const query = new URLSearchParams({ id, cwd: home, ...(options.embedded ? { embedded: '1' } : {}) })
    await page.goto(`${app.server.url}?${query}`)
    if (options.embedded) await page.waitForFunction(() => typeof (window as any).osmActive === 'function')
    else await ui(page.locator('.surface.active textarea')).toBeFocused()
    return page
}
const say = async (page: Page, text: string) => {
    await page.locator('.surface.active textarea').fill(text)
    await page.locator('.surface.active textarea').press('Enter')
}
const until = async <T>(check: () => Promise<T | undefined | false> | T | undefined | false, ms = 5000): Promise<T> => {
    const end = Date.now() + ms
    for (;;) {
        const value = await check()
        if (value) return value as T
        if (Date.now() > end) throw new Error('timed out')
        await Bun.sleep(10)
    }
}

test('a 400-row chat sends one streamed piece under 2 KB: only the non-row state and the changed tail', async () => {
    const s = await setup()
    try {
        const id = 'many', rows = history()
        await seed(s.home, id, rows)
        const wire = await wireSocket(socketUrl(s.app, id, s.home))
        await wire.until(state => state.models?.current === 'small')
        expect(wire.messages[0]!.parsed.rows).toHaveLength(400)
        expect(wire.messages[0]!.parsed.from).toBeUndefined()
        expect(wire.messages[0]!.parsed.tail).toBeUndefined()
        wire.send({ t: 'say', text: 'hello' })
        await wire.until(state => state.rows.length === 401)
        const agent = s.agents.at(-1)!
        agent.emit({ t: 'delta', response: 'streamed piece' })
        const last = await wire.until((state, last) => state.rows.length === 402 && last.parsed.rows === undefined && last.parsed.tail?.length === 1 ? last : undefined)
        expect(last.bytes).toBeLessThan(2048)
        expect(last.parsed).not.toHaveProperty('rows')
        expect(last.parsed.from).toBe(401)
        expect(last.parsed.tail).toHaveLength(1)
        expect(last.state.rows).toHaveLength(402)
        expect(last.state.rows.at(-1)!.text).toBe('streamed piece')
        expect(wire.state!.rows[0]!.text).toBe('question 0')
        wire.close()
    } finally { await s.close() }
})

test('in the browser a streamed piece in a 400-row chat redraws one row', async () => {
    const s = await setup()
    try {
        const id = 'redraw', rows = history()
        await seed(s.home, id, rows)
        const page = await pageFor(s.app, s.home, id, {
            before: async page => { await page.addInitScript(() => { (window as any).__renders = []; (window as any).osmRowRender = (rowId: string) => (window as any).__renders.push(rowId) }) },
        })
        await page.waitForFunction(() => (window as any).__renders?.length >= 400, null, { timeout: 10000 })
        await ui(page.locator('.surface.active .row')).toHaveCount(400)
        await say(page, 'hello')
        await until(async () => (await s.app.sessions.get(id))?.state.rows.length === 401)
        await page.waitForTimeout(100)
        await page.evaluate(() => { (window as any).__renders = [] })
        const agent = s.agents.at(-1)!
        agent.emit({ t: 'delta', response: 'one' })
        await ui(page.locator('.surface.active .assistant').last()).toContainText('one')
        await until(async () => (await s.app.sessions.get(id))?.state.rows.at(-1)?.text === 'one')
        await page.evaluate(() => { (window as any).__renders = [] })
        agent.emit({ t: 'delta', response: ' two' })
        await ui(page.locator('.surface.active .assistant').last()).toContainText('one two')
        const session = await s.app.sessions.get(id)!
        await until(() => session.state.rows.at(-1)?.text === 'one two')
        await page.waitForTimeout(50)
        expect(await page.evaluate(() => (window as any).__renders)).toEqual([session.state.rows.at(-1)!.id])
        await ui(page.locator('.surface.active .row')).toHaveCount(402)
        await page.close()
    } finally { await s.close() }
})

test('a tool row far up that changes updates only that row in the page', async () => {
    const s = await setup()
    try {
        const id = 'tool-up', rows = history()
        rows[5] = { kind: 'tool', text: '[Read] /old' }
        await seed(s.home, id, rows)
        const page = await pageFor(s.app, s.home, id, {
            before: async page => { await page.addInitScript(() => { (window as any).__renders = []; (window as any).osmRowRender = (rowId: string) => (window as any).__renders.push(rowId) }) },
        })
        await page.waitForFunction(() => (window as any).__renders?.length >= 400, null, { timeout: 10000 })
        const session = await s.app.sessions.get(id)!
        await until(() => session.state.rows.length === 400)
        const tool = session.state.rows[5]!
        expect(tool.kind).toBe('tool')
        await ui(page.locator('.surface.active .row').nth(5)).toContainText('[Read] /old')
        await page.evaluate(() => { (window as any).__renders = [] })
        s.agents.at(-1)!.emit({ t: 'tool', id: tool.id, name: 'Read', input: { path: '/changed' } })
        await ui(page.locator('.surface.active .row').nth(5)).toContainText('[Read] /changed')
        expect(await page.evaluate(() => (window as any).__renders)).toEqual([tool.id])
        await ui(page.locator('.surface.active .row')).toHaveCount(400)
        await ui(page.locator('.surface.active .row').nth(399)).toContainText('reply 399')
        await page.close()
    } finally { await s.close() }
})

test('a removed steering row leaves the rows before it and the queue in order', async () => {
    const s = await setup()
    try {
        const id = 'steer', wire = await wireSocket(socketUrl(s.app, id, s.home))
        await wire.until(state => state.models?.current === 'small')
        wire.send({ t: 'say', text: 'hello' })
        await wire.until(state => state.rows.length === 1 && state.buttonState !== 'send')
        wire.send({ t: 'say', text: 'steer' })
        await wire.until(state => state.rows.length === 2 && state.rows[1]!.text === 'steer')
        const agent = s.agents.at(-1)!
        const steer = agent.sent.at(-1)!
        expect(steer).toMatchObject({ t: 'say', steer: true })
        if (steer.t !== 'say') throw new Error('expected a steered say')
        const before = wire.messages.length
        agent.emit({ t: 'steerFailed', id: steer.id })
        const last = await wire.until((state, last) => state.rows.length === 1 && state.queued.some(message => message.text === 'steer') && wire.messages.length > before ? last : undefined)
        expect(last.parsed).not.toHaveProperty('rows')
        expect(last.parsed.from).toBe(1)
        expect(last.parsed.tail).toEqual([])
        expect(last.state.rows.map(row => row.text)).toEqual(['hello'])
        expect(last.state.queued.map(message => message.text)).toEqual(['steer'])
        wire.close()
    } finally { await s.close() }
})

test('a non-text event goes out at once with the waiting piece, and no timer sends it twice', async () => {
    const s = await setup()
    try {
        const id = 'flush', wire = await wireSocket(socketUrl(s.app, id, s.home))
        await wire.until(state => state.models?.current === 'small')
        wire.send({ t: 'say', text: 'hello' })
        await wire.until(state => state.rows.length === 1 && state.buttonState !== 'send')
        const agent = s.agents.at(-1)!, before = wire.messages.length, started = Date.now()
        agent.emit({ t: 'delta', response: 'waiting ' })
        agent.emit({ t: 'ask', id: 'permission', name: 'Read', input: {} })
        const last = await wire.until((state, last) => state.ask?.id === 'permission' && wire.messages.length > before ? last : undefined)
        expect(Date.now() - started).toBeLessThan(400)
        expect(last.state.rows.at(-1)!.text).toBe('waiting ')
        expect(last.parsed).not.toHaveProperty('rows')
        expect(last.parsed.from).toBe(1)
        const count = wire.messages.length
        await Bun.sleep(90)
        expect(wire.messages.length).toBe(count)
        wire.close()
    } finally { await s.close() }
})

test('streamed pieces are joined while viewing without losing any text', async () => {
    const s = await setup()
    try {
        const id = 'joined', wire = await wireSocket(socketUrl(s.app, id, s.home))
        await wire.until(state => state.models?.current === 'small')
        wire.send({ t: 'say', text: 'hello' })
        await wire.until(state => state.rows.length === 1 && state.buttonState !== 'send')
        const agent = s.agents.at(-1)!, before = wire.messages.length
        for (let i = 0; i < 20; i++) { agent.emit({ t: 'delta', response: `${i} ` }); await Bun.sleep(5) }
        const full = Array.from({ length: 20 }, (_, i) => `${i} `).join('')
        await wire.until(state => state.rows.at(-1)?.text === full, 2000)
        expect(wire.messages.length - before).toBeLessThanOrEqual(5)
        expect(wire.state!.rows.at(-1)!.text).toBe(full)
        wire.close()
    } finally { await s.close() }
})

test('a reconnect in the middle of a stream gets the full state first and then the rest in order', async () => {
    const s = await setup()
    try {
        const id = 'reconnect'
        const page = await pageFor(s.app, s.home, id)
        await say(page, 'hello')
        await until(async () => (await s.app.sessions.get(id))?.state.rows.length === 1)
        const agent = s.agents.at(-1)!
        agent.emit({ t: 'delta', response: 'one ' })
        await ui(page.locator('.surface.active .assistant').last()).toContainText('one')
        await page.close()
        agent.emit({ t: 'delta', response: 'two ' })
        await Bun.sleep(120)
        const received: any[] = []
        const again = await pageFor(s.app, s.home, id, { frame: message => received.push(message) })
        await ui(again.locator('.surface.active .assistant').last()).toContainText('one two')
        expect(Array.isArray(received[0]?.rows)).toBe(true)
        agent.emit({ t: 'delta', response: 'three ' })
        await ui(again.locator('.surface.active .assistant').last()).toContainText('one two three')
        expect(received.slice(1).every(message => message.rows === undefined && typeof message.from === 'number' && Array.isArray(message.tail))).toBe(true)
        await again.close()
    } finally { await s.close() }
})

test('a hidden page gets about one message per second during a stream and is right when shown', async () => {
    const s = await setup()
    try {
        const id = 'hidden'
        const deltas: any[] = [], page = await pageFor(s.app, s.home, id, { embedded: true, frame: message => { if (message.rows === undefined) deltas.push(message) } })
        await until(() => s.agents.length === 1 && s.app.sessions.has(id))
        const session = await s.app.sessions.get(id)!
        await until(() => session.clients.size > 0 && [...session.clients][0]?.data.viewing === false)
        s.agents.at(-1)!.emit({ t: 'reply', text: 'hello' })
        await until(() => session.state.rows.length === 1)
        const agent = s.agents.at(-1)!
        deltas.length = 0
        const started = Date.now()
        for (let i = 0; i < 25; i++) { agent.emit({ t: 'delta', response: `p${i} ` }); await Bun.sleep(100) }
        const second = (Date.now() - started) / 1000
        const hiddenMessages = deltas.length
        expect(hiddenMessages).toBeGreaterThanOrEqual(1)
        expect(hiddenMessages).toBeLessThanOrEqual(Math.ceil(second))
        expect(second).toBeGreaterThan(2)
        await page.evaluate(() => (window as any).osmActive(true))
        const full = Array.from({ length: 25 }, (_, i) => `p${i} `).join('')
        await ui(page.locator('.surface.active .assistant').last()).toContainText('p24')
        await until(() => session.state.rows.at(-1)?.text === full)
        expect(await page.locator('.surface.active .assistant').last().textContent()).toBe(full)
        await page.close()
    } finally { await s.close() }
})
