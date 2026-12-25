// the shell on a phone, with real touch events sent through chrome's own input path
import { afterAll, beforeAll, expect, test } from 'bun:test'
import { chromium, devices, expect as ui, type Browser, type CDPSession, type Page } from '@playwright/test'
import { existsSync, mkdirSync, readFileSync, rmSync, writeFileSync } from 'node:fs'
import { join } from 'node:path'
import { tmpdir } from 'node:os'
import { openDoor } from '../remote/door'
import { hashPassword, setPasswordHash } from '../remote/password'

let browser: Browser
beforeAll(async () => { browser = await chromium.launch() })
afterAll(async () => { await browser.close() })

const base = (port: number) => `http://127.0.0.1:${port}`
async function freePort() {
    const probe = Bun.serve({ port: 0, hostname: '127.0.0.1', fetch: () => new Response('') })
    const port = probe.port!
    await probe.stop(true)
    return port
}
async function startServer(port: number, home: string) {
    const proc = Bun.spawn([process.execPath, join(import.meta.dir, 'server.ts')], {
        env: { ...process.env, OSM_PORT: String(port), OSM_TEST_LAUNCH: join(import.meta.dir, 'tabs-fixture.ts'), USERPROFILE: home, HOME: home },
        cwd: home, stdin: 'ignore', stdout: 'ignore', stderr: 'ignore',
    })
    for (const end = Date.now() + 8000; Date.now() < end; await Bun.sleep(25)) if (await fetch(`${base(port)}/health`).then(r => r.ok, () => false)) return proc
    proc.kill()
    throw new Error('server did not start')
}
async function stopServer(proc: ReturnType<typeof Bun.spawn>, port: number) {
    if (proc.exitCode === null) await fetch(`${base(port)}/quit`, { method: 'POST' }).catch(() => {})
    if (!await Promise.race([proc.exited.then(() => true), Bun.sleep(5000).then(() => false)])) { proc.kill(); await proc.exited }
}

type Seed = { id: string; type: 'term' | 'agent' | 'edit'; label?: string; path?: string; parent?: string; shut?: boolean; desk?: boolean }
const table = `| ${Array.from({ length: 12 }, (_, i) => `column ${i}`).join(' | ')} |\n|${'---|'.repeat(12)}\n| ${Array.from({ length: 12 }, (_, i) => `value${i}`).join(' | ')} |`
const agents: Seed[] = [{ id: 'one', type: 'agent', label: 'First' }, { id: 'two', type: 'agent', label: 'Second' }, { id: 'three', type: 'agent', label: 'Third' }]

type Phone = Awaited<ReturnType<typeof open>>
async function open(port: number, width = 360, height = 800, prepare?: (page: Page) => Promise<unknown>) {
    const context = await browser.newContext({ ...devices['Galaxy S24'], viewport: { width, height }, permissions: ['clipboard-read', 'clipboard-write'] })
    context.setDefaultTimeout(5000) // or one missing button takes the whole browser with it
    context.setDefaultNavigationTimeout(20_000)
    const page = await context.newPage()
    await prepare?.(page)
    await page.goto(`${base(port)}/`)
    await ui(page.locator('.view.active')).toHaveCount(1)
    return { context, page, cdp: await context.newCDPSession(page) }
}
async function phone(tabs: Seed[], run: (it: Phone & { port: number; home: string; proc: ReturnType<typeof Bun.spawn> }) => Promise<void>, prepare?: (page: Page) => Promise<unknown>) {
    const port = await freePort(), home = join(tmpdir(), `osmium-touch-${crypto.randomUUID()}`)
    mkdirSync(join(home, '.osm', 'chats'), { recursive: true })
    writeFileSync(join(home, '.osm', 'osm.yaml'), "agent:\n  model: 'invalid/model'\n  loop: 0\n")
    for (const { id, type, label, parent } of tabs) if (type === 'agent') writeFileSync(join(home, '.osm', 'chats', `${id}.json`), JSON.stringify({
        id, name: id, parent, title: label, renamed: label, cwd: home, updated: new Date().toISOString(), session: '', spec: 'invalid/model',
        rows: [{ kind: 'assistant', text: `${label}\n\n${table}\n\n${'more words to scroll past\n'.repeat(80)}` }],
    }))
    const kept = (kind: 'phone' | 'desk') => tabs.filter(tab => !tab.shut && !!tab.desk === (kind === 'desk')).map((tab, at) => ({ path: home, ...tab, at: at + 1 }))
    writeFileSync(join(home, '.osm', `tabs-${port}.json`), JSON.stringify({ places: {}, windows: Object.fromEntries((['phone', 'desk'] as const).filter(kind => kept(kind).length)
        .map(kind => [kind, { kind, current: kept(kind)[0]!.id, folded: [], saved: Date.now(), tabs: kept(kind) }])) }))
    const proc = await startServer(port, home)
    let it: Phone | undefined
    try { it = await open(port, 360, 800, prepare); await run({ ...it, port, home, proc }) }
    finally {
        await it?.context.close(); await stopServer(proc, port)
        for (let i = 0; i < 20; i++) try { rmSync(home, { recursive: true, force: true }); break } catch { Bun.sleepSync(50) }
    }
}

