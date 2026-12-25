// the agent page's message box on a phone
import { afterAll, beforeAll, expect, test } from 'bun:test'
import { chromium, devices, expect as ui, type Browser, type Page } from '@playwright/test'
import { rm } from 'node:fs/promises'
import { join } from 'node:path'
import { tmpdir } from 'node:os'
import { serveAgent } from '../server'
import { Models } from '../models'
import { fixture } from './fixture'

const home = join(tmpdir(), `osmium-phone-test-${crypto.randomUUID()}`)
let app: ReturnType<typeof serveAgent>, browser: Browser
beforeAll(async () => {
    await Bun.write(`${home}/.osm/osm.yaml`, 'agent:\n  loop: 0\n')
    app = serveAgent({ port: 0, home, launch: fixture, models: new Models({ home, ids: [], env: {} }) })
    browser = await chromium.launch()
})
afterAll(async () => { await browser.close(); await app.stop(); await rm(home, { recursive: true, force: true }) })

async function phone(run: (page: Page) => Promise<void>, width = 360, height = 800) {
    const context = await browser.newContext({ ...devices['Galaxy S24'], viewport: { width, height } })
    context.setDefaultTimeout(5000) // or one missing button takes the whole browser with it
    try {
        const page = await context.newPage()
        await page.goto(`${app.server.url}?${new URLSearchParams({ id: crypto.randomUUID(), cwd: home })}`)
        await ui(field(page)).toBeVisible()
        await run(page)
    } finally { await context.close() }
}
const field = (page: Page) => page.getByRole('textbox', { name: 'message' })
const go = (page: Page) => page.locator('.composer .send')
const say = async (page: Page, text: string) => { await ui(go(page)).toHaveText('send'); await field(page).tap(); await page.keyboard.insertText(text); await Bun.sleep(400); await go(page).tap() } // two taps closer than that are one
async function press(page: Page, selector: string, ms = 600) {
    const box = (await page.locator(selector).boundingBox())!, cdp = await page.context().newCDPSession(page)
    await cdp.send('Input.dispatchTouchEvent', { type: 'touchStart', touchPoints: [{ x: box.x + box.width / 2, y: box.y + box.height / 2 }] })
    await Bun.sleep(ms)
    await cdp.send('Input.dispatchTouchEvent', { type: 'touchEnd', touchPoints: [] })
}

test('the keyboard waits to be asked for, enter makes a new line, and the button sends', async () => {
    await phone(async page => {
        await Bun.sleep(200)
        await ui(field(page)).not.toBeFocused()
        await field(page).tap()
        await page.keyboard.insertText('hello'); await page.keyboard.press('Enter'); await page.keyboard.insertText('there')
        await ui(field(page)).toHaveValue('hello\nthere')
        await ui(page.locator('.user')).toHaveCount(0)
        await go(page).tap()
        await ui(page.locator('.user')).toHaveText('hello\nthere')
        await ui(field(page)).toHaveValue('')
        await ui(field(page)).not.toBeFocused() // the reply gets the whole screen
        await ui(page.locator('.assistant').last()).toHaveText('finished')
    })
})

test('a long press on send, or the queue button, waits for the end of the turn', async () => {
    await phone(async page => {
        await ui(page.getByRole('button', { name: 'queue' })).toHaveCount(0)
        await say(page, 'wait')
        await ui(page.locator('.assistant').last()).toHaveText('working')
        await field(page).tap(); await page.keyboard.insertText('by press')
        await press(page, '.composer .send')
        await ui(page.locator('.queued')).toHaveCount(1)
        await ui(page.locator('.queued')).toContainText('by press')
        await Bun.sleep(500) // a click after it would have stopped the turn
        await ui(page.locator('.user')).toHaveCount(1)
        await ui(go(page)).toHaveText('thinking')
        await field(page).tap(); await page.keyboard.insertText('by button')
        await page.getByRole('button', { name: 'queue' }).tap()
        await ui(page.locator('.queued')).toHaveCount(2)
        await press(page, '.composer .send') // nothing to queue, and not a stop either
        await Bun.sleep(200)
        await ui(go(page)).toHaveText('thinking')
        await ui(page.locator('.queued')).toHaveCount(2)
    })
})

