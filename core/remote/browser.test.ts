import { expect, test } from 'bun:test'
import { chromium, expect as ui } from '@playwright/test'
import { mkdirSync, mkdtempSync, rmSync } from 'node:fs'
import { tmpdir } from 'node:os'
import { join, resolve } from 'node:path'
import { serveAgent } from '../agent/web/server'
import { fixture } from '../agent/web/tests/fixture'
import { openDoor } from './door'
import { setPassword } from './password'

const home = () => mkdtempSync(join(tmpdir(), 'osmium-browser-'))
const cleanup = (dir: string) => rmSync(dir, { recursive: true, force: true })
const PASSWORD = 'correct horse battery'

async function freePort() {
    const probe = Bun.serve({ hostname: '127.0.0.1', port: 0, fetch: () => new Response('') })
    const port = probe.port!
    await probe.stop(true)
    return port
}

async function signIn(page: any, address: string) {
    await page.goto(address)
    await page.locator('input[name=password]').fill(PASSWORD)
    await page.locator('button[type=submit]').click()
}

test('a whole agent turn goes through the door in a real browser', async () => {
    const dir = home()
    mkdirSync(join(dir, 'work'))
    await setPassword(dir, PASSWORD)
    const app = serveAgent({ port: 0, home: dir, launch: fixture })
    const door = openDoor({ port: 0, target: app.server.url.href, home: dir })
    const browser = await chromium.launch()
    try {
        const page = await browser.newPage()
        const id = crypto.randomUUID()
        const work = join(dir, 'work')
        await signIn(page, `${door.url}/?${new URLSearchParams({ id, cwd: work })}`)
        const box = page.getByRole('textbox', { name: 'message', exact: true })
        await ui(box).toBeVisible({ timeout: 15_000 })
        await box.fill('hello through the door')
        await box.press('Enter')
        await ui(page.locator('.assistant').filter({ hasText: 'hello world' }).first()).toBeVisible({ timeout: 15_000 })
        await ui(page.locator('.user').last()).toContainText('hello through the door')
        await ui(page.locator('.error')).toHaveCount(0)
        await ui(page.getByRole('button', { name: 'send', exact: true })).toBeVisible({ timeout: 15_000 })
        const cookies = await page.context().cookies()
        expect(cookies.some(cookie => cookie.name === 'osmium_session' && cookie.httpOnly)).toBe(true)
    } finally {
        await browser.close()
        await door.close()
        await app.stop()
        cleanup(dir)
    }
}, 30_000)

test('a terminal opens and runs a command through the door in a real browser', async () => {
    const dir = home()
    await setPassword(dir, PASSWORD)
    const serverPort = await freePort(), doorPort = await freePort()
    const proc = Bun.spawn([process.execPath, resolve(import.meta.dir, '../shell/server.ts')], {
        cwd: dir, env: { ...process.env, OSM_PORT: String(serverPort), USERPROFILE: dir, HOME: dir },
        stdin: 'ignore', stdout: 'ignore', stderr: 'ignore', windowsHide: true,
    })
    const health = async () => fetch(`http://127.0.0.1:${serverPort}/health`, { signal: AbortSignal.timeout(400) }).then(r => r.ok, () => false)
    for (let i = 0; i < 100 && !await health(); i++) await Bun.sleep(100)
    expect(await health()).toBe(true)
    const door = openDoor({ port: doorPort, target: `http://127.0.0.1:${serverPort}`, home: dir })
    const browser = await chromium.launch()
    try {
        const page = await browser.newPage()
        await signIn(page, `${door.url}/`)
        await ui(page.locator('.xterm-rows')).toContainText('PS', { timeout: 15_000 })
        await page.locator('.xterm-screen').click()
        await page.keyboard.type("Write-Output ('BROWSER' + '_OK_123')")
        await page.keyboard.press('Enter')
        await ui(page.locator('.xterm-rows')).toContainText('BROWSER_OK_123', { timeout: 15_000 })
    } finally {
        await browser.close()
        await door.close()
        await fetch(`http://127.0.0.1:${serverPort}/quit`, { method: 'POST' }).catch(() => {})
        const exited = await Promise.race([proc.exited.then(() => true), Bun.sleep(3000).then(() => false)])
        if (!exited && proc.exitCode === null) proc.kill()
        await proc.exited.catch(() => {})
        cleanup(dir)
    }
}, 30_000)