type Point = [number, number]
// events carry the time a finger would have taken, so a flick is as fast on a busy pc
let clock = 0
const send = (cdp: CDPSession, type: 'touchStart' | 'touchMove' | 'touchEnd', points: Point[], after = 16) =>
    cdp.send('Input.dispatchTouchEvent', { type, timestamp: clock += after / 1000, touchPoints: points.map(([x, y], id) => ({ x, y, id })) })
const down = (cdp: CDPSession, ...points: Point[]) => { clock = Math.max(clock, Date.now() / 1000); return send(cdp, 'touchStart', points) }
const up = (cdp: CDPSession, rest = 0) => send(cdp, 'touchEnd', [], rest + 8)
// a finger already down goes from one point to another
async function slide(cdp: CDPSession, [x, y]: Point, [toX, toY]: Point, ms = 160, steps = 8) {
    for (let i = 1; i <= steps; i++) { await send(cdp, 'touchMove', [[x + (toX - x) * i / steps, y + (toY - y) * i / steps]], ms / steps); await Bun.sleep(ms / steps) }
}
const drag = async (cdp: CDPSession, from: Point, to: Point, ms = 160, rest = 0) => { await down(cdp, from); await slide(cdp, from, to, ms); await Bun.sleep(rest); await up(cdp, rest) }
const press = async (cdp: CDPSession, at: Point, ms = 600) => { await down(cdp, at); await Bun.sleep(ms); await up(cdp, ms) }
const middle = async (page: Page, selector: string): Promise<Point> => {
    let box = null // a row can be redrawn as it is measured
    await ui.poll(async () => box = await page.locator(selector).first().boundingBox()).not.toBeNull()
    const { x, y, width, height } = box!
    return [x + width / 2, y + height / 2]
}
const sidebarLeft = (page: Page) => page.locator('aside').evaluate(el => el.getBoundingClientRect().left)
const isOpen = async (page: Page) => { await ui(page.locator('aside')).toHaveClass(/visible/); await ui.poll(() => sidebarLeft(page)).toBe(0) } // and has come to rest
const isShut = (page: Page) => ui(page.locator('aside')).not.toHaveClass(/visible/)
const title = (page: Page) => page.locator('#bar .title > span:first-child')
const frame = (page: Page) => page.frameLocator('.view.active iframe')
const ready = (page: Page) => ui(frame(page).locator('.assistant .table')).toBeVisible()

test('what a phone needs to install the app is served, and none of it is private', async () => {
    await phone(agents, async ({ page, port, home }) => {
        const get = (path: string) => fetch(base(port) + path)
        const manifest = await get('/manifest.webmanifest'), told = await manifest.json()
        expect(manifest.headers.get('content-type')).toContain('application/manifest+json')
        expect({ id: told.id, start: told.start_url, display: told.display }).toEqual({ id: '/', start: '/', display: 'standalone' })
        for (const { src, sizes } of told.icons) {
            const icon = await get(src), bytes = new DataView(await icon.arrayBuffer())
            expect(icon.headers.get('content-type')).toBe('image/png')
            expect(`${bytes.getUint32(16)}x${bytes.getUint32(20)}`).toBe(sizes)
        }
        const worker = await get('/sw.js')
        expect(worker.headers.get('content-type')).toContain('text/javascript')
        expect(await worker.text() + JSON.stringify(told)).not.toContain(home)
        await ui(page.locator('link[rel=manifest]')).toHaveAttribute('crossorigin', 'use-credentials')
        const { errors } = await (await page.context().newCDPSession(page)).send('Page.getAppManifest')
        expect(errors).toEqual([])
    })
})

