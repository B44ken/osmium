import { afterAll, beforeAll, expect, test } from "bun:test"
import { chromium, expect as ui, type Browser, type Locator, type Page } from "@playwright/test"
import { mkdir, rm, utimes } from "node:fs/promises"
import { serveAgent } from "../server"
import { Session } from "../session"
import { nameFor, primer } from "../peers"
import { fixture } from "./fixture"
import type { Launch } from "../../launch"

const home = `/tmp/osmium-agent-test-${crypto.randomUUID()}`
let app: ReturnType<typeof serveAgent>, browser: Browser
beforeAll(async () => {
    await Bun.write(`${home}/.osm/osm.yaml`, 'font:\n  sizes:\n    agent: 13\nagent:\n  keys:\n    preserved: secret-test-value\n')
    app = serveAgent({ port: 0, home, launch: fixture })
    browser = await chromium.launch()
})
afterAll(async () => { await browser.close(); await app.stop(); await rm(home, { recursive: true }) })

async function pageFor(id: string = crypto.randomUUID(), origin = app.server.url.toString()) {
    const page = await browser.newPage({ viewport: { width: 900, height: 600 } })
    await page.goto(`${origin}?${new URLSearchParams({ id, cwd: home })}`)
    await ui(page.getByRole('textbox', { name: 'message' })).toBeFocused()
    return { page, id }
}
const say = async (page: Awaited<ReturnType<typeof pageFor>>['page'], text: string) => {
    await page.getByRole('textbox', { name: 'message' }).fill(text)
    await page.getByRole('textbox', { name: 'message' }).press('Enter')
}
const queueSay = async (page: Awaited<ReturnType<typeof pageFor>>['page'], text: string) => {
    await page.getByRole('textbox', { name: 'message' }).fill(text)
    await page.getByRole('textbox', { name: 'message' }).press('Control+Enter')
}
const agentApi = async (base: string | URL, body: any) => {
    const response = await fetch(`${base}agents`, { method: 'POST', headers: { 'content-type': 'application/json' }, body: JSON.stringify(body) })
    return { status: response.status, body: await response.json() }
}

test('localhost settings and chat work; foreign hosts and origins are rejected', async () => {
    const localhost = `http://localhost:${app.server.port}/`
    for (const origin of [app.server.url.origin, new URL(localhost).origin]) {
        const settings = await fetch(`${origin}/settings`, { headers: { origin } })
        expect(settings.status).toBe(200)
        expect((await settings.json()).home).toBe(home)
        const forbidden = await fetch(`${origin}/settings`, { headers: { origin: 'https://other.example' } })
        expect(forbidden.status).toBe(403)
    }
    // a tunnel reaches the server on 127.0.0.1 at another port, and the page's origin is that same address
    const tunnel = await fetch(`${app.server.url}settings`, { headers: { host: '127.0.0.1:9000', origin: 'http://127.0.0.1:9000' } })
    expect(tunnel.status).toBe(200)
    // localhost on any port too, but the origin still has to be its own
    const anyPort = await fetch(`${app.server.url}settings`, { headers: { host: 'localhost:1', origin: 'http://localhost:1' } })
    expect(anyPort.status).toBe(200)
    const wrongOrigin = await fetch(`${app.server.url}settings`, { headers: { host: 'localhost:1', origin: 'http://localhost:2' } })
    expect(wrongOrigin.status).toBe(403)
    const foreignHost = await fetch(`${app.server.url}settings`, { headers: { host: `other.example:${app.server.port}` } })
    expect(foreignHost.status).toBe(403)
    const lookalike = await fetch(`${app.server.url}settings`, { headers: { host: `127.0.0.1.evil.example:${app.server.port}`, origin: `http://127.0.0.1.evil.example:${app.server.port}` } })
    expect(lookalike.status).toBe(403)
    const { page } = await pageFor(crypto.randomUUID(), localhost)
    await say(page, 'hello')
    await ui(page.locator('.assistant').last()).toHaveText('finished')
    await page.close()
})

test('/running lists every live agent with its busy state, model and parent', async () => {
    const other = serveAgent({ port: 0, home, launch: fixture, loop: 10 })
    try {
        const { page, id } = await pageFor(crypto.randomUUID(), other.server.url.toString())
        await ui.poll(() => other.sessions.has(id)).toBe(true)
        const session = await other.sessions.get(id)!
        await ui.poll(() => session.spec).toBeTruthy()
        const running = () => fetch(`${other.server.url}running`).then(r => r.json()) as Promise<any[]>
        expect(await running()).toEqual([{ id, name: session.name, title: '', cwd: session.cwd, model: 'fixture/model', busy: false }])

        await agentApi(other.server.url, { action: 'rename', name: session.name, text: 'Mine' })
        expect((await running())[0].title).toBe('Mine')

        // working, then queued messages, then looping all count as busy
        await say(page, 'wait')
        await ui(page.locator('.assistant')).toHaveText('working')
        expect((await running())[0].busy).toBe(true)
        await agentApi(other.server.url, { action: 'message', name: session.name, text: 'later', from: 'nova' })
        expect(session.state.queued).toHaveLength(1)
        expect((await running())[0].busy).toBe(true)
        await page.getByRole('button', { name: 'thinking', exact: true }).click()
        await ui.poll(() => session.status).toBe('idle')
        await ui(page.locator('.assistant').last()).toHaveText('finished')
        expect(session.state.loop).toBe(true)
        expect((await running())[0].busy).toBe(true)   // still looping
        await agentApi(other.server.url, { action: 'end_loop', name: session.name })
        await ui.poll(async () => (await running())[0].busy).toBe(false)

        // a question waiting for an answer is busy too, even when the turn has ended and the loop is off
        await say(page, 'ask later')
        await ui(page.locator('.questions')).toHaveCount(1)
        await ui.poll(() => session.status).toBe('idle')
        await agentApi(other.server.url, { action: 'end_loop', name: session.name })
        expect((await running())[0].busy).toBe(true)
        await page.getByRole('button', { name: 'skip', exact: true }).click()
        await ui.poll(async () => (await running())[0].busy).toBe(false)

        // a child started by another agent carries its parent id
        const started = await agentApi(other.server.url, { action: 'start', text: 'hi', from: session.name })
        expect(started.status).toBe(200)
        const child = await [...other.sessions.values()].at(-1)!
        expect(started.body.name).toBe(child.name)
        await ui.poll(async () => (await running()).length).toBe(2)
        await ui.poll(async () => (await running()).find(agent => agent.id === child.id)?.model).toBe('fixture/model')
        const kid = (await running()).find(agent => agent.id === child.id)!
        expect(kid).toMatchObject({ id: child.id, name: child.name, parent: id, title: '', cwd: child.cwd, model: 'fixture/model' })
        await page.close()
    } finally { await other.stop() }
}, 20_000)

test('streaming, pending input, transcript save and reconnect', async () => {
    const { page, id } = await pageFor()
    await say(page, 'hello')
    await ui(page.locator('.assistant').last()).toHaveText('finished')
    await ui(page.locator('.think')).toHaveText('thinking')
    await ui(page.locator('.assistant').first()).toHaveText('hello world')
    await ui(page.locator('.assistant strong')).toHaveText('world')
    await ui(page.locator('.tool')).toHaveText('[Read] /tmp/example.ts')
    await ui(page.getByRole('button', { name: 'send', exact: true })).toBeVisible()
    await ui.poll(async () => (await app.chats.list(home)).length).toBeGreaterThan(0)
    const stored = await app.chats.file(id).json()
    expect(stored.session).toBe('backend-session')
    expect(stored.rows).toHaveLength(5)
    expect(stored.rows[0]).toEqual({ kind: 'user', text: 'hello' })
    const agent = (await app.sessions.get(id)!).agent
    await page.reload()
    await ui(page.locator('.assistant').last()).toHaveText('finished')
    expect((await app.sessions.get(id)!).agent).toBe(agent)
    await page.close()
}, 20_000)

test('tool rows fill in with their arguments, stay one line cut to the pane with ..., and are kept', async () => {
    const { page, id } = await pageFor()
    await say(page, 'tools')
    const rows = page.locator('.tool'), send = page.getByRole('button', { name: 'send', exact: true })
    await ui(rows).toHaveText(['PowerShell', 'Grep', 'EnterPlanMode'])
    await page.getByRole('button', { name: 'allow', exact: true }).click()
    const command = `[PowerShell] echo start echo ${'long '.repeat(200)}`.slice(0, 497) + '...'
    const lines = [command, '[Grep] needle', 'EnterPlanMode']
    await ui(rows).toHaveText(lines)
    await ui(send).toBeVisible()   // arguments reported again after the end do not look like a new turn
    const shape = () => rows.evaluateAll(list => list.map(row => ({ height: row.getBoundingClientRect().height, width: row.clientWidth,
        cut: row.scrollWidth > row.clientWidth, overflow: getComputedStyle(row).textOverflow })))
    const wide = await shape()
    expect(wide.map(row => [row.cut, row.overflow])).toEqual([[true, 'ellipsis'], [false, 'ellipsis'], [false, 'ellipsis']])
    expect(new Set(wide.map(row => row.height)).size).toBe(1)
    await page.setViewportSize({ width: 400, height: 600 })
    const narrow = await shape()
    expect(narrow[0]!.width).toBeLessThan(wide[0]!.width)
    expect(narrow.map(row => row.height)).toEqual(wide.map(row => row.height))
    expect(await page.locator('.transcript').evaluate(el => el.scrollWidth - el.clientWidth)).toBe(0)

    const session = await app.sessions.get(id)!
    const detail = await agentApi(app.server.url, { action: 'read', name: session.name })
    expect(detail.body.rows.slice(-3).map((row: any) => row.text)).toEqual([command, '[Grep] needle', 'EnterPlanMode'])
    await fetch(`${app.server.url}session?${new URLSearchParams({ id, cwd: home })}`, { method: 'DELETE' })
    await page.reload()
    await ui(rows).toHaveText(lines)
    await page.close()
})

test('tool output, plan, notes, context, title and slash commands show up, and output is kept', async () => {
    const { page, id } = await pageFor(), box = page.getByRole('textbox', { name: 'message' })
    await say(page, 'extras')
    await ui(page.locator('.note')).toHaveText('context compacted')
    await ui(page.locator('.plan .in_progress')).toHaveText('fix')
    await ui(box).toHaveAttribute('placeholder', /^Small · 25% · /)
    await ui(page.locator('.tool-output')).toHaveCount(0)
    await page.locator('.tool-call.failed .tool').click()
    await ui(page.locator('.tool-output')).toHaveText('no such file')
    await box.fill('/re')
    await ui(page.locator('.commands button')).toHaveCount(1)
    await box.press('Tab')
    await ui(box).toHaveValue('/review ')
    await ui(box).toBeFocused()
    await ui.poll(async () => (await app.chats.list(home)).find(chat => chat.id === id)?.title).toBe('a better title')
    expect((await app.chats.file(id).json()).rows.at(-1)).toMatchObject({ kind: 'tool', status: 'failed', output: 'no such file' })
    await page.close()
})

test('allow and deny permissions', async () => {
    const { page } = await pageFor()
    await say(page, 'permissions')
    await page.getByRole('button', { name: 'deny', exact: true }).click()
    await ui(page.locator('.assistant').last()).toHaveText('denied')
    await say(page, 'permissions')
    await page.getByRole('button', { name: 'allow', exact: true }).click()
    await ui(page.locator('.assistant').last()).toHaveText('allowed')
    await ui(page.locator('.permission')).toHaveCount(0)
    await page.close()
})

test('single and multiple picks, completion and cancellation', async () => {
    const { page } = await pageFor()
    await say(page, 'questions')
    await ui(page.getByRole('button', { name: 'submit', exact: true })).toBeDisabled()
    await page.getByRole('button', { name: 'small focused', exact: true }).click()
    await page.getByRole('button', { name: 'broad', exact: true }).click()
    await ui(page.getByRole('button', { name: 'small focused', exact: true })).toHaveAttribute('aria-pressed', 'false')
    await page.getByRole('button', { name: 'unit', exact: true }).click()
    await page.getByRole('button', { name: 'browser', exact: true }).click()
    await page.getByRole('button', { name: 'submit', exact: true }).click()
    await ui(page.locator('.assistant').last()).toHaveText('{"which approach?":["broad"],"which checks?":["unit","browser"]}')
    await say(page, 'questions')
    await page.getByRole('button', { name: 'cancel', exact: true }).click()
    await ui(page.locator('.questions')).toHaveCount(0)
    await ui(page.locator('.assistant').last()).toHaveText('stopped')
    await page.close()
})