test('pictures come from the gallery or the camera, and a large one is made smaller', async () => {
    await phone(async page => {
        await page.getByRole('button', { name: 'attach a picture' }).tap()
        const gallery = page.getByRole('button', { name: 'gallery' }), camera = page.getByRole('button', { name: 'camera' })
        await ui(camera).toBeVisible()
        const [taken] = await Promise.all([page.waitForEvent('filechooser'), camera.tap()])
        expect(await taken.element().evaluate(el => [(el as Element).getAttribute('capture'), (el as Element).getAttribute('accept')])).toEqual(['environment', 'image/*'])
        const photo = Buffer.from((await page.evaluate(() => {
            const canvas = document.createElement('canvas'); canvas.width = 4000; canvas.height = 3000
            canvas.getContext('2d')!.fillRect(0, 0, 2000, 3000)
            return canvas.toDataURL('image/jpeg')
        })).split(',')[1]!, 'base64')
        await taken.setFiles({ name: 'photo.jpg', mimeType: 'image/jpeg', buffer: photo })
        const kept = page.locator('.attached img')
        await ui(kept).toHaveCount(1)
        expect(await kept.first().evaluate(async el => { await (el as HTMLImageElement).decode(); return [(el as HTMLImageElement).naturalWidth, (el as HTMLImageElement).naturalHeight, (el as HTMLImageElement).src.slice(0, 15)] })).toEqual([2048, 1536, 'data:image/jpeg'])
        await ui(camera).toHaveCount(0) // the choice is made
        await page.getByRole('button', { name: 'attach a picture' }).tap()
        const [picked] = await Promise.all([page.waitForEvent('filechooser'), gallery.tap()])
        expect(picked.isMultiple()).toBe(true)
        const dot = Buffer.from('iVBORw0KGgoAAAANSUhEUgAAAAEAAAABCAYAAAAfFcSJAAAADUlEQVR42mNk+M9QDwADhgGAWjR9awAAAABJRU5ErkJggg==', 'base64')
        await picked.setFiles([{ name: 'a.png', mimeType: 'image/png', buffer: dot }, { name: 'b.png', mimeType: 'image/png', buffer: dot }])
        await ui(kept).toHaveCount(3)
        await go(page).tap()
        await ui(page.locator('.user img')).toHaveCount(3)
        await ui(kept).toHaveCount(0)
    })
})

test('a button opens the model picker, and back, a tap beside it or a choice closes it without the keyboard', async () => {
    await phone(async page => {
        const button = page.getByRole('button', { name: 'model', exact: true }), picker = page.locator('.picker')
        await ui(button).toHaveText('Small')
        await button.tap()
        await ui(picker).toBeVisible()
        await page.evaluate(() => (document.activeElement as HTMLElement).blur()) // the picker has a key handler of its own, which back does not reach
        await page.keyboard.press('Escape')
        await ui(picker).toHaveCount(0)
        await ui(field(page)).not.toBeFocused()
        await button.tap(); await ui(picker).toBeVisible()
        await page.touchscreen.tap(180, 40) // it covers its own button
        await ui(picker).toHaveCount(0)
        await button.tap()
        await page.getByRole('option', { name: 'Sonnet' }).tap()
        await ui(picker).toHaveCount(0)
        await ui(field(page)).not.toBeFocused()
        await ui.poll(() => fetch(`${app.server.url}running`).then(r => r.json()).then(list => list.map((agent: { model: string }) => agent.model))).toContain('claude/sonnet')
        // and what the attach button opened
        await page.getByRole('button', { name: 'attach a picture' }).tap()
        await ui(page.getByRole('button', { name: 'camera' })).toBeVisible()
        await page.keyboard.press('Escape')
        await ui(page.getByRole('button', { name: 'camera' })).toHaveCount(0)
    })
})

test('everything to tap is big enough and on screen, with the keyboard up too', async () => {
    const measure = (page: Page) => () => page.locator('.surface button:visible, .surface textarea:visible').evaluateAll(list => list.map(el => ({ name: el.textContent || el.getAttribute('aria-label'), box: el.getBoundingClientRect() }))
        .filter(({ box }) => box.width < 44 || box.height < 44 || box.left < 0 || box.right > innerWidth + .5 || box.bottom > innerHeight + .5).map(({ name, box }) => `${name} ${box.width}x${box.height} at ${box.left},${box.top}`))
    for (const [width, height] of [[360, 800], [800, 360]] as const) await phone(async page => { // on its side too
        await page.getByRole('button', { name: 'model', exact: true }).tap()
        await ui(page.locator('.picker-model').first()).toBeVisible()
        expect(await measure(page)()).toEqual([])
        await page.getByRole('option', { name: 'Opus' }).tap()
        await ui(page.locator('.picker')).toHaveCount(0)
    }, width, height)
    for (const width of [360, 412]) await phone(async page => {
        const small = measure(page)
        await say(page, 'permissions'); await ui(page.locator('.permission')).toBeVisible()
        expect(await small()).toEqual([])
        await page.getByRole('button', { name: 'allow', exact: true }).tap()
        await say(page, 'questions'); await ui(page.locator('.questions')).toBeVisible()
        expect(await small()).toEqual([])
        await page.getByRole('button', { name: 'skip' }).tap()
        await say(page, 'wait')
        await ui(page.locator('.assistant').last()).toHaveText('working')
        await field(page).tap(); await page.keyboard.insertText('a line that is long enough to wrap over to the next one\nand another')
        await page.setViewportSize({ width, height: 470 }) // what is left above a keyboard
        expect(await small()).toEqual([])
        // the end stays in view. three heights rounded on their own can be a few pixels out
        await ui.poll(() => page.locator('.transcript').evaluate(el => el.scrollHeight - el.scrollTop - el.clientHeight)).toBeLessThan(4)
    }, width)
})

test('with a mouse the message box is as it was', async () => {
    const page = await browser.newPage({ viewport: { width: 900, height: 600 } })
    await page.goto(`${app.server.url}?${new URLSearchParams({ id: crypto.randomUUID(), cwd: home })}`)
    await ui(field(page)).toBeFocused()
    await ui(page.locator('.composer button')).toHaveCount(1)
    await ui(page.locator('input[type=file]')).toHaveCount(0)
    await field(page).fill('hello'); await field(page).press('Enter')
    await ui(page.locator('.user')).toHaveText('hello')
    await ui(field(page)).toBeFocused()
    await page.close()
})
