import { afterAll, beforeAll, expect, test } from 'bun:test'
import { chromium, expect as ui, type Browser } from '@playwright/test'
import { mkdtemp, rm } from 'node:fs/promises'
import { tmpdir } from 'node:os'
import { join } from 'node:path'
import { pathToFileURL } from 'node:url'
import { serveEditor } from './server'
import { modelURL } from './model'

const server = serveEditor(0)
let browser: Browser, dir: string
beforeAll(async () => {
    browser = await chromium.launch()
    dir = await mkdtemp(join(tmpdir(), 'osm-model-'))
})
afterAll(async () => {
    await browser.close()
    await server.stop(true)
    await rm(dir, { recursive: true })
})

test('routes models without changing ordinary web urls', () => {
    expect(modelURL('https://example.com/part.STEP?download=1')).toContain('/model?url=')
    expect(modelURL('https://example.com/part.stp')).toContain('/model?url=')
    expect(modelURL('https://example.com/')).toBeNull()
    expect(modelURL('about:blank')).toBeNull()
    expect(modelURL('file:///tmp/index.html')).toBeNull()
})

for (const ext of ['glb', 'step', 'stp']) test(`renders ${ext}, orbits, zooms, fits, and resizes`, async () => {
    const path = join(dir, `part & # café.${ext.toUpperCase()}`)
    await Bun.write(path, Bun.file(`${import.meta.dir}/fixtures/${ext === 'glb' ? 'box.glb' : 'cube.step'}`))
    const page = await browser.newPage({ viewport: { width: 800, height: 600 } })
    const errors: string[] = []
    page.on('pageerror', error => errors.push(error.message))
    try {
        await page.goto(modelURL(pathToFileURL(path).href, server.url.href)!)
        await page.waitForSelector('#model[data-state="loaded"]', { timeout: 45000 })
        expect(await page.title()).toBe(path.split('/').at(-1)!)
        const canvas = page.locator('canvas')
        const initial = await canvas.screenshot()
        await page.mouse.move(400, 300)
        await page.mouse.down()
        await page.mouse.move(510, 350, { steps: 10 })
        await page.mouse.up()
        expect((await canvas.screenshot()).equals(initial)).toBe(false)
        const rotated = await canvas.screenshot()
        await page.mouse.wheel(0, -200)
        expect((await canvas.screenshot()).equals(rotated)).toBe(false)
        await page.getByRole('button', { name: 'fit', exact: true }).click()
        await page.setViewportSize({ width: 640, height: 480 })
        await ui.poll(() => canvas.boundingBox()).toMatchObject({ width: 640, height: 480 })
        expect(errors).toEqual([])
    } finally { await page.close() }
}, 60000)

test('shows a load error for corrupt models and missing files', async () => {
    const path = join(dir, 'broken.glb')
    await Bun.write(path, 'invalid model')
    const page = await browser.newPage()
    try {
        for (const file of [path, join(dir, 'missing.glb')]) {
            await page.goto(modelURL(pathToFileURL(file).href, server.url.href)!)
            await page.waitForSelector('#model[data-state="failed"]')
            expect(await page.getByRole('button', { name: 'fit', exact: true }).isDisabled()).toBe(true)
            expect(await page.locator('#model').innerText()).toContain('Failed')
        }
    } finally { await page.close() }
})

test('loads a model url', async () => {
    const file = new URL('/model-file/box.glb', server.url)
    file.searchParams.set('path', `${import.meta.dir}/fixtures/box.glb`)
    const page = await browser.newPage()
    try {
        await page.goto(modelURL(file.href, server.url.href)!)
        await page.waitForSelector('#model[data-state="loaded"]')
        expect(await page.title()).toBe('box.glb')
    } finally { await page.close() }
})

test('the shared server still opens and saves text editors', async () => {
    const path = join(dir, 'notes.txt')
    await Bun.write(path, 'before')
    const page = await browser.newPage()
    try {
        await page.goto(new URL(`/?${new URLSearchParams({ path })}`, server.url).href)
        const editor = page.locator('.cm-content')
        await editor.fill('after')
        await Promise.all([
            page.waitForResponse(response => response.url().includes('/file?') && response.request().method() === 'POST'),
            editor.press('ControlOrMeta+s'),
        ])
        expect(await Bun.file(path).text()).toBe('after')
    } finally { await page.close() }
})

test('terminals run a shell, and only for our own pages', async () => {
    const pty = `pty?${new URLSearchParams({ id: 'one', cwd: dir, cols: '80', rows: '24' })}`
    const foreign = await fetch(new URL(pty, server.url), { method: 'POST', headers: { origin: 'https://example.com' } })
    expect(foreign.status).toBe(403)
    const ws = new WebSocket(new URL(pty, server.url.href.replace('http', 'ws')))
    ws.binaryType = 'arraybuffer'
    let output = '', pid = 0
    ws.onmessage = ({ data }) => { if (typeof data === 'string') pid = JSON.parse(data).pid; else output += new TextDecoder().decode(data) }
    await new Promise(resolve => { ws.onopen = resolve })
    ws.send(new TextEncoder().encode('echo $((40 + 2))-ok; exit\n'))
    await new Promise(resolve => { ws.onclose = resolve })
    expect(pid).toBeGreaterThan(0)
    expect(output).toContain('42-ok')
})