test('busy send button stops with an empty box and steers with text in the box', async () => {
    const { page, id } = await pageFor()
    await ui.poll(() => app.sessions.has(id)).toBe(true)
    const session = (await app.sessions.get(id))!
    const box = page.getByRole('textbox', { name: 'message' }), busy = page.getByRole('button', { name: 'thinking', exact: true })
    await say(page, 'wait')
    await ui(busy).toBeVisible()
    const sent: any[] = [], send = session.agent.send
    session.agent.send = message => { sent.push(message); send(message) }
    await box.fill('next draft')
    await busy.click()
    await ui(box).toHaveValue('')
    await ui(page.locator('.user')).toHaveCount(2)
    await ui(busy).toBeVisible()
    expect(session.status).toBe('working')
    expect(sent.at(-1)).toMatchObject({ t: 'say', steer: true })
    expect(sent.at(-1).text).toContain('next draft')
    await Bun.sleep(450)   // a click right after the steered send click is ignored
    await busy.click()
    await ui.poll(() => session.status).toBe('idle')
    expect(session.state.rows.filter(row => row.kind === 'assistant').map(row => row.text)).toEqual(['working', 'stopped'])
    await page.close()
})

test('enter while busy steers, ctrl+enter queues, and neither stops the turn', async () => {
    const { page, id } = await pageFor()
    await ui.poll(() => app.sessions.has(id)).toBe(true)
    const session = (await app.sessions.get(id))!
    const box = page.getByRole('textbox', { name: 'message' }), busy = page.getByRole('button', { name: 'thinking', exact: true })
    await say(page, 'wait')
    await ui(busy).toBeVisible()
    const sent: any[] = [], send = session.agent.send
    session.agent.send = message => { sent.push(message); send(message) }
    await queueSay(page, 'first\nsecond')
    await ui(box).toHaveValue('')
    // ctrl+enter on the focused button queues too
    await box.fill('again')
    await busy.press('Control+Enter')
    await ui(box).toHaveValue('')
    // enter steers, on the box or on the button, and never stops
    await box.fill('now')
    await box.press('Enter')
    await ui(box).toHaveValue('')
    await box.fill('more')
    await busy.press('Enter')
    await ui(box).toHaveValue('')
    await agentApi(app.server.url, { action: 'message', name: session.name, text: 'hi', from: 'otto' })
    await ui(page.locator('.queued')).toHaveText(['first second', 'again', 'otto: hi'])
    expect(await page.locator('.queued').first().textContent()).toBe('first\nsecond')
    await ui(page.locator('.user')).toHaveText(['wait', 'now', 'more'])
    await ui(page.locator('.peer')).toHaveCount(0)
    await ui(page.locator('.assistant')).toHaveText(['working'])
    await ui(busy).toBeVisible()
    expect(sent.filter(m => m.t === 'say' && m.steer).map(m => m.text.replace(/^<osmium>.*?<\/osmium>\n\n/s, ''))).toEqual(['now', 'more'])
    expect(sent.some(m => m.t === 'stop')).toBe(false)
    await busy.click()
    await ui(page.locator('.queued')).toHaveCount(0)
    await ui(page.locator('.peer')).toHaveText('otto: hi')
    await ui(page.locator('.user')).toHaveCount(5)
    await ui(page.locator('.assistant').last()).toHaveText('finished')
    await page.close()
})

test('composer grows with its lines up to a limit, keeps them, and ignores an ime enter', async () => {
    const { page } = await pageFor()
    const box = page.getByRole('textbox', { name: 'message' }), transcript = page.locator('.transcript')
    const height = () => page.locator('.composer').evaluate(el => Math.round(el.getBoundingClientRect().height))
    const below = () => transcript.evaluate(el => Math.round(el.scrollHeight - el.scrollTop - el.clientHeight))
    await say(page, 'long')
    await ui(page.locator('.tool')).toHaveCount(70)
    await ui.poll(below).toBeLessThan(25)
    await box.pressSequentially('one')
    expect(await height()).toBe(40)
    await box.press('Shift+Enter')
    await box.pressSequentially('two')
    await ui(box).toHaveValue('one\ntwo')
    expect(await height()).toBe(58)
    await ui.poll(below).toBeLessThan(2)   // the end stays in view as the transcript shrinks
    await box.press('Shift+Enter')
    expect(await height()).toBe(76)
    await box.fill('')
    expect(await height()).toBe(40)

    await page.context().grantPermissions(['clipboard-read', 'clipboard-write'])
    const pasted = Array.from({ length: 20 }, (_, i) => `  line ${i}`).join('\n').trim()
    await page.evaluate(text => navigator.clipboard.writeText(text), pasted)
    await transcript.evaluate(el => { el.scrollTop = 0; el.dispatchEvent(new Event('scroll')) })
    await box.press('ControlOrMeta+V')
    await ui(box).toHaveValue(pasted)
    expect(await height()).toBe(166)
    expect(await box.evaluate(el => el.scrollHeight > el.clientHeight)).toBe(true)
    expect(await transcript.evaluate(el => el.scrollTop)).toBe(0)

    // chrome marks the enter that commits a composition isComposing, safari only gives key code 229
    for (const init of [{ isComposing: true }, { keyCode: 229 }]) {
        expect(await box.evaluate((el, init) => el.dispatchEvent(new KeyboardEvent('keydown', { key: 'Enter', bubbles: true, cancelable: true, ...init })), init)).toBe(true)
    }
    await ui(box).toHaveValue(pasted)
    await ui(page.locator('.queued')).toHaveCount(0)
    await box.press('Control+Enter')
    await ui(box).toHaveValue('')
    expect(await page.locator('.queued').textContent()).toBe(pasted)
    expect(await height()).toBe(40)
    await page.close()
})

test('structured form ids, free text, optional fields and decline', async () => {
    const { page } = await pageFor()
    await say(page, 'form')
    await ui(page.getByRole('button', { name: 'submit', exact: true })).toBeDisabled()
    await page.getByRole('textbox', { name: 'your name', exact: true }).fill('brad')
    await ui(page.getByRole('button', { name: 'submit', exact: true })).toBeEnabled()
    await page.getByRole('button', { name: 'simple', exact: true }).click()
    await page.getByRole('button', { name: 'submit', exact: true }).click()
    await ui(page.locator('.assistant').last()).toHaveText('{"name":["brad"],"mode":["simple_value"]}')
    await say(page, 'form')
    await page.getByRole('button', { name: 'skip', exact: true }).click()
    await ui(page.locator('.assistant').last()).toHaveText('null')
    await say(page, 'dismiss')
    await ui(page.locator('.permission')).toHaveCount(1)
    await ui(page.locator('.permission')).toHaveCount(0)
    await page.close()
})

test('scrollback stays put while output arrives; bottom follows output', async () => {
    const { page } = await pageFor()
    await say(page, 'long')
    await ui(page.locator('.tool')).toHaveCount(70)
    await ui.poll(() => page.locator('.transcript').evaluate(el => el.scrollHeight - el.scrollTop - el.clientHeight)).toBeLessThan(25)
    await page.locator('.transcript').evaluate(el => { el.scrollTop = 0; el.dispatchEvent(new Event('scroll')) })
    await page.getByRole('button', { name: 'thinking', exact: true }).click()
    await ui(page.locator('.assistant').last()).toHaveText('stopped')
    expect(await page.locator('.transcript').evaluate(el => el.scrollTop)).toBe(0)
    await page.close()
})

test('resume native and legacy transcripts, filtered and deduplicated history', async () => {
    const id = crypto.randomUUID()
    await Bun.write(app.chats.file(id), JSON.stringify({ id, title: 'native chat', cwd: home, updated: '2026-01-01T00:00:00Z', session: 'native-session', spec: 'fixture/native', rows: [{ kind: 'user', text: 'from native' }] }))
    await Bun.write(`${app.chats.legacyDir(home)}/${id}.jsonl`, JSON.stringify({ type: 'user', message: { content: 'duplicate' } }) + '\n')
    const legacy = crypto.randomUUID()
    await Bun.write(`${app.chats.legacyDir(home)}/${legacy}.jsonl`, [
        { type: 'user', message: { content: [{ type: 'text', text: 'old claude chat' }] } },
        { type: 'assistant', message: { content: [{ type: 'text', text: 'old answer' }, { type: 'tool_use', name: 'Read', input: { path: '/tmp/a' } }] } },
    ].map(value => JSON.stringify(value)).join('\n') + '\n{partial')
    const history = await app.chats.list(home)
    expect(history.filter(c => c.id === id)).toHaveLength(1)
    expect((await app.chats.list('/other-project'))).toHaveLength(0)
    const { page } = await pageFor(id)
    await ui(page.locator('.user')).toHaveText('from native')
    await say(page, 'resume')
    await ui(page.locator('.assistant').last()).toHaveText('native-session|fixture/native')
    await page.goto(`${app.server.url}?${new URLSearchParams({ id: legacy, cwd: home })}`)
    await ui(page.locator('.tool')).toHaveText('[Read] /tmp/a')
    await say(page, 'resume')
    await ui(page.locator('.assistant').last()).toHaveText(`${legacy}|claude/opus`)
    await page.close()
})

test('native visibility/status hooks, font hook, and safe inline markdown', async () => {
    const { page } = await pageFor()
    await page.evaluate(() => { window.osmActive(false); window.osmFont(19) })
    expect(await page.locator('.rows').evaluate(el => getComputedStyle(el).fontSize)).toBe('19px')
    await page.evaluate(() => window.osmActive(true))
    await say(page, 'unsafe')
    await ui(page.locator('.assistant strong')).toHaveText('safe')
    await ui(page.locator('[onerror], a[href^="javascript:"]')).toHaveCount(0)
    await say(page, 'wait')
    await ui(page.getByRole('button', { name: 'thinking', exact: true })).toBeVisible()
    await page.evaluate(() => window.osmActive(false))
    await page.locator('.composer button:not(.loop)').evaluate((button: HTMLButtonElement) => button.click())
    await ui.poll(async () => (await [...app.sessions.values()].at(-1)!).state.unseen).toBe(true)
    await page.evaluate(() => window.osmActive(true))
    await ui.poll(async () => (await [...app.sessions.values()].at(-1)!).state.unseen).toBe(false)
    await page.close()
})

test('tables render with alignment and inline markdown; the rest of a reply stays as written', async () => {
    const id = crypto.randomUUID()
    const replies = [
        'intro\n\n| name | docs | code |\n|:--|:-:|--:|\n| **bold** | [link](https://example.com/cell) | `a\\|b` |\n| <b>raw</b> | [bad](javascript:alert(1)) | <img src=x onerror=alert(1)> |\n\nafter',
        '```\n| in | code |\n|----|------|\n| 1 | 2 |\n```',
        '# heading\n- item\n| under | list |\n|---|---|\n| 1 | 2 |\n- next\n10. steps\n\n1. step\n\n   | under | step |\n   |---|---|',
        'a|b\n\nterm\n:-',
    ]
    await Bun.write(app.chats.file(id), JSON.stringify({ id, title: 'tables', cwd: home, updated: '2026-01-01T00:00:00Z', session: 'table-session', spec: 'fixture/model', rows: replies.map(text => ({ kind: 'assistant', text })) }))
    const { page } = await pageFor(id)
    const rows = page.locator('.assistant')
    await ui(rows).toHaveCount(4)
    await ui(rows.nth(0).locator('th')).toHaveText(['name', 'docs', 'code'])
    for (const cells of ['th', 'tbody tr:first-child td'])
        expect(await rows.nth(0).locator(cells).evaluateAll(list => list.map(cell => getComputedStyle(cell).textAlign.replace('-webkit-', '')))).toEqual(['left', 'center', 'right'])
    await ui(rows.nth(0).locator('td strong')).toHaveText('bold')
    await ui(rows.nth(0).locator('td code')).toHaveText('a|b')
    await ui(rows.nth(0).locator('td').nth(3)).toHaveText('<b>raw</b>')
    await ui(page.locator('.assistant b, .assistant img, [onerror], a[href^="javascript:"]')).toHaveCount(0)
    const around = await rows.nth(0).locator(':scope > div:not(.table)').evaluateAll(list => list.map(part => part.getBoundingClientRect().height))
    expect(around).toHaveLength(2)
    expect(around[0]).toBe(around[1]) // one blank line on each side, as written
    await page.evaluate(() => { window.open = url => { document.body.dataset.opened = String(url); return null } })
    await rows.nth(0).getByRole('link', { name: 'link' }).click()
    await ui(page.locator('body')).toHaveAttribute('data-opened', 'https://example.com/cell')
    await ui(rows.nth(1).locator('table')).toHaveCount(0)
    await ui(rows.nth(1)).toContainText('| in | code |')
    await ui(rows.nth(2).locator('th')).toHaveText(['under', 'list', 'under', 'step'])
    await ui(rows.nth(2).locator('tbody tr')).toHaveCount(1) // a list right below is not more rows
    await ui(rows.nth(2).locator('h1')).toHaveText('heading')
    await ui(rows.nth(2)).toContainText('- item')
    await ui(rows.nth(2)).toContainText('- next\n10. steps')
    await ui(rows.nth(2)).toContainText('1. step')
    await ui(rows.nth(3).locator('table')).toHaveCount(0)
    await page.close()
})