test('without the pc a plain page says so, and gives way to the app once it answers', async () => {
    await phone(agents, async ({ page, port, home, proc }) => {
        await page.evaluate(() => navigator.serviceWorker.ready)
        await ui.poll(() => page.evaluate(() => !!navigator.serviceWorker.controller)).toBe(true)
        expect(await page.evaluate(() => caches.keys())).toEqual([])
        proc.kill(); await proc.exited // gone without a word, as when the pc loses its power
        await page.reload()
        await ui(page.getByRole('heading')).toHaveText("can't reach your pc")
        // a tunnel that is up while the pc is not answers for it
        const tunnel = Bun.serve({ port, hostname: '127.0.0.1', fetch: () => new Response('tunnel error', { status: 530 }) })
        await page.reload()
        await ui(page.getByRole('heading')).toHaveText("can't reach your pc")
        await tunnel.stop(true)
        const again = await startServer(port, home)
        try { await ui(page.locator('#bar')).toBeVisible({ timeout: 10_000 }) } finally { await page.goto('about:blank'); await stopServer(again, port) }
    })
}, 40_000)

test('quitting on the pc ends at that page too, where chrome does not let the app close itself', async () => {
    await phone(agents, async ({ page, port }) => {
        await page.evaluate(() => navigator.serviceWorker.ready)
        await page.goto(`${base(port)}/?again`) // a page with a past may not
        await ready(page)
        await fetch(`${base(port)}/quit`, { method: 'POST' })
        await ui(page.getByRole('heading')).toHaveText("can't reach your pc", { timeout: 15_000 })
    })
}, 40_000)

test('through the door it asks for the password first, works, and asks again once signed out', async () => {
    await phone([...agents, { id: 'shell', type: 'term', label: 'Shell' }], async ({ port, home }) => {
        await setPasswordHash(home, await hashPassword('a long enough one'))
        const door = openDoor({ port: 0, target: base(port), home })
        const signIn = async (page: Page) => { await page.locator('input[type=password]').fill('a long enough one'); await page.getByRole('button', { name: 'unlock' }).tap() }
        try {
            const { page, context } = await open(door.port, 360, 800, async page => { await page.goto(door.url); await signIn(page); await ui(page.locator('#bar')).toBeVisible() })
            try {
                expect(await page.evaluate(() => navigator.serviceWorker.ready.then(it => it.active!.scriptURL))).toBe(`${door.url}/sw.js`)
                await ui(page.locator('.view.active :is(.term, iframe)')).toHaveCount(1)
                await setPasswordHash(home, await hashPassword('a long enough one')) // which signs every device out
                door.sync()
                await ui(page.locator('input[type=password]')).toBeVisible({ timeout: 10_000 }) // an installed app has no button to load it again
                await signIn(page)
                await ui(page.locator('#bar')).toBeVisible()
            } finally { await context.close() }
        } finally { await door.close() }
    })
}, 40_000)

test('with a mouse nothing of this is there', async () => {
    await phone(agents, async ({ port }) => {
        const page = await browser.newPage({ viewport: { width: 900, height: 600 } })
        await page.goto(`${base(port)}/`)
        await ui(page.locator('.term')).toHaveCount(1)
        await ui(page.locator('#bar, #scrim, .keys, dialog.tab')).toHaveCount(0)
        expect(await page.evaluate(async () => (await navigator.serviceWorker.getRegistrations()).length)).toBe(0)
        expect(await page.locator('#views').evaluate(el => getComputedStyle(el).inset)).toBe('6px')
        // a folded branch and the mark beside it stay together on the right
        expect(await page.locator('aside .list').evaluate(list => {
            list.insertAdjacentHTML('beforeend', '<button class=row><span>First</span><span class=fold><span class="icon branch"></span>1</span><b>opus</b></button>')
            const [, fold, mark] = list.lastElementChild!.children
            return Math.round(mark!.getBoundingClientRect().left - fold!.getBoundingClientRect().right)
        })).toBe(6)
        await page.keyboard.press('Alt+Equal') // the size goes to the pc's settings, as before
        await ui.poll(() => fetch(`${base(port)}/shell.json`).then(r => r.json()).then(r => r.sizes.term)).toBe(16)
        await page.close()
    })
})

test('the sidebar follows a finger that starts anywhere, and stays or goes back by where it is let go', async () => {
    await phone(agents, async ({ page, cdp }) => {
        await ready(page)
        const wide = await page.locator('aside').evaluate(el => (el as HTMLElement).offsetWidth)
        expect(await sidebarLeft(page)).toBeLessThanOrEqual(-wide)
        await down(cdp, [120, 600]); await slide(cdp, [120, 600], [220, 604])
        expect(Math.abs(await sidebarLeft(page) - (100 - wide))).toBeLessThan(2) // under the finger, in the agent's own frame
        await up(cdp, 150)
        await isShut(page) // let go before half way
        await drag(cdp, [100, 600], [300, 604], 400, 150)
        await isOpen(page)
        await ui.poll(() => sidebarLeft(page)).toBe(0)
        await drag(cdp, [250, 500], [60, 500], 400, 150)
        await isShut(page)
        await drag(cdp, [100, 600], [190, 600], 60) // a flick needs no distance
        await isOpen(page)
        await page.touchscreen.tap(350, 400)
        await isShut(page)
        await page.locator('#bar .tabs').tap()
        await isOpen(page)
    })
})