test('headings render a little larger, and only real ones', async () => {
    const id = crypto.randomUUID()
    const text = '# one\n\n## two `code` <img src=x onerror=alert(1)>\ntext\n### three\n- item\n#hashtag\n\n```\n# comment\n```\n\nafter'
    await Bun.write(app.chats.file(id), JSON.stringify({ id, title: 'headings', cwd: home, updated: '2026-01-01T00:00:00Z', session: 'heading-session', spec: 'fixture/model', rows: [{ kind: 'assistant', text }, { kind: 'user', text: '# mine' }] }))
    const { page } = await pageFor(id)
    const reply = page.locator('.assistant'), headings = reply.locator('h1, h2, h3, h4, h5, h6')
    await ui(headings).toHaveText(['one', 'two code <img src=x onerror=alert(1)>', 'three'])
    await ui(reply.locator('h2 code')).toHaveText('code')
    for (const kept of ['- item', '#hashtag', '# comment', 'after']) await ui(reply).toContainText(kept)
    await ui(page.locator('.user')).toHaveText('# mine')
    const sizes = await headings.evaluateAll(list => list.map(heading => parseFloat(getComputedStyle(heading).fontSize) / parseFloat(getComputedStyle(heading.parentElement!).fontSize)))
    expect(sizes.map(size => Number(size.toFixed(2)))).toEqual([1.25, 1.15, 1])
    await page.screenshot({ path: `${process.env.TEMP ?? '/tmp'}/osmium-headings.png` })
    await page.close()
})

test('a table streams in without breaking and keeps its sideways scroll', async () => {
    const { page } = await pageFor()
    const errors: Error[] = []
    page.on('pageerror', error => errors.push(error))
    await say(page, 'table')
    const reply = page.locator('.assistant'), wrap = reply.locator('.table'), allow = page.getByRole('button', { name: 'allow', exact: true })
    await ui(reply).toContainText('| name | note |')
    await ui(wrap).toHaveCount(0)
    await allow.click()
    await ui(wrap.locator('th')).toHaveText(['name', 'note'])
    expect(await wrap.evaluate(el => el.scrollWidth > el.clientWidth)).toBe(true)
    expect(await page.locator('.transcript').evaluate(el => el.scrollWidth - el.clientWidth)).toBe(0)
    await wrap.evaluate(el => { el.scrollLeft = 80 })
    await allow.click()
    await ui(wrap.locator('tbody tr')).toHaveCount(2)
    await allow.click()
    await ui(reply).toContainText('after the table')
    expect(await wrap.evaluate(el => el.scrollLeft)).toBe(80)
    expect(errors).toEqual([])
    await page.close()
})

test('standalone sidebar, tabs, font persistence and key isolation', async () => {
    const { page } = await pageFor()
    await say(page, 'hello')
    await ui(page.getByRole('button', { name: 'send', exact: true })).toBeVisible()
    await page.keyboard.down('Alt')
    await ui(page.locator('aside')).toHaveClass('visible')
    await ui(page.locator('aside h2')).toHaveText('PAST CHATS')
    await page.keyboard.up('Alt')
    await page.keyboard.press('Alt+KeyT')
    await ui(page.locator('.surface')).toHaveCount(2)
    await page.keyboard.press('Alt+BracketLeft')
    await ui(page.locator('.surface.active .assistant').last()).toHaveText('finished')
    await page.keyboard.press('Alt+Equal')
    await ui.poll(async () => (Bun.YAML.parse(await Bun.file(`${home}/.osm/osm.yaml`).text()) as any).font.sizes.agent).not.toBe(13)
    expect((Bun.YAML.parse(await Bun.file(`${home}/.osm/osm.yaml`).text()) as any).agent.keys.preserved).toBe('secret-test-value')
    expect(await page.content()).not.toContain('secret-test-value')
    await page.close()
})

test('subprocess errors stay visible and external origins cannot send commands', async () => {
    const { page } = await pageFor()
    await say(page, 'exit')
    await ui(page.locator('.error')).toHaveText('agent exited (code 7)')
    await say(page, 'hello')
    await ui(page.locator('.error').last()).toHaveText('agent not running')
    const forbidden = await fetch(`${app.server.url}font`, { method: 'POST', headers: { origin: 'https://other.example' }, body: '{"size":40}' })
    expect(forbidden.status).toBe(403)
    await page.close()
})

test('native reference layout', async () => {
    const { page } = await pageFor()
    await say(page, 'show me how the agent works')
    await ui(page.getByRole('button', { name: 'submit', exact: true })).toBeDisabled()
    await ui(page.locator('.assistant').first().locator('h1')).toHaveText('heading')
    await ui(page.locator('.assistant').first()).toContainText('- first item')
    await page.screenshot({ path: '/tmp/osmium-agent-web-reference.png' })
    expect(await page.locator('.rows').evaluate(el => getComputedStyle(el).gap)).toBe('16px')
    expect(await page.locator('.composer').evaluate(el => Math.round(el.getBoundingClientRect().height))).toBe(40)
    await page.close()
})

test('adapter stderr and bridge stack traces reach the browser on exit', async () => {
    const { page } = await pageFor()
    await say(page, 'stderr exit')
    await ui(page.locator('.error')).toContainText('provider authentication failed: sign in again')
    await ui(page.locator('.error')).toContainText('error: adapter exited')
    await ui(page.locator('.error')).toContainText('bridge.ts:')
    await ui(page.locator('.error')).toContainText('agent exited (code 1)')
    await page.reload()
    await ui(page.locator('.error')).toContainText('provider authentication failed: sign in again')
    await page.close()
})

test('real startup failures reach the browser before ready', async () => {
    const id = crypto.randomUUID()
    await Bun.write(app.chats.file(id), JSON.stringify({ id, title: 'bad provider', cwd: home, updated: '2026-09-28', session: '', spec: 'invalid/model', rows: [] }))
    const real = serveAgent({ port: 0, home })
    try {
        const { page } = await pageFor(id, real.server.url.toString())
        await ui(page.locator('.error')).toContainText('unsupported agent: invalid; use claude/model, codex/model, opencode/model or freebuff/model')
        await ui(page.locator('.error')).toContainText('agent exited')
        await page.close()
    } finally { await real.stop() }
})

test('opt+m opens the picker with the chat model on top, and another provider opens a new chat', async () => {
    const { page, id } = await pageFor()
    await say(page, 'hello')
    await ui(page.locator('.assistant').last()).toHaveText('finished')
    await page.keyboard.press('Alt+KeyM')
    await ui(page.locator('.picker-model.selected')).toContainText('Small')
    await ui(page.locator('.picker-model.selected')).toBeFocused()
    await page.keyboard.press('Escape')
    await ui(page.getByRole('listbox')).toHaveCount(0)
    await ui(page.getByRole('textbox', { name: 'message' })).toBeFocused()
    await page.keyboard.press('Alt+KeyM')
    await page.getByRole('option', { name: 'Opus' }).click()
    await ui(page.getByRole('listbox')).toHaveCount(0)
    await ui.poll(async () => new URL(page.url()).searchParams.get('id')).not.toBe(id)
    const next = new URL(page.url()).searchParams.get('id')!
    await ui.poll(async () => (await app.sessions.get(next))?.spec).toBe('claude/opus')
    await ui(page.locator('.surface.active .row')).toHaveCount(0)
    await page.close()
}, 20_000)

test('agents list, message, read and start each other', async () => {
    const one = await pageFor(), two = await pageFor()
    const a = await app.sessions.get(one.id)!, b = await app.sessions.get(two.id)!
    expect(a.name).not.toBe(b.name)
    const listed = await agentApi(app.server.url, { action: 'list' })
    expect(listed.status).toBe(200)
    expect(listed.body.agents).toContainEqual(expect.objectContaining({ name: a.name, status: 'idle', loop: expect.any(Boolean) }))
    expect((await agentApi(app.server.url, { action: 'read', name: 'nobody' })).status).toBe(404)
    expect((await agentApi(app.server.url, { action: 'message', name: b.name, text: 'please review', from: a.name })).status).toBe(200)
    await ui(two.page.locator('.peer')).toHaveText(`${a.name}: please review`)
    await ui(two.page.locator('.assistant').last()).toHaveText('finished')
    const detail = await agentApi(app.server.url, { action: 'read', name: b.name })
    expect(detail.body.rows.map((row: any) => `${row.kind}: ${row.text}`)).toContain('assistant: finished')

    // held while busy, delivered as soon as the turn ends
    await say(two.page, 'wait')
    await ui.poll(() => b.status).toBe('working')
    expect((await agentApi(app.server.url, { action: 'message', name: b.name, text: 'second', from: a.name })).body.status).toBe('queued')
    await ui(two.page.locator('.peer')).toHaveCount(1)
    await two.page.getByRole('button', { name: 'thinking', exact: true }).click()
    await ui(two.page.locator('.peer')).toHaveCount(2)

    // a title is shown, works as an address, and is kept with the chat
    const renamed = await agentApi(app.server.url, { action: 'rename', name: b.name, text: 'Deslop 5' })
    expect(renamed.status).toBe(200)
    expect(renamed.body).toEqual({ name: b.name, title: 'Deslop 5' })
    expect((await agentApi(app.server.url, { action: 'list' })).body.agents.find((agent: any) => agent.name === b.name).title).toBe('Deslop 5')
    expect((await agentApi(app.server.url, { action: 'read', name: 'deslop 5' })).body.name).toBe(b.name)
    await ui.poll(async () => (await app.chats.list(home)).find(c => c.id === b.id)?.title).toBe('Deslop 5')
    const reset = await agentApi(app.server.url, { action: 'rename', name: b.name, text: '' })
    expect(reset.body).toEqual({ name: b.name, title: `${a.name}: please review` })
    await agentApi(app.server.url, { action: 'rename', name: b.name, text: 'Deslop 5' })

    const before = app.sessions.size
    const started = await agentApi(app.server.url, { action: 'start', text: 'write tests', model: 'fixture/big', from: a.name })
    expect(started.status).toBe(200)
    expect(typeof started.body.name).toBe('string')
    expect(app.sessions.size).toBe(before + 1)
    const child = await [...app.sessions.values()].at(-1)!
    expect(child.name).toBe(started.body.name)
    await ui.poll(() => child.state.rows.at(-1)?.text).toBe('finished')
    expect(child.spec).toBe('fixture/big')
    expect(child.cwd).toBe(a.cwd)
    expect(child.parent).toBe(a.id)
    await ui.poll(() => app.chats.file(child.id).exists()).toBe(true)
    await one.page.close(); await two.page.close()
}, 30_000)

test('agent endpoint validates its JSON and answers errors as JSON', async () => {
    const { page, id } = await pageFor()
    await ui.poll(() => app.sessions.has(id)).toBe(true)
    const session = await app.sessions.get(id)!
    const raw = async (method: string, path: string, body?: string, headers: Record<string, string> = {}) => {
        const response = await fetch(`${app.server.url}${path}`, { method, body, headers })
        return { status: response.status, type: response.headers.get('content-type'), body: await response.text() }
    }
    const invalid = await raw('POST', 'agents', '{bad')
    expect(invalid.status).toBe(400)
    expect(invalid.type).toContain('application/json')
    expect(invalid.body).toContain('actions: list, read, message, start, rename, end_loop')
    const cases: [any, string][] = [
        [{ action: 'nope' }, 'action'], [{}, 'action'],
        [{ action: 'read' }, 'name'], [{ action: 'read', name: session.name, last: '5' }, 'last'],
        [{ action: 'read', name: session.name, last: -1 }, 'last'],
        [{ action: 'message', name: session.name, text: 4 }, 'text'], [{ action: 'message', name: session.name, text: '' }, 'text'],
        [{ action: 'message', name: session.name, text: 'hi', interrupt: 'yes' }, 'interrupt'],
        [{ action: 'start', text: 'hi', model: 4 }, 'model'], [{ action: 'start', text: 'hi', cwd: 4 }, 'cwd'],
        [{ action: 'rename', name: session.name, text: 4 }, 'text'], [{ action: 'end_loop' }, 'name'],
        [{ action: 'list', from: 4 }, 'from'],
    ]
    for (const [body, field] of cases) {
        const response = await agentApi(app.server.url, body)
        expect(response.status).toBe(400)
        expect(response.body.error).toContain(field)
        expect(response.body.error).toContain('actions:')
    }
    const missing = await agentApi(app.server.url, { action: 'read', name: 'nobody-here' })
    expect(missing.status).toBe(404)
    expect(missing.body.error).toContain('no agent named nobody-here')
    expect(missing.body.error).toContain(session.name)
    for (const [method, path] of [['GET', 'agents'], ['PUT', 'agents'], ['DELETE', 'agents'], ['GET', `agents/${session.name}`],
        ['POST', `agents/${session.name}`], ['PUT', `agents/${session.name}`], ['DELETE', `agents/${session.name}/loop`]] as const) {
        const response = await raw(method, path, method === 'POST' ? '{}' : undefined)
        expect(response.status).toBe(405)
        expect(response.body).toContain('POST JSON to /agents')
    }
    expect((await raw('POST', 'agents', JSON.stringify({ action: 'list' }), { origin: 'https://other.example' })).status).toBe(403)
    const empty = await raw('POST', 'agents', '')
    expect(empty.status).toBe(400)
    expect(empty.body).toContain('actions:')

    const marker = `title-${crypto.randomUUID().slice(0, 8)}`
    await say(page, marker)
    await ui(page.locator('.assistant').last()).toHaveText('finished')
    const read = await agentApi(app.server.url, { action: 'read', name: session.name })
    expect(read.body).toMatchObject({ name: session.name, title: marker, status: 'idle', loop: true, total: 5 })
    expect(read.body.rows[0]).toEqual({ kind: 'user', text: marker })
    expect(read.body.rows.at(-1)).toEqual({ kind: 'assistant', text: 'finished' })
    expect((await agentApi(app.server.url, { action: 'read', name: session.name, last: 1 })).body).toMatchObject({ total: 5, rows: [{ kind: 'assistant', text: 'finished' }] })
    expect((await agentApi(app.server.url, { action: 'read', name: marker })).body.name).toBe(session.name)
    expect((await agentApi(app.server.url, { action: 'end_loop', name: session.name })).body).toEqual({ name: session.name, loop: false })
    expect((await agentApi(app.server.url, { action: 'read', name: session.name })).body.loop).toBe(false)
    await page.close()
})

test('the mcp endpoint serves one agent tool bound to its caller', async () => {
    const { page, id } = await pageFor()
    await ui.poll(() => app.sessions.has(id)).toBe(true)
    const session = await app.sessions.get(id)!
    const rpc = async (method: string, params?: any, notification = false) => {
        const response = await fetch(`${app.server.url}mcp/${id}`, { method: 'POST', headers: { 'content-type': 'application/json' },
            body: JSON.stringify({ jsonrpc: '2.0', ...(notification ? {} : { id: `${method}-${crypto.randomUUID()}` }), method, ...(params === undefined ? {} : { params }) }) })
        return { status: response.status, body: await response.text() }
    }
    const init = await rpc('initialize', { protocolVersion: '2025-06-18', capabilities: {}, clientInfo: { name: 'test', version: '1' } })
    expect(init.status).toBe(200)
    expect(JSON.parse(init.body).result).toMatchObject({ protocolVersion: '2025-06-18', capabilities: { tools: {} }, serverInfo: { name: 'osmium' } })
    expect(JSON.parse((await rpc('ping')).body).result).toEqual({})
    const notified = await rpc('notifications/initialized', undefined, true)
    expect([notified.status, notified.body]).toEqual([202, ''])
    expect(JSON.parse((await rpc('no/such')).body).error.code).toBe(-32601)
    for (const method of ['GET', 'DELETE']) expect((await fetch(`${app.server.url}mcp/${id}`, { method })).status).toBe(405)

    const tools = JSON.parse((await rpc('tools/list')).body).result.tools
    expect(tools).toHaveLength(1)
    const tool = tools[0]
    expect(tool.name).toBe('agent')
    expect(tool._meta['anthropic/alwaysLoad']).toBe(true)
    expect(Object.keys(tool.inputSchema.properties)).toEqual(expect.arrayContaining(['action', 'name', 'text', 'last', 'interrupt', 'model', 'cwd']))
    expect(tool.inputSchema.properties.from).toBeUndefined()
    expect(tool.inputSchema.properties.action.enum).toEqual(['list', 'read', 'message', 'start', 'rename', 'end_loop'])
    for (const phrase of ["wait for the receiver's turn to end", 'interrupt', 'reopens', 'new messages', 'end your turn', 'end_loop', 'nothing is left'])
        expect(tool.description.toLowerCase()).toContain(phrase.toLowerCase())

    const call = async (args: any) => {
        const response = JSON.parse((await rpc('tools/call', { name: 'agent', arguments: args })).body)
        if (response.error) return { error: response.error }
        return { isError: !!response.result.isError, body: JSON.parse(response.result.content[0].text) }
    }
    const list = await call({ action: 'list' })
    expect(list.isError).toBe(false)
    expect(list.body.agents).toContainEqual(expect.objectContaining({ name: session.name }))
    expect(list.body.agents.find((agent: any) => agent.name === session.name).parent).toBeUndefined()

    const renamed = await call({ action: 'rename', text: 'Tool Named' })
    expect(renamed.body).toEqual({ name: session.name, title: 'Tool Named' })
    expect(session.state.title).toBe('Tool Named')

    const started = await call({ action: 'start', text: 'hi', model: 'fixture/big', from: 'someone-else' })
    expect(started.isError).toBe(false)
    const child = await [...app.sessions.values()].at(-1)!
    expect(child.name).toBe(started.body.name)
    expect(child.parent).toBe(id)
    await ui.poll(() => child.state.rows.at(-1)?.text).toBe('finished')
    const firstPeer = child.state.rows.find(row => row.kind === 'peer')!.text
    expect(firstPeer).toContain(`${session.name}: hi`)
    expect(firstPeer).toContain(`When finished, message the result to ${session.name}.`)

    const sent = await call({ action: 'message', name: child.name, text: 'again' })
    expect(sent.body).toEqual({ name: child.name, status: 'delivered' })
    await ui.poll(() => child.state.rows.filter(row => row.kind === 'peer').length).toBe(2)
    expect(child.state.rows.filter(row => row.kind === 'peer').at(-1)!.text).toBe(`${session.name}: again`)

    const ended = await call({ action: 'end_loop' })
    expect(ended.body).toEqual({ name: session.name, loop: false })
    expect(session.state.loop).toBe(false)

    const invalid = await call({ action: 'read' })
    expect(invalid.isError).toBe(true)
    expect(invalid.body.error).toContain('name')
    const missing = await call({ action: 'read', name: 'nobody-here' })
    expect(missing.isError).toBe(true)
    expect(missing.body.error).toContain('no agent named nobody-here')
    expect(JSON.parse((await rpc('tools/call', { name: 'other', arguments: {} })).body).error.code).toBe(-32602)
    await page.close()
}, 30_000)

const viewer = { data: { viewing: false } } as any   // commands straight to a session, without a page
// what reaches the agent from here on: the prompt without its primer, or the kind of any other message
const record = (session: Session) => {
    const sent: string[] = [], send = session.agent.send
    session.agent.send = message => { sent.push(message.t === 'say' ? message.text.replace(/^<osmium>.*?<\/osmium>\n\n/s, '') : message.t); send(message) }
    return sent
}

test('messages to a busy agent wait in order for the turn to end', async () => {
    const { page, id } = await pageFor()
    const session = await app.sessions.get(id)!
    const type = (text: string, queue = false) => session.command({ t: 'say', text, queue }, viewer)
    await say(page, 'wait')
    await ui(page.locator('.assistant')).toHaveText('working')
    const sent = record(session)
    type('one', true); session.receive('nova', 'two'); type('three', true); type('/four'); session.receive('nova', 'five')
    expect(session.state.queued.map(m => [m.from, m.text])).toEqual([['', 'one'], ['nova', 'two'], ['', 'three'], ['', '/four'], ['nova', 'five']])
    await ui(page.locator('.user, .peer')).toHaveCount(1)
    expect(sent).toEqual([])
    session.command({ t: 'stop' }, viewer)
    await ui.poll(() => !session.state.queued.length && session.status === 'idle').toBe(true)
    expect(sent).toEqual(['stop', 'one\n\n[message from nova]\ntwo', 'three', '/four', '[message from nova]\nfive'])
    expect(session.state.rows.filter(r => r.kind === 'user' || r.kind === 'peer').map(r => `${r.kind} ${r.text}`))
        .toEqual(['user wait', 'user one', 'peer nova: two', 'user three', 'user /four', 'peer nova: five'])
    await page.close()
})

test('interrupt stops the turn and its pending requests; an idle agent just gets the message', async () => {
    const { page, id } = await pageFor()
    const session = await app.sessions.get(id)!
    const post = async (fields: object) => (await agentApi(app.server.url, { action: 'message', name: session.name, ...fields })).body.status
    await ui.poll(() => session['ready']).toBe(true)
    const sent = record(session)
    expect(await post({ from: 'nova', interrupt: true, text: 'hello' })).toBe('delivered')
    await ui.poll(() => session.state.rows.at(-1)?.text).toBe('finished')
    expect(sent).not.toContain('stop')

    await say(page, 'permissions')
    await ui(page.locator('.permission')).toHaveCount(1)
    expect(await post({ from: 'nova', interrupt: false, text: 'later' })).toBe('queued')
    await ui(page.locator('.permission')).toHaveCount(1)
    expect(await post({ from: '', interrupt: true, text: 'now' })).toBe('queued')   // a nameless sender is not the person
    await ui(page.locator('.permission')).toHaveCount(0)
    await ui(page.locator('.peer')).toHaveText(['nova: hello', 'a script: now', 'nova: later'])
    await ui.poll(() => session.status).toBe('idle')

    await say(page, 'questions')
    await ui(page.locator('.questions')).toHaveCount(1)
    await post({ from: 'nova', interrupt: true, text: 'never mind' })
    await ui(page.locator('.questions')).toHaveCount(0)
    await ui(page.locator('.peer').last()).toHaveText('nova: never mind')
    expect(sent.filter(t => t === 'stop')).toHaveLength(2)
    await page.close()
})

test('a starting agent has nothing to interrupt, and a say before ready still goes first', async () => {
    const session = await new Session(crypto.randomUUID(), home, app.chats, 'early').start(fixture)
    const sent = record(session)
    session.receive('nova', 'hi', true)
    session.command({ t: 'say', text: 'wait' }, viewer)
    await ui.poll(() => session.state.rows.at(-1)?.text).toBe('working')
    expect(sent).toEqual(['wait'])
    expect(session.state.queued.map(m => m.text)).toEqual(['hi'])
    session.command({ t: 'stop' }, viewer)
    await ui.poll(() => session.state.rows.some(r => r.kind === 'peer')).toBe(true)
    await ui.poll(() => session.status).toBe('idle')
    await session.close()
})

const drawn = (page: Page, colour: string) => page.evaluate(colour => {
    const canvas = Object.assign(document.createElement('canvas'), { width: 40, height: 20 }), paint = canvas.getContext('2d')!
    paint.fillStyle = colour
    paint.fillRect(0, 0, 40, 20)
    return canvas.toDataURL().split(',')[1]!
}, colour)
// what a screenshot, or copied cells with text beside their picture, leave on the clipboard
const copy = async (page: Page, image: string, text = '') => {
    await page.context().grantPermissions(['clipboard-read', 'clipboard-write'])
    await page.evaluate(async ([image, text]) => navigator.clipboard.write([new ClipboardItem({
        'image/png': await (await fetch(`data:image/png;base64,${image}`)).blob(),
        ...(text ? { 'text/plain': new Blob([text], { type: 'text/plain' }) } : {}),
    })]), [image, text])
}
// files copied in a file manager arrive several at once. false means the page took the paste over
const pasteFiles = (box: Locator, files: [name: string, type: string, base64: string][]) => box.evaluate((el, files) => {
    const data = new DataTransfer()
    for (const [name, type, base64] of files) data.items.add(new File([Uint8Array.from(atob(base64), c => c.charCodeAt(0))], name, { type }))
    return el.dispatchEvent(new ClipboardEvent('paste', { clipboardData: data, bubbles: true, cancelable: true }))
}, files)
// two pixels square, a kind agents do not take
const bmp = () => {
    const file = Buffer.alloc(70)
    file.write('BM')
    for (const [at, value] of [[2, 70], [10, 54], [14, 40], [18, 2], [22, 2]] as const) file.writeUInt32LE(value, at)
    file.writeUInt16LE(1, 26); file.writeUInt16LE(24, 28)
    return file.toString('base64')
}
const kept = async (name: string) => Buffer.from(await Bun.file(app.chats.image(name)).arrayBuffer()).toString('base64')