test('a drag goes on while the list under the finger is redrawn', async () => {
    await phone(agents, async ({ page, cdp }) => {
        await ready(page)
        await page.locator('#bar .tabs').tap(); await isOpen(page)
        await ui.poll(() => sidebarLeft(page)).toBe(0)
        const at = await middle(page, 'aside [data-tab=two]')
        await down(cdp, at); await slide(cdp, at, [at[0] - 40, at[1]])
        await page.evaluate(() => { const row = document.querySelector('aside [data-tab=two]')!; window.postMessage({ agent: 'two', name: 'two', title: 'Second', busy: true }); return new Promise<void>(done => { const wait = () => row.isConnected ? setTimeout(wait, 5) : done(); wait() }) })
        await slide(cdp, [at[0] - 40, at[1]], [at[0] - 140, at[1]])
        expect(Math.abs(await sidebarLeft(page) + 140)).toBeLessThan(2)
        await up(cdp); await isShut(page)
    })
})

test('wide tables keep their sideways scroll, and pages their up and down', async () => {
    await phone(agents, async ({ page, cdp }) => {
        await ready(page)
        await frame(page).locator('.transcript').evaluate(el => { el.scrollTop = 0 })
        const wide = frame(page).locator('.assistant .table'), box = (await wide.boundingBox())!, y = box.y + box.height / 2
        const left = () => wide.evaluate(el => el.scrollLeft)
        await drag(cdp, [300, y], [100, y])
        await ui.poll(left).toBeGreaterThan(100)
        await isShut(page)
        await Bun.sleep(400) // the fling
        const before = await left()
        await drag(cdp, [100, y], [160, y], 300, 150)
        await ui.poll(left).toBeLessThan(before)
        await isShut(page)
        await wide.evaluate(el => { el.scrollLeft = 0 })
        await drag(cdp, [60, y], [320, y], 300, 150) // nothing left to scroll that way
        await isOpen(page)
        await page.touchscreen.tap(350, 400); await isShut(page)
        await ui.poll(() => sidebarLeft(page)).toBeLessThan(-200)
        await drag(cdp, [200, 650], [212, 350])
        await ui.poll(() => frame(page).locator('.transcript').evaluate(el => el.scrollTop)).toBeGreaterThan(150)
        await isShut(page)
    })
})

test('back closes one thing at a time, wherever the focus was', async () => {
    await phone(agents, async ({ page, cdp }) => {
        await ready(page)
        const back = () => page.keyboard.press('Escape') // on a pc escape makes the same close request
        await frame(page).getByRole('textbox', { name: 'message' }).tap()
        await drag(cdp, [100, 500], [300, 500], 300, 150); await isOpen(page)
        await back(); await isShut(page)
        await page.locator('#bar .tabs').tap(); await isOpen(page)
        await press(cdp, await middle(page, 'aside [data-tab=two]'))
        await ui(page.locator('dialog.tab')).toBeVisible()
        await back()
        await ui(page.locator('dialog.tab')).toBeHidden(); await isOpen(page)
        await back(); await isShut(page)
        await page.locator('#bar .add').tap()
        await ui(page.getByRole('dialog', { name: 'new tab' })).toBeVisible()
        await back()
        await ui(page.locator('dialog[open]')).toHaveCount(0)
    })
})

test('what was open in a tab that is left or closed does not go on taking back', async () => {
    const count = (page: Page) => page.addInitScript(() => {
        const shell = window as any, live = shell.live = new Set<object>()
        shell.CloseWatcher = class extends shell.CloseWatcher {
            constructor() { super(); live.add(this); (this as any).addEventListener('close', () => live.delete(this)) }
            destroy() { live.delete(this); super.destroy() }
        }
    })
    await phone(agents, async ({ page, cdp }) => {
        await ready(page)
        const live = () => page.evaluate(() => (window as any).live.size), plus = frame(page).getByRole('button', { name: 'attach a picture' })
        await plus.tap(); await ui.poll(live).toBe(1)
        await drag(cdp, [250, 22], [120, 22]); await ui(title(page)).toHaveText('Second')
        await ui.poll(live).toBe(0)
        await drag(cdp, [120, 22], [250, 22]); await ui(title(page)).toHaveText('First')
        await ui(plus).toHaveAttribute('aria-expanded', 'false')
        await plus.tap(); await ui.poll(live).toBe(1)
        await page.locator('#bar .title').tap()
        await page.getByRole('button', { name: /^close/ }).tap()
        await ui(title(page)).not.toHaveText('First')
        await ui.poll(live).toBe(0)
    }, count)
})