test('pasted images go with their message, show in its row, and are there when the chat is reopened', async () => {
    const { page, id } = await pageFor()
    const box = page.getByRole('textbox', { name: 'message' }), thumbnails = page.locator('.attached img')
    const loaded = () => page.locator('.user img').evaluateAll(list => (list as HTMLImageElement[]).map(image => `${new URL(image.src).pathname.slice(0, 8)} ${image.naturalWidth}`))
    await box.fill('look')
    await copy(page, await drawn(page, 'red'))
    await box.press('ControlOrMeta+V')
    await ui(thumbnails).toHaveCount(1)
    const blue = await drawn(page, 'blue')
    expect(await pasteFiles(box, [['wrong name.jpg', 'image/jpeg', blue], ['old.bmp', 'image/bmp', bmp()]])).toBe(false)
    await ui(thumbnails).toHaveCount(3)
    await page.getByRole('button', { name: 'remove image' }).first().click()
    await ui(thumbnails).toHaveCount(2)
    await ui(box).toBeFocused()
    await ui(box).toHaveValue('look')
    await box.press('Enter')
    await ui(box).toHaveValue('')
    await ui(page.locator('.attached')).toHaveCount(0)
    await ui.poll(loaded).toEqual(['/images/ 40', '/images/ 2'])

    const session = await app.sessions.get(id)!
    await ui.poll(() => session.state.rows.at(-1)?.kind).toBe('assistant')
    const names = session.state.rows[0]!.images!
    expect(names).toEqual([expect.stringMatching(/\.png$/), expect.stringMatching(/\.png$/)])   // by content: not the jpg its name claimed, nor a bmp
    expect(await kept(names[0]!)).toBe(blue)
    expect(JSON.parse(session.state.rows.at(-1)!.text)).toEqual(['look', `image/png ${blue}`, `image/png ${await kept(names[1]!)}`])
    // the chat, like the state every page is sent, holds names and no data
    await ui.poll(async () => await app.chats.file(id).exists() && (await app.chats.file(id).json()).rows[0]).toEqual({ kind: 'user', text: 'look', images: names })

    expect((await fetch(`${app.server.url}session?${new URLSearchParams({ id, cwd: home })}`, { method: 'DELETE' })).status).toBe(204)
    await page.reload()
    await ui.poll(loaded).toEqual(['/images/ 40', '/images/ 2'])
    const reopened = await app.sessions.get(id)!
    const readBack = await agentApi(app.server.url, { action: 'read', name: reopened.name })
    expect(readBack.body.rows.find((row: any) => row.images)).toEqual({ kind: 'user', text: 'look', images: 2 })

    const address = `${app.server.url}images/${names[0]}`
    expect((await fetch(address)).headers.get('content-type')).toBe('image/png')
    expect((await fetch(address, { headers: { origin: 'https://other.example' } })).status).toBe(403)
    expect((await fetch(`${app.server.url}images/..%2F${id}.json`)).status).toBe(404)
    await page.close()
}, 20_000)

test('an image can be sent alone, and queued messages keep their own images', async () => {
    const { page, id } = await pageFor()
    const box = page.getByRole('textbox', { name: 'message' }), thumbnails = page.locator('.attached img'), busy = page.getByRole('button', { name: 'thinking', exact: true })
    const red = await drawn(page, 'red'), blue = await drawn(page, 'blue')
    const attach = async (image: string) => { await pasteFiles(box, [['image.png', 'image/png', image]]); await ui(thumbnails).toHaveCount(1) }
    const received = async () => {
        const row = (await app.sessions.get(id)!).state.rows.at(-1)
        return row?.kind === 'assistant' && row.text.startsWith('[') ? JSON.parse(row.text) : undefined
    }
    // the very first message also carries the primer, which must not push the image out of place
    await attach(red)
    await box.press('Enter')
    await ui.poll(received).toEqual([`image/png ${red}`])
    await ui.poll(async () => (await app.chats.list(home)).find(chat => chat.id === id)?.title).toBe('[image]')

    await say(page, 'wait')
    await ui(busy).toBeVisible()
    await attach(red); await queueSay(page, 'one')
    await attach(blue); await box.press('Control+Enter')
    await queueSay(page, 'three')
    await ui(page.locator('.queued')).toHaveText(['one', '', 'three'])
    await ui(page.locator('.queued img')).toHaveCount(2)
    await busy.click()
    await ui.poll(received).toEqual(['one', `image/png ${red}`, `image/png ${blue}`, '\n\nthree'])
    await ui(page.locator('.queued')).toHaveCount(0)
    await ui(page.locator('.user img')).toHaveCount(3)
    await page.close()
})

test('a message larger than a websocket takes by default still arrives', async () => {
    const { page, id } = await pageFor()
    const box = page.getByRole('textbox', { name: 'message' })
    await say(page, 'wait')
    await ui(page.getByRole('button', { name: 'thinking', exact: true })).toBeVisible()
    await box.evaluate(async el => {
        const canvas = Object.assign(document.createElement('canvas'), { width: 2400, height: 2000 }), paint = canvas.getContext('2d')!
        const noise = paint.createImageData(2400, 2000)
        for (let at = 0; at < noise.data.length; at += 65536) crypto.getRandomValues(noise.data.subarray(at, at + 65536))
        paint.putImageData(noise, 0, 0)
        const data = new DataTransfer()
        data.items.add(new File([await new Promise<Blob>(resolve => canvas.toBlob(blob => resolve(blob!)))], 'noise.png', { type: 'image/png' }))
        el.dispatchEvent(new ClipboardEvent('paste', { clipboardData: data, bubbles: true, cancelable: true }))
    })
    await ui(page.locator('.attached img')).toHaveCount(1)
    await box.press('Control+Enter')
    const session = await app.sessions.get(id)!
    await ui.poll(() => session.state.queued[0]?.images?.length, { timeout: 10_000 }).toBe(1)
    expect(Bun.file(app.chats.image(session.state.queued[0]!.images![0]!)).size).toBeGreaterThan(16 << 20)
    await ui(page.locator('.row.error')).toHaveCount(0)
    await page.close()
}, 20_000)

test('an image that cannot be sent says so, and text still pastes as before', async () => {
    const { page, id } = await pageFor()
    const box = page.getByRole('textbox', { name: 'message' }), thumbnails = page.locator('.attached img')
    await pasteFiles(box, [['broken.png', 'image/png', btoa('not a picture')]])
    await ui(page.locator('.attached .error')).toHaveText('could not read that image')
    await ui(thumbnails).toHaveCount(0)
    await copy(page, await drawn(page, 'red'), 'a\tb')
    await box.press('ControlOrMeta+V')
    await ui(box).toHaveValue('a\tb')
    await ui(thumbnails).toHaveCount(0)

    const session = await app.sessions.get(id)!
    session.command({ t: 'say', text: 'drawing', images: ['data:image/svg+xml;base64,PHN2Zz4='] }, viewer)
    await ui(page.locator('.user')).toHaveText('drawing')
    await ui(page.locator('.row.error')).toContainText('not sent, an image could not be saved')
    await page.close()
})

test('after a click on send or stop, typing goes back to the message box', async () => {
    const { page } = await pageFor()
    const box = page.getByRole('textbox', { name: 'message' }), busy = page.getByRole('button', { name: 'thinking', exact: true })
    await box.fill('wait')
    await page.getByRole('button', { name: 'send', exact: true }).click()
    await ui(box).toBeFocused()
    await ui(page.locator('.assistant')).toHaveText('working')
    await page.keyboard.press('Space')
    await ui(box).toHaveValue(' ')
    await ui(busy).toBeVisible()
    await Bun.sleep(450)   // a click right after the send click is ignored
    await busy.click()
    await ui(page.locator('.assistant')).toHaveText('workingstopped')
    await ui(box).toBeFocused()
    await page.close()
})

const stored = (id: string) => app.chats.file(id).json().catch(() => undefined)
const texts = (messages?: { text: string }[]) => messages?.map(m => m.text)

test('queued messages are kept when the agent exits, and sent when the chat is reopened', async () => {
    const { page, id } = await pageFor()
    await ui.poll(() => app.sessions.has(id)).toBe(true)
    const session = (await app.sessions.get(id))!, queued = page.locator('.queued')
    await say(page, 'wait')
    await ui(page.locator('.assistant')).toHaveText('working')
    await queueSay(page, 'one')
    session.receive('nova', 'two')
    // saved at once: no turn has ended, and the app could be killed here
    await ui.poll(async () => texts((await stored(id))?.queued)).toEqual(['one', 'two'])
    session.agent.send({ t: 'say', text: 'exit' })
    await ui(page.locator('.error')).toHaveText('agent exited (code 7)')
    await ui(queued).toHaveText(['one', 'nova: two'])
    await say(page, 'three')   // typed to an agent that has gone
    await ui(page.locator('.error').last()).toHaveText('agent not running')
    await ui(queued).toHaveText(['one', 'nova: two', 'three'])
    await ui.poll(async () => texts((await stored(id))?.queued)).toEqual(['one', 'two', 'three'])
    expect(texts((await stored(id)).rows)).toEqual(['wait', 'working', 'agent exited (code 7)'])

    await fetch(`${app.server.url}session?${new URLSearchParams({ id, cwd: home })}`, { method: 'DELETE' })
    await page.reload()
    await ui(page.locator('.user')).toHaveText(['wait', 'one', 'three'])
    await ui(page.locator('.peer')).toHaveText('nova: two')
    await ui(queued).toHaveCount(0)
    await ui(page.locator('.assistant').filter({ hasText: 'finished' })).toHaveCount(2)
    // delivered ones must not be sent again the next time
    await ui.poll(async () => (await stored(id)).queued).toEqual([])
    await page.close()
}, 20_000)

test('a tab closed while its agent is still starting keeps what was typed, images and all, in order', async () => {
    const starting: Launch = () => {
        const { promise: exited, resolve } = Promise.withResolvers<string>()
        let alive = true
        return { get alive() { return alive }, exited, send() {}, async close() { alive = false; resolve('agent closed') } }
    }
    const id = crypto.randomUUID()
    const session = await new Session(id, home, app.chats, 'early').start(starting)
    session.command({ t: 'say', text: 'first', images: ['data:image/png;base64,iVBORw0KGgo='] }, viewer)
    session.command({ t: 'say', text: 'second' }, viewer)
    await session.close()
    const saved = await stored(id)
    expect(texts(saved.queued)).toEqual(['first', 'second'])
    expect(saved.queued[0].images).toHaveLength(1)
    expect([saved.title, saved.session, saved.rows]).toEqual(['first', '', []])   // nothing was sent, so there is nothing to resume or show

    const again = await new Session(id, home, app.chats, 'early').start(fixture)
    const sent = record(again)
    again.command({ t: 'say', text: 'third' }, viewer)
    expect(texts(again.state.queued)).toEqual(['first', 'second', 'third'])
    await ui.poll(() => sent.length && again.status).toBe('idle')
    expect(sent).toEqual(['first\n\nsecond\n\nthird'])
    expect(again.state.rows.find(row => row.text === 'first')!.images).toEqual(saved.queued[0].images)
    await again.close()
})

test('a message typed after the server has gone stays in the box', async () => {
    const other = serveAgent({ port: 0, home, launch: fixture })
    const { page } = await pageFor(crypto.randomUUID(), other.server.url.toString())
    await other.stop()
    await ui(page.locator('.row.error').last()).toHaveText('agent disconnected')
    await say(page, 'still here')
    await ui(page.getByRole('textbox', { name: 'message' })).toHaveValue('still here')
    await ui(page.locator('.user, .queued')).toHaveCount(0)
    await page.close()
})

const wait = 0.02, quiet = () => Bun.sleep(wait * 60_000 * 1.5)   // minutes: a wait of just over a second, not ten minutes
const woken = (session: Session) => session.state.rows.filter(row => row.text.startsWith('osmium: ')).length
const looping = async () => {
    const other = serveAgent({ port: 0, home, launch: fixture, loop: wait })
    const { page, id } = await pageFor(crypto.randomUUID(), other.server.url.toString())
    const session = await other.sessions.get(id)!
    return { other, page, id, session, close: async () => { await page.close(); await other.stop() } }
}

test('a quiet agent is woken again and again until its loop ends, and the next message turns it back on', async () => {
    const { other, page, id, session, close } = await looping()
    const off = page.getByRole('button', { name: 'end loop' }), address = other.server.url
    const read = async (name = session.name) => (await agentApi(address, { action: 'read', name })).body
    const settled = async () => {
        await ui.poll(() => session.status).toBe('idle')
        const count = woken(session)
        await quiet()
        expect(woken(session)).toBe(count)
        await ui.poll(async () => (await stored(id)).loop).toBe(false)
    }
    await quiet()
    expect([session.state.loop, woken(session)]).toEqual([false, 0])   // nothing was ever asked of it
    await ui(off).toHaveCount(0)

    const sent = record(session)
    await say(page, 'hello')
    await ui(off).toBeVisible()
    await ui(page.locator('.assistant').last()).toHaveText('finished')
    await Bun.sleep(wait * 60_000 / 3)
    expect(woken(session)).toBe(0)
    await ui.poll(() => woken(session), { timeout: 10_000 }).toBeGreaterThan(1)
    const wake = `Continue any unfinished work that does not need an answer from the user. If nothing is left, end your loop: osmium's agent tool (mcp__osmium__agent or osmium_agent), action end_loop.`
    await ui(page.locator('.peer').first()).toHaveText(`osmium: ${wake}`)
    expect(sent[1]).toBe(`[message from osmium]\n${wake}`)
    expect((await read()).loop).toBe(true)
    expect((await agentApi(address, { action: 'list' })).body.agents.find((agent: any) => agent.name === session.name).loop).toBe(true)

    expect((await agentApi(address, { action: 'end_loop', name: session.name })).body).toEqual({ name: session.name, loop: false })
    await ui(off).toHaveCount(0)
    expect((await read()).loop).toBe(false)
    await settled()

    await agentApi(address, { action: 'message', name: session.name, text: 'more', from: 'nova' })
    await ui(off).toBeVisible()
    await off.click()
    await ui(off).toHaveCount(0)
    await ui(page.getByRole('textbox', { name: 'message' })).toBeFocused()
    await settled()

    await say(page, 'wait')   // stopping it by hand means stop
    await ui(off).toBeVisible()
    await page.getByRole('button', { name: 'thinking', exact: true }).click()
    await ui(off).toHaveCount(0)
    await settled()
    await close()
}, 30_000)

test('an agent that is working, waiting on an answer, being written to or gone is not woken', async () => {
    const { page, session, close } = await looping()
    const box = page.getByRole('textbox', { name: 'message' })
    const stays = async () => {
        const count = woken(session)
        await quiet()
        expect(woken(session)).toBe(count)
        return count
    }
    const wakesAfter = (count: number) => ui.poll(() => woken(session), { timeout: 10_000 }).toBeGreaterThan(count)

    await say(page, 'permissions')
    await ui(page.locator('.permission')).toHaveCount(1)
    let count = await stays()
    await page.getByRole('button', { name: 'allow', exact: true }).click()
    await wakesAfter(count)

    await say(page, 'ask later')
    await ui(page.locator('.questions')).toHaveCount(1)
    expect(session.status).toBe('idle')
    count = await stays()
    await page.getByRole('button', { name: 'skip', exact: true }).click()
    await wakesAfter(count)

    await box.fill('half a thought')
    await ui.poll(() => [...session.clients][0]!.data.drafting).toBe(true)
    await ui.poll(() => session.status).toBe('idle')
    count = await stays()
    await box.fill('')
    await wakesAfter(count)

    await say(page, 'exit')
    await ui(page.locator('.error')).toContainText('agent exited (code 7)')
    await stays()
    await close()
}, 40_000)

test('the loop is saved with the chat, carries on once reopened, and leaves a closed agent alone', async () => {
    const id = crypto.randomUUID()
    const open = (minutes = wait, chat = id) => new Session(chat, home, app.chats, 'early', minutes).start(fixture)
    const first = await open()
    first.command({ t: 'say', text: 'hello' }, viewer)
    await ui.poll(async () => (await stored(id))?.rows.at(-1)?.text).toBe('finished')
    await first.close()
    expect((await stored(id)).loop).toBe(true)
    await quiet()
    expect(woken(first)).toBe(0)

    const again = await open()
    await ui.poll(() => woken(again), { timeout: 10_000 }).toBe(1)
    again.endLoop()
    await ui.poll(() => again.status).toBe('idle')
    await again.close()
    const ended = await open()
    await quiet()
    expect([ended.state.loop, woken(ended)]).toEqual([false, 1])
    await ended.close()

    const { loop: _, ...older } = await stored(id)   // saved before there were loops
    await Bun.write(app.chats.file(id), JSON.stringify(older))
    const legacy = await open()
    await quiet()
    expect([legacy.state.loop, woken(legacy)]).toEqual([false, 1])
    await legacy.close()

    const off = await open(0, crypto.randomUUID())
    off.command({ t: 'say', text: 'hello' }, viewer)
    await ui.poll(() => off.state.rows.at(-1)?.text).toBe('finished')
    await Bun.sleep(100)
    expect([off.state.loop, woken(off)]).toEqual([false, 0])
    await off.close()
    expect(primer('luna', 'url')).toContain('mcp__osmium__agent')
    expect(primer('luna', 'url')).toContain('osmium_agent')
    expect(primer('luna', 'url')).toContain('curl')
    expect(primer('luna', 'url')).toContain('"action"')
    expect(primer('luna', 'url')).toContain('end_loop')
    expect(primer('luna', 'url')).not.toContain('/agents/luna')
    expect(primer('luna', 'url', false)).not.toContain('end_loop')   // the loop line is the only place the action is named
}, 30_000)

test('closing the page, reloading or losing the connection stops nothing; closing the tab does', async () => {
    const other = serveAgent({ port: 0, home, launch: fixture })
    try {
        const { page, id } = await pageFor(crypto.randomUUID(), other.server.url.toString())
        await ui.poll(() => other.sessions.has(id)).toBe(true)
        const session = await other.sessions.get(id)!
        await say(page, 'hello')
        await ui(page.locator('.assistant').last()).toHaveText('finished')

        // idle: the page going away leaves it running and its rows as they were
        await page.close()
        await Bun.sleep(300)
        expect(other.sessions.has(id)).toBe(true)
        expect(session.agent.alive).toBe(true)
        expect(session.clients.size).toBe(0)

        // reloading before the old socket is gone still reattaches to the same agent
        const again = await pageFor(id, other.server.url.toString())
        await ui(again.page.locator('.assistant').last()).toHaveText('finished')
        expect(await other.sessions.get(id)).toBe(session)

        // closing the tab (DELETE /session) stops it at once
        await fetch(`${other.server.url}session?${new URLSearchParams({ id, cwd: home })}`, { method: 'DELETE' })
        expect(other.sessions.has(id)).toBe(false)
        expect(session['closing']).toBe(true)
        expect(session.clients.size).toBe(0)
        await again.page.close()
    } finally { await other.stop() }
})

test('a turn keeps going after every page has closed', async () => {
    const other = serveAgent({ port: 0, home, launch: fixture })
    try {
        const { page, id } = await pageFor(crypto.randomUUID(), other.server.url.toString())
        await ui.poll(() => other.sessions.has(id)).toBe(true)
        const session = await other.sessions.get(id)!
        await say(page, 'finish later')
        await ui(page.locator('.assistant')).toHaveText('waiting')
        await page.close()
        await ui.poll(() => session.state.rows.at(-1)?.text).toBe('waiting done')
        expect(session.status).toBe('idle')
        expect(other.sessions.has(id)).toBe(true)
    } finally { await other.stop() }
})

test('closing mid-turn saves the rows, session id and queue as they are', async () => {
    const id = crypto.randomUUID()
    const session = await new Session(id, home, app.chats, 'midturn').start(fixture)
    session.command({ t: 'say', text: 'wait' }, viewer)
    await ui.poll(() => session.state.rows.at(-1)?.text).toBe('working')
    session.receive('nova', 'later')
    await session.close()
    const saved = await stored(id)
    expect(saved.name).toBe('midturn')
    expect(saved.session).toBe('backend-session')
    expect(texts(saved.rows)).toEqual(['wait', 'working'])
    expect(texts(saved.queued)).toEqual(['later'])
})

test('a message to a stopped agent reopens it with its name, parent and earlier rows', async () => {
    const spawned: { session: Session; parent?: string; sender?: string }[] = []
    const other = serveAgent({ port: 0, home, launch: fixture,
        onSpawn: (session, parent, sender) => spawned.push({ session, parent: parent?.id, sender: sender?.id }) })
    let parentPage: Page | undefined
    try {
        const opened = await pageFor(crypto.randomUUID(), other.server.url.toString())
        parentPage = opened.page
        await ui.poll(() => other.sessions.has(opened.id)).toBe(true)
        const parent = await other.sessions.get(opened.id)!
        const started = await agentApi(other.server.url, { action: 'start', text: 'first', from: parent.name })
        expect(started.status).toBe(200)
        const child = await [...other.sessions.values()].at(-1)!
        expect(child.name).toBe(started.body.name)
        expect(child.name).not.toBe(parent.name)
        expect(child.parent).toBe(parent.id)
        expect(spawned.at(-1)).toMatchObject({ session: child, parent: parent.id, sender: parent.id })
        await ui.poll(() => child.state.rows.at(-1)?.text).toBe('finished')

        const childPage = await pageFor(child.id, other.server.url.toString())
        await ui(childPage.page.locator('.peer').first()).toContainText(`${parent.name}: first`)
        await childPage.page.close()
        await fetch(`${other.server.url}session?${new URLSearchParams({ id: child.id, cwd: home })}`, { method: 'DELETE' })
        await ui.poll(() => !other.sessions.has(child.id), { timeout: 3000 }).toBe(true)
        const saved = await other.chats.file(child.id).json()
        expect(saved.name).toBe(child.name)
        expect(saved.parent).toBe(parent.id)

        const response = await agentApi(other.server.url, { action: 'message', name: child.name, text: 'again', from: parent.name, interrupt: true })
        expect(response.body).toEqual({ name: child.name, status: 'reopened' })
        const reopened = await other.sessions.get(child.id)!
        expect(reopened).not.toBe(child)
        expect(reopened.name).toBe(child.name)
        expect(reopened.parent).toBe(parent.id)
        await ui.poll(() => reopened.state.rows.filter(r => r.text === 'finished').length).toBe(2)
        expect(reopened.state.rows.filter(r => r.kind === 'peer').map(r => r.text))
            .toEqual([`${parent.name}: first\n\nWhen finished, message the result to ${parent.name}.`, `${parent.name}: again`])
        expect(spawned.at(-1)).toMatchObject({ session: reopened, parent: parent.id, sender: parent.id })
        await ui.poll(async () => (await other.chats.file(child.id).json()).rows.some((r: { text: string }) => r.text.includes(`${parent.name}: again`))).toBe(true)
        const later = await other.chats.file(child.id).json()
        expect([later.name, later.parent]).toEqual([child.name, parent.id])
    } finally { await parentPage?.close(); await other.stop() }
}, 20_000)

test('a message reopens an exited agent and its open page follows', async () => {
    const other = serveAgent({ port: 0, home, launch: fixture })
    try {
        const { page, id } = await pageFor(crypto.randomUUID(), other.server.url.toString())
        await ui.poll(() => other.sessions.has(id)).toBe(true)
        const old = await other.sessions.get(id)!
        await say(page, 'exit')
        await ui(page.locator('.error')).toContainText('agent exited (code 7)')
        expect(old.status).toBe('exited')
        const response = await agentApi(other.server.url, { action: 'message', name: old.name, text: 'hello', from: 'nova' })
        expect(response.body).toEqual({ name: old.name, status: 'reopened' })
        const fresh = await other.sessions.get(id)!
        expect(fresh).not.toBe(old)
        expect(fresh.name).toBe(old.name)
        expect(old.clients.size).toBe(0)
        expect(fresh.clients.size).toBe(1)
        expect([...fresh.clients][0]!.data.session).toBe(fresh)
        await ui(page.locator('.peer')).toHaveText('nova: hello')
        await ui(page.locator('.assistant').last()).toHaveText('finished')
        await page.close()
    } finally { await other.stop() }
})