test('the top bar names the tab, shows its work, and changes tab by a swipe or a button', async () => {
    await phone(agents, async ({ page, cdp }) => {
        await ready(page)
        await ui(title(page)).toHaveText('First')
        const say = (message: object) => page.evaluate(message => window.postMessage(message), message)
        await say({ agent: 'one', name: 'one', title: 'First', model: 'claude/opus', busy: true })
        await ui(page.locator('#bar .title b.busy')).toHaveText('opus')
        await say({ agent: 'one', name: 'one', title: 'First', model: 'claude/opus', busy: false })
        await ui(page.locator('#bar .title b')).toHaveCount(0)
        await say({ agent: 'three', name: 'three', title: 'Third', unseen: true })
        await ui(page.locator('#bar .tabs')).toHaveClass(/news/)
        await drag(cdp, [250, 22], [120, 22]); await ui(title(page)).toHaveText('Second')
        await drag(cdp, [120, 22], [250, 22]); await ui(title(page)).toHaveText('First')
        await drag(cdp, [200, 22], [170, 22], 300, 150); await ui(title(page)).toHaveText('First') // too short
        await isShut(page)
        await page.locator('#bar .title').tap()
        await page.getByRole('button', { name: 'next' }).tap(); await ui(title(page)).toHaveText('Second')
        await page.locator('#bar .title').tap()
        await page.getByRole('button', { name: 'previous' }).tap(); await ui(title(page)).toHaveText('First')
    })
})

test('a long press on a tab renames or closes it, and does not also pick it', async () => {
    await phone(agents, async ({ page, cdp }) => {
        await ready(page)
        const rowsOf = () => page.locator('aside [data-tab]').evaluateAll(rows => rows.map(row => (row as HTMLElement).dataset.tab))
        await page.locator('#bar .tabs').tap(); await isOpen(page)
        await ui.poll(() => sidebarLeft(page)).toBe(0)
        await press(cdp, await middle(page, 'aside [data-tab=two]'))
        await ui(page.locator('dialog.tab p')).toHaveText('Second')
        await ui(title(page)).toHaveText('First')
        await page.getByRole('button', { name: /^close/ }).tap()
        await ui.poll(rowsOf).toEqual(['one', 'three'])
        await isOpen(page)
        await press(cdp, await middle(page, 'aside [data-tab=three]'))
        await page.getByRole('button', { name: 'rename' }).tap()
        const field = page.getByRole('textbox', { name: 'tab name' })
        await ui(field).toBeFocused()
        await field.fill('Renamed'); await page.keyboard.press('Enter')
        await ui(title(page)).toHaveText('Renamed'); await isShut(page)
    })
})

test('an agent whose parent is not here can be renamed, also with the agents folded away', async () => {
    await phone([{ id: 'child', type: 'agent', label: 'Child', parent: 'gone' }, ...agents], async ({ page }) => {
        await ready(page)
        await page.locator('#bar .tabs').tap(); await isOpen(page)
        await page.locator('aside .heading', { hasText: 'agents' }).tap()
        await ui(page.locator('aside [data-tab]')).toHaveCount(0)
        await page.touchscreen.tap(350, 400); await isShut(page)
        await ui.poll(() => sidebarLeft(page)).toBeLessThan(-200)
        await page.locator('#bar .title').tap()
        await page.getByRole('button', { name: 'rename' }).tap()
        const field = page.getByRole('textbox', { name: 'tab name' })
        await ui(field).toBeFocused()
        await field.fill('Renamed'); await page.keyboard.press('Enter')
        await ui(title(page)).toHaveText('Renamed')
    })
})

test('closing a tab from the list leaves the list open, also while its closed parent is on the way', async () => {
    await phone([{ id: 'child', type: 'agent', label: 'Child', parent: 'boss' }, { id: 'boss', type: 'agent', label: 'Boss', shut: true }, ...agents], async ({ page, cdp }) => {
        await ready(page)
        await page.locator('#bar .tabs').tap(); await isOpen(page)
        await ui.poll(() => sidebarLeft(page)).toBe(0)
        await press(cdp, await middle(page, 'aside [data-tab=child]'))
        await page.getByRole('button', { name: /^close/ }).tap()
        await ui(title(page)).toHaveText('Boss')
        await ui(page.locator('aside [data-tab=boss]')).toHaveClass(/selected/)
        await Bun.sleep(200); await isOpen(page)
    })
})