test('a new agent does not reuse the name of a recently stopped one', async () => {
    const nameHome = `/tmp/osmium-name-test-${crypto.randomUUID()}`
    await Bun.write(`${nameHome}/.osm/osm.yaml`, 'agent:\n  loop: 0\n')
    const other = serveAgent({ port: 0, home: nameHome, launch: fixture })
    try {
        const { page, id } = await pageFor(crypto.randomUUID(), other.server.url.toString())
        await ui.poll(() => other.sessions.has(id)).toBe(true)
        const stopped = await other.sessions.get(id)!
        await say(page, 'hello')
        await ui(page.locator('.assistant').last()).toHaveText('finished')
        await page.close()
        await fetch(`${other.server.url}session?${new URLSearchParams({ id, cwd: nameHome })}`, { method: 'DELETE' })
        await ui.poll(() => !other.sessions.has(id), { timeout: 3000 }).toBe(true)
        expect((await other.chats.file(id).json()).name).toBe(stopped.name)
        let nextId = ''
        for (let i = 0; i < 5000 && !nextId; i++) {
            const candidate = crypto.randomUUID()
            if (nameFor(candidate, new Set()) === stopped.name) nextId = candidate
        }
        expect(nextId).not.toBe('')
        const nextPage = await pageFor(nextId, other.server.url.toString())
        await ui.poll(() => other.sessions.has(nextId)).toBe(true)
        const next = await other.sessions.get(nextId)!
        expect(next.name).not.toBe(stopped.name)
        await nextPage.page.close()
    } finally { await other.stop(); await rm(nameHome, { recursive: true, force: true }) }
})

test('the listing shows running agents, then the 20 latest stopped chats from the last 7 days', async () => {
    const listingHome = `/tmp/osmium-listing-test-${crypto.randomUUID()}`
    const listing = serveAgent({ port: 0, home: listingHome, launch: fixture })
    let r1Page: Page | undefined, r2Page: Page | undefined
    try {
        await Bun.write(`${listingHome}/.osm/osm.yaml`, 'agent:\n  loop: 0\n')
        const dir = `${listingHome}/.osm/chats`
        await mkdir(dir, { recursive: true })
        const write = async (id: string, name: string, time: Date, extra: object = {}) => {
            const path = `${dir}/${id}.json`
            await Bun.write(path, JSON.stringify({ id, name, title: `title ${name}`, cwd: '/work', updated: time.toISOString(), session: 's', spec: 'fixture/model', loop: false, rows: [{ kind: 'user', text: `hello ${name}` }, { kind: 'assistant', text: 'ok' }], ...extra }))
            await utimes(path, time, time)
        }
        for (let i = 1; i <= 22; i++) await write(`chat-${i}`, `name-${i}`, new Date(Date.now() - (23 - i) * 1000),
            i === 22 ? { rows: [{ kind: 'user', text: 'hello name-22', images: ['one.png', 'two.png'] }, { kind: 'assistant', text: 'ok' }] } : {})
        await write('ancient', 'ancient', new Date(Date.now() - 8 * 24 * 60 * 60 * 1000))

        const r1 = await pageFor(crypto.randomUUID(), listing.server.url.toString())
        r1Page = r1.page
        await ui.poll(() => listing.sessions.has(r1.id)).toBe(true)
        await agentApi(listing.server.url, { action: 'rename', name: (await listing.sessions.get(r1.id)!).name, text: 'Running One' })
        const r2 = await pageFor(crypto.randomUUID(), listing.server.url.toString())
        r2Page = r2.page
        await ui.poll(() => listing.sessions.has(r2.id)).toBe(true)
        const s1 = await listing.sessions.get(r1.id)!, s2 = await listing.sessions.get(r2.id)!
        await ui.poll(() => !!s1.spec && !!s2.spec).toBe(true)
        const cwd = listing.chats.cwd(home)

        const list = (await agentApi(listing.server.url, { action: 'list' })).body.agents
        expect(list).toHaveLength(22)
        expect(list[0]).toEqual({ name: s1.name, title: 'Running One', status: 'idle', model: 'fixture/model', cwd, loop: false })
        expect(list[1]).toEqual({ name: s2.name, title: '', status: 'idle', model: 'fixture/model', cwd, loop: false })
        expect(list[2]).toEqual({ name: 'name-22', title: 'title name-22', status: 'stopped', model: 'fixture/model', cwd: '/work', loop: false })
        expect(list).toContainEqual({ name: 'name-3', title: 'title name-3', status: 'stopped', model: 'fixture/model', cwd: '/work', loop: false })
        expect(list.some((agent: any) => ['name-2', 'name-1', 'ancient'].includes(agent.name))).toBe(false)

        const detail = (await agentApi(listing.server.url, { action: 'read', name: 'name-22' })).body
        expect(detail).toEqual({ name: 'name-22', title: 'title name-22', status: 'stopped', loop: false, total: 2,
            rows: [{ kind: 'user', text: 'hello name-22', images: 2 }, { kind: 'assistant', text: 'ok' }] })
        expect((await agentApi(listing.server.url, { action: 'read', name: 'title name-22' })).body).toEqual(detail)
        expect((await agentApi(listing.server.url, { action: 'read', name: 'chat-22' })).body).toEqual(detail)
        expect((await agentApi(listing.server.url, { action: 'read', name: 'name-22', last: 1 })).body).toEqual({ ...detail, rows: [detail.rows[1]] })

        const renamed = await agentApi(listing.server.url, { action: 'rename', name: 'name-22', text: 'Renamed' })
        expect(renamed.body).toEqual({ name: 'name-22', title: 'Renamed' })
        expect((await agentApi(listing.server.url, { action: 'list' })).body.agents).toContainEqual({ name: 'name-22', title: 'Renamed', status: 'stopped', model: 'fixture/model', cwd: '/work', loop: false })
        expect((await agentApi(listing.server.url, { action: 'read', name: 'name-22' })).body).toEqual({ ...detail, title: 'Renamed' })
    } finally {
        await r1Page?.close(); await r2Page?.close(); await listing.stop(); await rm(listingHome, { recursive: true, force: true })
    }
}, 20_000)

test('concurrent messages reopen a stopped agent once and deliver each text once', async () => {
    const testHome = `/tmp/osmium-reopen-race-${crypto.randomUUID()}`
    await Bun.write(`${testHome}/.osm/osm.yaml`, 'agent:\n  loop: 0\n')
    let launches = 0
    const received: string[] = [], agents: ReturnType<Launch>[] = []
    const launching: Launch = (options, emit) => {
        launches++
        const agent = fixture(options, emit)
        agents.push(agent)
        const send = agent.send
        agent.send = message => {
            if (message.t === 'say') received.push(message.text.replace(/^<osmium>.*?<\/osmium>\n\n/s, ''))
            send(message)
        }
        return agent
    }
    const other = serveAgent({ port: 0, home: testHome, launch: launching })
    try {
        const { page, id } = await pageFor(crypto.randomUUID(), other.server.url.toString())
        await ui.poll(() => other.sessions.has(id)).toBe(true)
        const stopped = await other.sessions.get(id)!
        await say(page, 'hello')
        await ui(page.locator('.assistant').last()).toHaveText('finished')
        await page.close()
        await Bun.sleep(200)
        expect(other.sessions.has(id)).toBe(true)   // closing the page left it alone
        await fetch(`${other.server.url}session?${new URLSearchParams({ id, cwd: testHome })}`, { method: 'DELETE' })
        await ui.poll(() => !other.sessions.has(id), { timeout: 3000 }).toBe(true)
        expect(launches).toBe(1)
        received.length = 0
        const markers = ['alpha-1', 'bravo-2', 'charlie-3']
        const responses = await Promise.all(markers.map(async text => {
            const response = await agentApi(other.server.url, { action: 'message', name: stopped.name, text, from: 'nova' })
            return [response.status, response.body] as const
        }))
        expect(responses.map(([status]) => status)).toEqual([200, 200, 200])
        expect(launches).toBe(2)
        await ui.poll(() => other.sessions.has(id)).toBe(true)
        const reopened = await other.sessions.get(id)!
        await ui.poll(() => reopened.state.rows.filter(r => r.kind === 'peer').map(r => r.text).sort())
            .toEqual(markers.map(m => `nova: ${m}`).sort())
        const transcript = received.join('\n')
        for (const marker of markers) expect(transcript.split(marker)).toHaveLength(2)
    } finally {
        await other.stop()
        for (const agent of agents) await agent.close()
        await rm(testHome, { recursive: true, force: true })
    }
}, 20_000)

test('concurrent messages reopen an exited agent once and deliver each text once', async () => {
    const testHome = `/tmp/osmium-reopen-race-${crypto.randomUUID()}`
    await Bun.write(`${testHome}/.osm/osm.yaml`, 'agent:\n  loop: 0\n')
    let launches = 0
    const received: string[] = [], agents: ReturnType<Launch>[] = []
    const launching: Launch = (options, emit) => {
        launches++
        const agent = fixture(options, emit)
        agents.push(agent)
        const send = agent.send
        agent.send = message => {
            if (message.t === 'say') received.push(message.text.replace(/^<osmium>.*?<\/osmium>\n\n/s, ''))
            send(message)
        }
        return agent
    }
    const other = serveAgent({ port: 0, home: testHome, launch: launching })
    try {
        const { page, id } = await pageFor(crypto.randomUUID(), other.server.url.toString())
        await ui.poll(() => other.sessions.has(id)).toBe(true)
        const old = await other.sessions.get(id)!
        await say(page, 'exit')
        await ui(page.locator('.error')).toContainText('agent exited (code 7)')
        expect(launches).toBe(1)
        received.length = 0
        const markers = ['delta-1', 'echo-2', 'foxtrot-3']
        const responses = await Promise.all(markers.map(async text => {
            const response = await agentApi(other.server.url, { action: 'message', name: old.name, text, from: 'nova' })
            return [response.status, response.body] as const
        }))
        expect(responses.map(([status]) => status)).toEqual([200, 200, 200])
        expect(launches).toBe(2)
        await ui.poll(() => other.sessions.has(id)).toBe(true)
        const fresh = await other.sessions.get(id)!
        expect(fresh).not.toBe(old)
        await ui.poll(() => fresh.state.rows.filter(r => r.kind === 'peer').map(r => r.text).sort())
            .toEqual(markers.map(m => `nova: ${m}`).sort())
        const transcript = received.join('\n')
        for (const marker of markers) expect(transcript.split(marker)).toHaveLength(2)
        await page.close()
    } finally {
        await other.stop()
        for (const agent of agents) await agent.close()
        await rm(testHome, { recursive: true, force: true })
    }
}, 20_000)

test('a server restart reconnects an open page and keeps its rows', async () => {
    const testHome = `/tmp/osmium-restart-${crypto.randomUUID()}`
    await Bun.write(`${testHome}/.osm/osm.yaml`, 'agent:\n  loop: 0\n')
    const first = serveAgent({ port: 0, home: testHome, launch: fixture })
    const port = first.server.port
    let second: ReturnType<typeof serveAgent> | undefined, page: Page | undefined
    try {
        const opened = await pageFor(crypto.randomUUID(), first.server.url.toString())
        page = opened.page
        const id = opened.id
        await ui.poll(() => first.sessions.has(id)).toBe(true)
        await say(page, 'hello')
        await ui(page.locator('.assistant').last()).toHaveText('finished')
        await first.stop()
        second = serveAgent({ port, home: testHome, launch: fixture })
        await ui.poll(() => second!.sessions.has(id), { timeout: 5000 }).toBe(true)
        await ui(page.locator('.row.error')).toHaveCount(0)
        await ui(page.locator('.user')).toHaveText('hello')
        await say(page, 'again')
        await ui(page.locator('.user')).toHaveText(['hello', 'again'])
        await ui(page.locator('.assistant').last()).toHaveText('finished')
    } finally {
        await page?.close(); await second?.stop(); await rm(testHome, { recursive: true, force: true })
    }
}, 20_000)