test('a pinch changes the text size, on this phone only, and so do two buttons', async () => {
    await phone(agents, async ({ page, cdp, port, home }) => {
        await ready(page)
        const size = () => frame(page).locator('.rows').evaluate(el => parseFloat(getComputedStyle(el).fontSize))
        await ui.poll(size).toBe(15)
        await down(cdp, [150, 400], [210, 400])
        for (let i = 1; i <= 8; i++) { await send(cdp, 'touchMove', [[150 - i * 4, 400], [210 + i * 4, 400]]); await Bun.sleep(16) }
        await up(cdp)
        await ui.poll(size).toBe(31) // 60 apart to 124
        expect(await page.evaluate(() => visualViewport!.scale)).toBe(1)
        await isShut(page)
        await page.locator('#bar .title').tap()
        for (let i = 0; i < 15; i++) await page.getByRole('button', { name: 'smaller text' }).tap()
        await ui(page.locator('dialog.tab output')).toHaveText('16')
        await ui.poll(size).toBe(16)
        expect(readFileSync(join(home, '.osm', 'osm.yaml'), 'utf8')).not.toContain('sizes')
        expect((await fetch(`${base(port)}/settings`).then(r => r.json())).size).toBe(14)
        await page.reload(); await ready(page)
        await ui.poll(size).toBe(16)
    })
})

test('picking a tab leaves the keyboard down, and a terminal gets the keys a phone lacks', async () => {
    const sent: string[] = []
    const watch = async (page: Page) => page.on('websocket', socket => {
        if (socket.url().includes('/term')) socket.on('framesent', ({ payload }) => { const { input } = JSON.parse(String(payload)); if (input) sent.push(input) })
    })
    await phone([...agents, { id: 'shell', type: 'term', label: 'Shell' }], async ({ page, cdp }) => {
        await ready(page)
        const typing = () => page.evaluate(() => {
            const inside = (doc: Document): Element | null => { const el = doc.activeElement; return el instanceof HTMLIFrameElement ? inside(el.contentDocument!) : el }
            return !!inside(document)?.matches('textarea, input, [contenteditable=true]')
        })
        expect(await typing()).toBe(false)
        for (const id of ['two', 'shell']) {
            await page.locator('#bar .tabs').tap(); await isOpen(page)
            await page.locator(`aside [data-tab=${id}]`).tap()
            await isShut(page)
            await Bun.sleep(150)
            expect(await typing()).toBe(false)
        }
        const key = (name: string) => page.locator('.view.active .keys').getByRole('button', { name, exact: true })
        await ui(key('esc')).toBeVisible()
        await ui.poll(() => page.locator('.view.active .xterm-rows').textContent(), { timeout: 15_000 }).toContain('PS ')
        sent.length = 0
        await page.locator('.view.active .xterm-screen').tap()
        expect(await typing()).toBe(true)
        const last = (count = 1) => ui.poll(() => JSON.stringify(sent.splice(-count)))
        await key('esc').tap(); await last().toBe(JSON.stringify(['\x1b']))
        expect(await typing()).toBe(true) // the keyboard stays up
        await key('tab').tap(); await last().toBe(JSON.stringify(['\t']))
        await key('up').tap(); await last().toBe(JSON.stringify(['\x1b[A']))
        await key('ctrl').tap(); await ui(key('ctrl')).toHaveAttribute('aria-pressed', 'true')
        await page.keyboard.insertText('c'); await last().toBe(JSON.stringify(['\x03']))
        await ui(key('ctrl')).toHaveAttribute('aria-pressed', 'false')
        await page.keyboard.insertText('c'); await last().toBe(JSON.stringify(['c']))
        await key('alt').tap(); await page.keyboard.insertText('b'); await last().toBe(JSON.stringify(['\x1bb']))
        await key('ctrl').tap(); await key('right').tap(); await last().toBe(JSON.stringify(['\x1b[1;5C']))
        await ui(key('ctrl')).toHaveAttribute('aria-pressed', 'false')
        // a whole word at once, by voice or a suggestion, is no key to hold ctrl with
        await key('ctrl').tap(); await page.keyboard.insertText('hello'); await last().toBe(JSON.stringify(['hello']))
        await ui(key('ctrl')).toHaveAttribute('aria-pressed', 'false')

        // android's keyboards compose: the word is not sent until it is done, or one of these keys follows it
        sent.length = 0
        await cdp.send('Input.imeSetComposition', { text: 'Get-Ch', selectionStart: 6, selectionEnd: 6 })
        await Bun.sleep(50); expect(sent).toEqual([])
        await key('tab').tap()
        await ui.poll(() => sent.join('')).toBe('Get-Ch\t')
        await Bun.sleep(100); expect(sent.join('')).toBe('Get-Ch\t') // once
        sent.length = 0
        await key('ctrl').tap()
        await cdp.send('Input.imeSetComposition', { text: 'u', selectionStart: 1, selectionEnd: 1 })
        await ui.poll(() => sent.join('')).toBe('\x15')
        await Bun.sleep(100); expect(sent.join('')).toBe('\x15')

        await page.evaluate(() => navigator.clipboard.writeText('echo pasted'))
        sent.length = 0
        await key('paste').tap()
        await ui.poll(() => sent.join('')).toContain('echo pasted')

        // holding an arrow repeats it, without a click at the end
        await Bun.sleep(100); sent.length = 0
        await page.evaluate(() => addEventListener('click', () => { document.body.dataset.clicked = 'yes' }, true))
        await press(cdp, await middle(page, '.view.active .keys [aria-label=left]'), 800)
        await Bun.sleep(150)
        const held = sent.length
        expect(held).toBeGreaterThan(2); expect(new Set(sent)).toEqual(new Set(['\x1b[D']))
        await Bun.sleep(200); expect(sent.length).toBe(held)
        expect(await page.evaluate(() => document.body.dataset.clicked)).toBeUndefined()
        // and ctrl lasts as long as the finger does
        await key('ctrl').tap(); sent.length = 0
        await press(cdp, await middle(page, '.view.active .keys [aria-label=right]'), 800)
        await ui(key('ctrl')).toHaveAttribute('aria-pressed', 'false')
        expect(sent.length).toBeGreaterThan(2); expect(new Set(sent)).toEqual(new Set(['\x1b[1;5C']))
    }, watch)
}, 40_000)

test('dragging a terminal scrolls its scrollback, and turns the wheel in a full screen program', async () => {
    const sent: string[] = []
    let print = (_: string) => {}
    // a shell of our own: windows 10 keeps a program's switch to the full screen from the page
    const stand = (page: Page) => page.routeWebSocket(/\/term/, socket => {
        print = text => socket.send(Buffer.from(text))
        socket.onMessage(raw => { const { input } = JSON.parse(String(raw)); if (input) sent.push(input) })
        print(Array.from({ length: 300 }, (_, i) => `line ${i + 1}`).join('\r\n'))
    })
    await phone([{ id: 'shell', type: 'term' }], async ({ page, cdp }) => {
        const screen = () => page.locator('.xterm-rows').innerText(), top = async () => Number(/line (\d+)/.exec(await screen())![1])
        await ui.poll(screen).toContain('line 300')
        await drag(cdp, [180, 300], [184, 600], 300, 150)
        await ui.poll(screen).not.toContain('line 300')
        await isShut(page)
        const at = await top()
        await drag(cdp, [180, 300], [180, 600], 80) // let go moving, it goes on by itself
        await ui.poll(async () => at - await top()).toBeGreaterThan(40) // the finger alone moves it about 20
        await drag(cdp, [80, 400], [300, 400], 300, 150); await isOpen(page) // sideways is still the sidebar's
        await page.touchscreen.tap(350, 400); await isShut(page) // where the terminal's scrollbar is, under the shade
        await ui.poll(() => sidebarLeft(page)).toBeLessThan(-200)
        expect(sent).toEqual([])
        print('\x1b[?1049h')
        await ui.poll(screen).not.toContain('line')
        await drag(cdp, [180, 500], [180, 350], 300, 150)
        await ui.poll(() => sent.length).toBeGreaterThan(3)
        expect(new Set(sent)).toEqual(new Set(['\x1b[B']))
        sent.length = 0
        print('\x1b[?1000h\x1b[?1006h') // a program that takes the mouse gets turns of the wheel
        await Bun.sleep(100)
        await drag(cdp, [180, 350], [180, 500], 300, 150)
        await ui.poll(() => sent.length).toBeGreaterThan(1)
        expect(sent.every(input => input.startsWith('\x1b[<64;'))).toBe(true)
        // a paste from android's own menu lets go of ctrl, a program's question does not
        sent.length = 0
        const ctrl = page.locator('.keys').getByRole('button', { name: 'ctrl' })
        await ctrl.tap(); print('\x1b[?2004h\x1b[c')
        await ui.poll(() => sent.length).toBe(1)
        await ui(ctrl).toHaveAttribute('aria-pressed', 'true')
        await page.locator('.xterm-helper-textarea').evaluate(field => {
            const clipboardData = new DataTransfer()
            clipboardData.setData('text/plain', 'words')
            field.dispatchEvent(new ClipboardEvent('paste', { clipboardData, bubbles: true, cancelable: true }))
        })
        await ui.poll(() => sent.at(-1)).toBe('\x1b[200~words\x1b[201~')
        await ui(ctrl).toHaveAttribute('aria-pressed', 'false')
    }, stand)
})