test('a server that is stopping starts no agent and takes no message', async () => {
    const testHome = `/tmp/osmium-stopping-${crypto.randomUUID()}`
    await Bun.write(`${testHome}/.osm/osm.yaml`, 'agent:\n  loop: 0\n')
    let launches = 0
    const slow: Launch = (options, emit) => {
        launches++
        const agent = fixture(options, emit)
        return { get alive() { return agent.alive }, exited: agent.exited, send: message => agent.send(message), close: async () => { await Bun.sleep(2000); await agent.close() } }
    }
    const stopping = serveAgent({ port: 0, home: testHome, launch: slow })
    let page: Page | undefined
    try {
        const opened = await pageFor(crypto.randomUUID(), stopping.server.url.toString())
        page = opened.page
        await ui.poll(() => stopping.sessions.has(opened.id)).toBe(true)
        const done = stopping.stop()   // the open page keeps trying to reconnect meanwhile
        await Bun.sleep(1200)
        expect((await fetch(`${stopping.server.url}agents`, { method: 'POST', headers: { 'content-type': 'application/json' }, body: JSON.stringify({ action: 'message', name: 'x', text: 'hello' }) })).status).toBe(503)
        await done
        expect(launches).toBe(1)
    } finally { await page?.close(); await rm(testHome, { recursive: true, force: true }) }
}, 20_000)

test('a queued message of the person can be taken back with its server id', async () => {
    const { page, id } = await pageFor()
    await ui.poll(() => app.sessions.has(id)).toBe(true)
    const session = (await app.sessions.get(id))!
    const box = page.getByRole('textbox', { name: 'message' }), queued = page.locator('.queued')
    await say(page, 'wait')
    await ui(page.getByRole('button', { name: 'thinking', exact: true })).toBeVisible()
    await queueSay(page, 'first')
    await queueSay(page, 'second')
    session.receive('nova', 'later')
    await ui(queued).toHaveText(['first', 'second', 'nova: later'])
    expect(await queued.locator('button').count()).toBe(2)
    expect(await queued.nth(2).locator('button').count()).toBe(0)

    // the button only exists once the server's own queued ids have arrived
    await queued.first().getByRole('button', { name: '×' }).click()
    await ui(queued).toHaveText(['second', 'nova: later'])
    await ui(box).toHaveValue('first')
    expect(session.state.queued.map(m => m.text)).toEqual(['second', 'later'])
    await ui.poll(async () => texts((await stored(id))?.queued)).toEqual(['second', 'later'])

    await box.fill('draft')
    await queued.first().getByRole('button', { name: '×' }).click()
    await ui(queued).toHaveText(['nova: later'])
    await ui(box).toHaveValue('draft')
    await box.fill('')

    await page.getByRole('button', { name: 'thinking', exact: true }).click()
    await ui.poll(() => session.status).toBe('idle')
    expect(session.state.rows.filter(r => r.kind === 'user' || r.kind === 'peer').map(r => r.text))
        .toEqual(['wait', 'nova: later'])
    await page.close()
})

test('a double click on send does not stop the turn it just started; enter still sends', async () => {
    const { page, id } = await pageFor()
    await ui.poll(() => app.sessions.has(id)).toBe(true)
    const session = (await app.sessions.get(id))!
    const box = page.getByRole('textbox', { name: 'message' }), busy = page.getByRole('button', { name: 'thinking', exact: true })
    await box.fill('wait')
    const button = page.getByRole('button', { name: 'send', exact: true }), rect = (await button.boundingBox())!
    await page.mouse.dblclick(rect.x + rect.width / 2, rect.y + rect.height / 2)
    await ui(busy).toBeVisible()
    await ui(page.locator('.assistant')).toHaveText('working')
    await Bun.sleep(150)
    expect(session.status).toBe('working')
    expect(session.state.rows.some(r => r.text.includes('stopped'))).toBe(false)

    await box.fill('later')
    await busy.press('Control+Enter')
    await ui(busy).toBeVisible()
    await ui(page.locator('.queued')).toHaveText(['later'])
    expect(session.status).toBe('working')

    await Bun.sleep(450)
    await busy.click()
    await ui.poll(() => session.status).toBe('idle')
    await ui(page.locator('.queued')).toHaveCount(0)
    expect(session.state.rows.some(r => r.text.includes('workingstopped'))).toBe(true)
    expect(session.state.rows.at(-1)?.text).toContain('finished')
    await page.close()
})

test('an interrupt waits in front of older queued messages and is delivered alone when it cannot share', async () => {
    const { page, id } = await pageFor()
    await ui.poll(() => app.sessions.has(id)).toBe(true)
    const session = (await app.sessions.get(id))!
    const type = (text: string) => session.command({ t: 'say', text, queue: true }, viewer)
    await say(page, 'wait')
    await ui(page.locator('.assistant')).toHaveText('working')
    const sent = record(session)
    type('one'); session.receive('nova', 'two'); type('three')
    expect(session.state.queued.map(m => m.text)).toEqual(['one', 'two', 'three'])
    expect(session.receive('ivy', 'now', true)).toBe('queued until it is ready')
    expect(session.state.queued.map(m => [m.from, m.text])).toEqual([['ivy', 'now'], ['', 'one'], ['nova', 'two'], ['', 'three']])
    await ui.poll(() => session.status === 'idle' && !session.state.queued.length).toBe(true)
    expect(sent).toEqual(['stop', '[message from ivy]\nnow', 'one\n\n[message from nova]\ntwo', 'three'])
    expect(session.state.rows.filter(r => r.kind === 'user' || r.kind === 'peer').map(r => r.text))
        .toEqual(['wait', 'ivy: now', 'one', 'nova: two', 'three'])
    await page.close()
})

test('an interrupt while the agent is still starting stays first and alone before older queued text', async () => {
    const id = crypto.randomUUID()
    await Bun.write(app.chats.file(id), JSON.stringify({ id, title: 'old', cwd: app.chats.cwd(home), updated: '2026-01-01T00:00:00Z', session: '', spec: 'fixture/model', rows: [], queued: [{ id: crypto.randomUUID(), from: '', text: 'older' }] }))
    const session = await new Session(id, home, app.chats, 'early').start(fixture)
    const sent = record(session)
    expect(session.receive('ivy', 'now', true)).toBe('queued until it is ready')
    expect(session.state.queued.map(m => [m.from, m.text])).toEqual([['ivy', 'now'], ['', 'older']])
    await ui.poll(() => session.status === 'idle' && !session.state.queued.length).toBe(true)
    expect(sent).toEqual(['[message from ivy]\nnow', 'older'])
    expect(session.state.rows.filter(r => r.kind === 'user' || r.kind === 'peer').map(r => [r.kind, r.text]))
        .toEqual([['peer', 'ivy: now'], ['user', 'older']])
    await session.close()
})

test('history leaves out a claude log both under the chat id and the session id, keeping unsaved logs', async () => {
    const id = crypto.randomUUID(), session = `session-${crypto.randomUUID()}`, unsaved = `legacy-${crypto.randomUUID()}`
    await Bun.write(app.chats.file(id), JSON.stringify({ id, title: 'native', cwd: app.chats.cwd(home), updated: '2026-01-01T00:00:00Z', session, spec: 'fixture/model', rows: [{ kind: 'user', text: 'hi' }] }))
    const dir = app.chats.legacyDir(home), log = { type: 'user', message: { content: 'old' } }
    for (const name of [id, session, unsaved]) await Bun.write(`${dir}/${name}.jsonl`, JSON.stringify(log) + '\n')
    const history = await app.chats.list(home)
    expect(history.filter(chat => chat.id === id)).toHaveLength(1)
    expect(history.some(chat => chat.id === session)).toBe(false)
    expect(history.filter(chat => chat.id === unsaved)).toHaveLength(1)
})

test('saved agent names show before past chat titles, and pass through the list', async () => {
    const id = crypto.randomUUID(), plain = crypto.randomUUID()
    const write = (chatId: string, title: string, name?: string) => Bun.write(app.chats.file(chatId), JSON.stringify({ id: chatId, title, cwd: app.chats.cwd(home), updated: '2026-01-01T00:00:00Z', session: `session-${chatId}`, spec: 'fixture/model', rows: [{ kind: 'user', text: title }], ...(name ? { name } : {}) }))
    await write(id, 'i restarted to pick up changes...', 'arlo')
    await write(plain, 'a plain chat')
    const history = await app.chats.list(home)
    expect(history.find(chat => chat.id === id)).toMatchObject({ name: 'arlo', title: 'i restarted to pick up changes...' })
    expect(history.find(chat => chat.id === plain)?.name).toBeUndefined()

    const { page } = await pageFor()
    await page.keyboard.down('Alt')
    const aside = page.locator('aside')
    await ui(aside).toHaveClass('visible')
    await ui(aside.getByRole('button', { name: 'arlo · i restarted to pick up changes...', exact: true })).toBeVisible()
    await ui(aside.getByRole('button', { name: 'a plain chat', exact: true })).toBeVisible()
    await page.keyboard.up('Alt')
    await page.close()
})

test('steering sends images at once, leaves older queued messages waiting, and keeps the loop on', async () => {
    const { page, id } = await pageFor()
    await ui.poll(() => app.sessions.has(id)).toBe(true)
    const session = (await app.sessions.get(id))!
    const box = page.getByRole('textbox', { name: 'message' })
    const red = await drawn(page, 'red')
    await say(page, 'wait')
    await ui(page.getByRole('button', { name: 'thinking', exact: true })).toBeVisible()
    await queueSay(page, 'older')
    const sent: any[] = [], send = session.agent.send
    session.agent.send = message => { sent.push(message); send(message) }
    await pasteFiles(box, [['image.png', 'image/png', red]])
    await ui(page.locator('.attached img')).toHaveCount(1)
    await box.fill('steer now')
    await box.press('Enter')
    await ui(page.locator('.user')).toHaveText(['wait', 'steer now'])
    await ui(page.locator('.user img')).toHaveCount(1)
    await ui(page.locator('.queued')).toHaveText(['older'])
    await ui(page.getByRole('button', { name: 'thinking', exact: true })).toBeVisible()
    expect(session.state.loop).toBe(true)
    const steer = sent.find(message => message.t === 'say' && message.steer)
    expect(steer?.text).toContain('steer now')
    expect(steer?.images).toHaveLength(1)
    expect(sent.some(message => message.t === 'stop')).toBe(false)
    await page.close()
})

test('a steered message does not cancel a pending permission or question', async () => {
    const { page, id } = await pageFor()
    await ui.poll(() => app.sessions.has(id)).toBe(true)
    const session = (await app.sessions.get(id))!
    const box = page.getByRole('textbox', { name: 'message' })
    const sent: any[] = [], send = session.agent.send
    session.agent.send = message => { sent.push(message); send(message) }
    await say(page, 'permissions')
    await ui(page.locator('.permission')).toHaveCount(1)
    await box.fill('while asking'); await box.press('Enter')
    await ui(page.locator('.permission')).toHaveCount(1)
    await ui(page.locator('.user')).toHaveText(['permissions', 'while asking'])
    expect(sent.some(message => message.t === 'stop')).toBe(false)
    await page.getByRole('button', { name: 'allow', exact: true }).click()
    await ui(page.locator('.assistant').last()).toHaveText('allowed')
    await ui.poll(() => session.status).toBe('idle')

    await say(page, 'questions')
    await ui(page.locator('.questions')).toHaveCount(1)
    await box.fill('while answering'); await box.press('Enter')
    await ui(page.locator('.questions')).toHaveCount(1)
    await ui(page.locator('.user')).toHaveText(['permissions', 'while asking', 'questions', 'while answering'])
    expect(sent.some(message => message.t === 'stop')).toBe(false)
    await page.getByRole('button', { name: 'skip', exact: true }).click()
    await ui(page.locator('.assistant').last()).toHaveText('null')
    await page.close()
})

test('a failed steer goes to the front of the queue and is delivered after the turn ends', async () => {
    const { page, id } = await pageFor()
    await ui.poll(() => app.sessions.has(id)).toBe(true)
    const session = (await app.sessions.get(id))!
    const box = page.getByRole('textbox', { name: 'message' })
    await say(page, 'wait')
    await ui(page.getByRole('button', { name: 'thinking', exact: true })).toBeVisible()
    await queueSay(page, 'older')
    await box.fill('steer fails'); await box.press('Enter')
    await ui(page.locator('.queued')).toHaveText(['steer fails', 'older'])
    await ui(page.locator('.user')).toHaveText(['wait'])
    expect(session.state.rows.some(row => row.kind === 'error')).toBe(false)
    await page.getByRole('button', { name: 'thinking', exact: true }).click()
    await ui.poll(() => session.status === 'idle' && !session.state.queued.length).toBe(true)
    await ui(page.locator('.user')).toHaveText(['wait', 'steer fails', 'older'])
    expect(session.state.rows.at(-1)?.text).toContain('finished')
    await page.close()
})