test('the sidebar lists agents running elsewhere, and a tap opens one here', async () => {
    await phone([...agents, { id: 'far', type: 'agent', label: 'work on the pc', desk: true }], async ({ page, port }) => {
        await ready(page)
        const desk = await browser.newPage({ viewport: { width: 900, height: 600 } })
        await desk.goto(`${base(port)}/`); await ready(desk)
        await page.locator('#bar .tabs').tap(); await isOpen(page)
        const heading = page.locator('aside .heading', { hasText: 'running elsewhere' }), row = page.locator('aside .row', { hasText: 'work on the pc' })
        await ui(heading).toBeVisible()
        await ui(row).toHaveText('far · work on the pc')
        await ui(page.locator('aside .heading:has-text("running elsewhere") + .row + .row:not(.heading)')).toHaveCount(0) // the first has a tab here
        await row.tap()
        await isShut(page)
        await ui(title(page)).toHaveText('work on the pc')
        await page.locator('#bar .tabs').tap()
        await ui(heading).toHaveCount(0)
        await ui(page.locator('aside [data-tab=far]')).toHaveCount(1)
        await ui(desk.locator('aside [data-tab=far]')).toHaveCount(1) // which keeps its own
        // one at work comes by itself
        await frame(desk).getByRole('textbox', { name: 'message' }).fill('wait'); await desk.keyboard.press('Enter')
        await ui(page.locator('aside [data-tab=far] b.busy')).toHaveCount(1)
        await desk.close()
    })
})

test('a file opens to be read, and is saved by a button', async () => {
    const file = join(tmpdir(), `osmium-touch-${crypto.randomUUID()}.txt`)
    writeFileSync(file, 'before')
    try {
        await phone([{ id: 'file', type: 'edit', path: file }, ...agents], async ({ page, cdp }) => {
            const text = frame(page).locator('.cm-content')
            await ui(text).toHaveText('before')
            await Bun.sleep(200)
            await ui(text).not.toBeFocused()
            expect(await text.evaluate(el => parseFloat(getComputedStyle(el).fontSize))).toBe(13)
            await text.tap(); await page.keyboard.insertText('and after ')
            await page.locator('#bar .save').tap()
            await ui.poll(() => existsSync(file) && readFileSync(file, 'utf8')).toContain('and after')
            await drag(cdp, [100, 500], [300, 500], 300, 150); await isOpen(page)
        })
    } finally { rmSync(file, { force: true }) }
})

test('everything to tap is big enough, and fits', async () => {
    await phone([...agents, { id: 'shell', type: 'term', label: 'Shell' }], async ({ page }) => {
        await ready(page)
        const small = (selector: string) => page.locator(selector).evaluateAll(list => list.filter(el => (el as HTMLElement).offsetParent).map(el => ({ name: el.textContent || el.getAttribute('aria-label'), box: el.getBoundingClientRect() }))
            .filter(({ box }) => box.width < 44 || box.height < 44 || box.left < 0 || box.right > innerWidth || box.bottom > innerHeight).map(({ name, box }) => `${name} ${box.width}x${box.height}`))
        expect(await small('#bar button')).toEqual([])
        await page.locator('#bar .title').tap(); await ui(page.locator('dialog.tab')).toBeVisible()
        await Bun.sleep(300); expect(await small('dialog.tab button')).toEqual([])
        await page.keyboard.press('Escape')
        await page.locator('#bar .add').tap(); await Bun.sleep(300)
        expect(await small('dialog[open] button')).toEqual([])
        await page.keyboard.press('Escape')
        await page.locator('#bar .tabs').tap(); await isOpen(page)
        await ui.poll(() => sidebarLeft(page)).toBe(0)
        expect(await small('aside button')).toEqual([])
        await page.locator('aside [data-tab=shell]').tap(); await isShut(page)
        // nine keys share the width: at 360 they are 40 wide, and taller to make up for it
        const keys = await page.locator('.view.active .keys button').evaluateAll(list => list.map(el => el.getBoundingClientRect()).map(({ width, height, right }) => ({ width, height, right })))
        expect(keys).toHaveLength(9)
        for (const { width, height, right } of keys) { expect(width).toBeGreaterThanOrEqual(40); expect(height).toBeGreaterThanOrEqual(48); expect(right).toBeLessThanOrEqual(360) }
        // with the keyboard up the page is shorter, and the keys sit right above it
        await page.setViewportSize({ width: 360, height: 470 })
        await ui.poll(() => page.locator('.view.active .keys').evaluate(el => el.getBoundingClientRect().bottom)).toBe(470)
    })
})
