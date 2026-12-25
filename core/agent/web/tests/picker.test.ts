import { afterAll, beforeAll, expect, test } from "bun:test"
import { chromium, expect as ui, type Browser } from "@playwright/test"
import { mkdir, mkdtemp, readFile, rm, writeFile } from "node:fs/promises"
import { tmpdir } from "node:os"
import { join } from "node:path"
import { serveAgent } from "../server"
import { Models } from "../models"
import { nearestEffort } from "../../acp"
import type { Agent, Launch } from "../../launch"
import type { msgIn, msgOut } from "../../proto"
import type { UsageValues } from "../../../shell/usage"

const home = await mkdtemp(join(tmpdir(), "osmium-picker-test-"))
const ids = ['deepseek/deepseek-v4.1-flash', 'zai/glm-5.4', 'moonshotai/kimi-k3']
const names = {
    'deepseek/deepseek-v4.1-flash': 'DeepSeek V4.1 Flash',
    'zai/glm-5.4': 'GLM 5.4',
    'moonshotai/kimi-k3': 'Kimi K3',
}
const lid = (values: string[]) => [...values.map(value => ({ value, name: value === 'none' ? 'None' : value.charAt(0).toUpperCase() + value.slice(1) })), { value: 'default', name: 'Default' }]
const claudeLevels = lid(['low', 'medium', 'high', 'xhigh', 'max'])
const efforts = (provider: string, model: string) => provider === 'claude' ? claudeLevels
    : /deepseek-v4\.1-flash/.test(model) ? lid(['none', 'low', 'high', 'max']) : lid(['low', 'high', 'max'])
const opencodeModels = [
    { value: 'vercel/deepseek/deepseek-v4.1-flash', name: 'Vercel AI Gateway/DeepSeek V4.1 Flash' },
    { value: 'vercel/zai/glm-5.4', name: 'Vercel AI Gateway/GLM 5.4' },
    { value: 'vercel/moonshotai/kimi-k3', name: 'Vercel AI Gateway/Kimi K3' },
]
const claudeModels = [
    { value: 'default', name: 'Default' }, { value: 'opus', name: 'Opus' }, { value: 'fable', name: 'Fable' },
    { value: 'sonnet', name: 'Sonnet' }, { value: 'haiku', name: 'Haiku' },
]

type Launched = { options: any, closed: boolean, messages: msgIn[], wanted: string, effort: string, model: string }
let launches: Launched[] = []
const launch: Launch = (options, emit) => {
    const full = options.spec || options.config?.model || 'claude/opus'
    const provider = full.split('/')[0]!, models = provider === 'claude' ? claudeModels : opencodeModels
    let model = full.split('/').slice(1).join('/') || (provider === 'claude' ? 'opus' : opencodeModels[0]!.value)
    if (!models.some(entry => entry.value === model)) model = provider === 'claude' ? 'opus' : opencodeModels[0]!.value
    let wanted = options.config?.effort ?? 'xhigh'
    let effort = nearestEffort(efforts(provider, model).map(level => level.value), wanted, 'default') ?? 'default'
    let alive = true, held = false
    const { promise: exited, resolve } = Promise.withResolvers<string>()
    const sessionId = options.resume || `sess-${crypto.randomUUID()}`
    const info: Launched = { options, closed: false, messages: [], wanted, effort, model }
    launches.push(info)
    const sendModels = () => emit({ t: 'models', models: { current: model, list: models, effort: { current: effort, list: efforts(provider, model) } } })
    const send = async (message: msgIn) => {
        info.messages.push(message)
        if (message.t === 'model') {
            model = message.value
            effort = nearestEffort(efforts(provider, model).map(level => level.value), wanted, 'default') ?? effort
            info.model = model; info.effort = effort
            emit({ t: 'session', id: sessionId, spec: `${provider}/${model}` })
            sendModels()
        } else if (message.t === 'effort') {
            wanted = message.value; info.wanted = wanted
            if (efforts(provider, model).some(level => level.value === message.value)) { effort = message.value; info.effort = effort }
            sendModels()
        } else if (message.t === 'stop') {
            if (held) { held = false; emit({ t: 'end', error: false }) }
        } else if (message.t === 'say') {
            const text = message.text.replace(/^<osmium>[\s\S]*?<\/osmium>\n\n/, '')
            if (text === 'wait') { held = true; emit({ t: 'delta', response: 'working' }); return }
            emit({ t: 'delta', response: `done: ${text}` })
            emit({ t: 'end', error: false })
        }
    }
    queueMicrotask(() => {
        emit({ t: 'session', id: sessionId, spec: `${provider}/${model}` })
        sendModels()
        emit({ t: 'ready' })
    })
    const agent: Agent = {
        get alive() { return alive },
        exited,
        send: message => { void send(message) },
        close: async () => { alive = false; info.closed = true; resolve('agent closed') },
    }
    return agent
}

const usage: UsageValues = {
    claude: { percent: 42, resets: Date.now() + 3 * 60 * 60_000, at: Date.now() },
    vercel: { percent: 10, resets: Date.now() + 20 * 24 * 60 * 60_000, at: Date.now() },
}
let app: ReturnType<typeof serveAgent>, browser: Browser
beforeAll(async () => {
    await mkdir(join(home, '.osm'), { recursive: true })
    await writeFile(join(home, '.osm', 'models.json'), JSON.stringify({ at: Date.now(), names }))
    const models = new Models({ home, ids, env: { AI_GATEWAY_API_KEY: 'test-key' }, fetch: async () => { throw new Error('offline') } })
    app = serveAgent({ port: 0, home, launch, models, usage: () => usage })
    browser = await chromium.launch()
})
afterAll(async () => { await browser.close(); await app.stop(); await rm(home, { recursive: true, force: true }) })

async function pageFor(id: string = crypto.randomUUID(), options: { spec?: string, viewport?: { width: number, height: number } } = {}) {
    const page = await browser.newPage({ viewport: options.viewport ?? { width: 900, height: 600 } })
    const url = `${app.server.url}?${new URLSearchParams({ id, cwd: home, ...(options.spec ? { spec: options.spec } : {}) })}`
    await page.goto(url)
    await ui(page.locator('.surface.active textarea')).toBeFocused()
    return { page, id }
}
const say = async (page: Awaited<ReturnType<typeof pageFor>>['page'], text: string) => {
    await page.locator('.surface.active textarea').fill(text)
    await page.locator('.surface.active textarea').press('Enter')
}
const session = async (id: string) => app.sessions.get(id)!
const openPicker = async (page: Awaited<ReturnType<typeof pageFor>>['page']) => {
    await page.keyboard.press('Alt+KeyM')
    await ui(page.locator('.picker')).toBeVisible()
    await ui(page.locator('.picker-model').first()).toBeVisible()
}

test('models and usage routes return the groups and the snapshot', async () => {
    const models = await fetch(`${app.server.url}models`).then(r => r.json())
    expect(models.groups).toEqual([
        { name: 'claude', models: [{ spec: 'claude/opus', name: 'Opus' }, { spec: 'claude/sonnet', name: 'Sonnet' }, { spec: 'claude/haiku', name: 'Haiku' }] },
        { name: 'token pass', models: [
            { spec: 'opencode/vercel/deepseek/deepseek-v4.1-flash', name: 'DeepSeek V4.1 Flash' },
            { spec: 'opencode/vercel/zai/glm-5.4', name: 'GLM 5.4' },
            { spec: 'opencode/vercel/moonshotai/kimi-k3', name: 'Kimi K3' },
        ] },
    ])
    expect(await fetch(`${app.server.url}usage`).then(r => r.json())).toEqual(usage)
})

test('the picker shows groups, nice names, check on the current model, thinking levels and both usage bars', async () => {
    const { page } = await pageFor()
    await openPicker(page)
    await ui(page.locator('.picker-heading')).toHaveText(['claude', 'token pass'])
    await ui(page.getByRole('listbox')).toHaveCount(1)
    await ui(page.getByRole('option')).toHaveText(['Opus✓', 'Sonnet', 'Haiku', 'DeepSeek V4.1 Flash', 'GLM 5.4', 'Kimi K3'])
    const selected = page.locator('.picker-model.selected')
    await ui(selected).toContainText('Opus')
    await ui(selected).toHaveAttribute('aria-selected', 'true')
    await ui(selected).toBeFocused()
    expect(await selected.evaluate(el => getComputedStyle(el).outlineStyle)).toBe('none')
    const text = await page.locator('.picker').innerText()
    expect(text).not.toContain('claude/opus')
    expect(text).not.toContain('vercel/')
    expect(text).not.toContain('opencode/')
    expect(text).not.toContain('deepseek/deepseek')
    // thinking: lowest left, default left out, current filled
    await ui(page.locator('.picker-level')).toHaveText(['low', 'medium', 'high', 'xhigh', 'max'])
    await ui(page.locator('.picker-level.selected')).toHaveText('xhigh')
    await ui(page.locator('.picker-level[aria-pressed=true]')).toHaveText('xhigh')
    // usage bars: the sidebar's own bars, claude and vercel monthly
    await ui(page.locator('.picker .usage .usage-row')).toHaveCount(2)
    await ui(page.locator('.picker .usage .usage-row span:first-child')).toHaveText(['claude 5h', 'vercel monthly'])
    expect(await page.locator('.picker .usage .usage-row').first().evaluate(el => { const s = getComputedStyle(el); return { top: s.paddingTop, left: s.paddingLeft, bg: s.backgroundColor } })).toEqual({ top: '0px', left: '0px', bg: 'rgba(0, 0, 0, 0)' })
    // panel above the composer, aligned left, at most 420px wide
    const box = (await page.locator('.picker').boundingBox())!, composer = (await page.locator('.surface.active .composer').boundingBox())!
    expect(box.width).toBeLessThanOrEqual(420)
    expect(Math.abs(box.x - composer.x)).toBeLessThanOrEqual(1)
    expect(box.y + box.height).toBeLessThanOrEqual(composer.y)
    // as much room under the last bar as the panel has on its sides
    const padding = await page.locator('.picker').evaluate(el => { const s = getComputedStyle(el); return [parseFloat(s.paddingLeft), parseFloat(s.paddingBottom)] })
    expect(padding[1]).toBe(padding[0])
    const lastBar = (await page.locator('.picker .usage .usage-row').last().boundingBox())!
    expect(box.y + box.height - (lastBar.y + lastBar.height)).toBeLessThanOrEqual(padding[0]! + 2)
    await page.close()
})

test('keys move through models, type-ahead jumps by name, escape and alt+m close', async () => {
    const { page } = await pageFor()
    await openPicker(page)
    await ui(page.locator('.picker-model.selected')).toBeFocused()
    await page.keyboard.press('ArrowDown')
    await ui(page.getByRole('option', { name: 'Sonnet' })).toBeFocused()
    await page.keyboard.press('ArrowUp')
    await ui(page.getByRole('option', { name: 'Opus' })).toBeFocused()
    await page.keyboard.press('ArrowUp')
    await ui(page.getByRole('option', { name: 'Kimi K3' })).toBeFocused()
    await page.keyboard.press('d')
    await ui(page.getByRole('option', { name: 'DeepSeek V4.1 Flash' })).toBeFocused()
    await page.keyboard.press('g')
    await ui(page.getByRole('option', { name: 'GLM 5.4' })).toBeFocused()
    await page.keyboard.press('l')
    await ui(page.getByRole('option', { name: 'GLM 5.4' })).toBeFocused()
    for (let i = 0; i < 20; i++) {
        await page.keyboard.press('Tab')
        if (await page.evaluate(() => document.activeElement?.classList.contains('picker-level'))) break
    }
    expect(await page.evaluate(() => document.activeElement?.classList.contains('picker-level'))).toBe(true)
    expect(await page.locator('.picker-level:focus').evaluate(el => getComputedStyle(el).outlineStyle)).not.toBe('none')
    await page.keyboard.press('Escape')
    await ui(page.locator('.picker')).toHaveCount(0)
    await ui(page.locator('.surface.active textarea')).toBeFocused()
    await openPicker(page)
    await page.keyboard.press('Alt+KeyM')
    await ui(page.locator('.picker')).toHaveCount(0)
    await ui(page.locator('.surface.active textarea')).toBeFocused()
    await page.close()
})

test('a model the chat uses that is not in the list stays visible on top', async () => {
    const { page } = await pageFor(crypto.randomUUID(), { spec: 'claude/fable' })
    await openPicker(page)
    await ui(page.locator('.picker-heading')).toHaveText(['current', 'claude', 'token pass'])
    await ui(page.locator('.picker-model')).toHaveText(['Fable✓', 'Opus', 'Sonnet', 'Haiku', 'DeepSeek V4.1 Flash', 'GLM 5.4', 'Kimi K3'])
    await ui(page.locator('.picker-model.selected')).toBeFocused()
    await page.close()
})

test('same-provider model picks switch in place and keep the chat', async () => {
    const { page, id } = await pageFor()
    await say(page, 'hello')
    await ui(page.locator('.surface.active .assistant').last()).toContainText('done: hello')
    const before = await session(id)
    await openPicker(page)
    await page.getByRole('option').filter({ hasText: 'Sonnet' }).click()
    await ui(page.locator('.picker')).toHaveCount(0)
    await ui.poll(async () => (await session(id)).spec).toBe('claude/sonnet')
    expect(await session(id)).toBe(before)
    await ui.poll(async () => (await before).state.models?.current).toBe('sonnet')
    await ui.poll(async () => (await app.chats.file(id).json()).spec).toBe('claude/sonnet')
    await ui(page.locator('.surface.active .assistant').last()).toContainText('done: hello')
    await ui(page.locator('.surface.active textarea')).toBeFocused()
    await page.close()
})

test('left and right change thinking at once, off is none, and the nearest level follows a model change', async () => {
    const { page, id } = await pageFor(crypto.randomUUID(), { spec: 'opencode/vercel/deepseek/deepseek-v4.1-flash' })
    await openPicker(page)
    await ui(page.locator('.picker-level')).toHaveText(['off', 'low', 'high', 'max'])
    await ui(page.locator('.picker-level.selected')).toHaveText('high')
    await page.keyboard.press('ArrowLeft')
    await ui(page.locator('.picker-level.selected')).toHaveText('low')
    await ui.poll(async () => (await session(id)).state.models?.effort?.current).toBe('low')
    await page.keyboard.press('ArrowRight')
    await ui(page.locator('.picker-level.selected')).toHaveText('high')
    await page.locator('.picker-level').filter({ hasText: /^off$/ }).click()
    await ui(page.locator('.picker-level.selected')).toHaveText('off')
    await ui.poll(async () => (await session(id)).state.models?.effort?.current).toBe('none')
    // GLM has no none: the nearest level is low
    await page.getByRole('option').filter({ hasText: 'GLM 5.4' }).click()
    await ui(page.locator('.picker')).toHaveCount(0)
    await ui.poll(async () => (await session(id)).spec).toBe('opencode/vercel/zai/glm-5.4')
    await ui.poll(async () => (await session(id)).state.models?.effort?.current).toBe('low')
    await openPicker(page)
    await ui(page.locator('.picker-level')).toHaveText(['low', 'high', 'max'])
    await ui(page.locator('.picker-level.selected')).toHaveText('low')
    await page.close()
})

test('a picked thinking level is saved with the chat and restored when it reopens', async () => {
    const { page, id } = await pageFor()
    await say(page, 'remember my effort')
    await ui(page.locator('.surface.active .assistant').last()).toContainText('done: remember my effort')
    await openPicker(page)
    await page.locator('.picker-level').filter({ hasText: /^low$/ }).click()
    await ui.poll(async () => (await app.chats.file(id).json()).effort).toBe('low')
    await page.close()
    await fetch(`${app.server.url}session?${new URLSearchParams({ id, cwd: home })}`, { method: 'DELETE' })
    const reopened = await pageFor(id)
    await ui(reopened.page.locator('.surface.active .assistant').last()).toContainText('done: remember my effort')
    const last = launches.filter(entry => entry.options.cwd === home).at(-1)!
    expect(last.options.config.effort).toBe('low')
    expect(last.effort).toBe('low')
    await openPicker(reopened.page)
    await ui(reopened.page.locator('.picker-level.selected')).toHaveText('low')
    await reopened.page.close()
})

test('another provider on an empty chat restarts this tab on the new spec', async () => {
    const id = crypto.randomUUID(), before = launches.length
    const { page } = await pageFor(id)
    await openPicker(page)
    await ui(page.getByRole('option').filter({ hasText: 'DeepSeek V4.1 Flash' }).locator('.picker-new')).toHaveCount(0)
    await page.getByRole('option').filter({ hasText: 'DeepSeek V4.1 Flash' }).click()
    await ui(page.locator('.picker')).toHaveCount(0)
    await ui.poll(async () => (await session(id)).spec).toBe('opencode/vercel/deepseek/deepseek-v4.1-flash')
    expect(launches.slice(before).map(entry => entry.options.spec)).toEqual(['', 'opencode/vercel/deepseek/deepseek-v4.1-flash'])
    expect(launches.slice(before)[0]!.closed).toBe(true)
    expect(new URL(page.url()).searchParams.get('id')).toBe(id)
    await ui(page.locator('.surface')).toHaveCount(1)
    await ui(page.locator('.surface.active .row')).toHaveCount(0)
    await openPicker(page)
    await ui(page.locator('.picker-level')).toHaveText(['off', 'low', 'high', 'max'])
    await ui(page.locator('.picker-level.selected')).toHaveText('high')
    await ui(page.locator('.picker-model.selected')).toContainText('DeepSeek V4.1 Flash')
    await page.close()
})

test('another provider on a chat with messages opens a new chat in the same folder and leaves the old one alone', async () => {
    const { page, id } = await pageFor()
    await say(page, 'stay here')
    await ui(page.locator('.surface.active .assistant').last()).toContainText('done: stay here')
    const before = launches.length
    await openPicker(page)
    const row = page.getByRole('option').filter({ hasText: 'GLM 5.4' })
    await ui(row.locator('.picker-new')).toHaveText('new chat')
    await ui(row).toHaveAttribute('aria-disabled', 'false')
    await row.click()
    await ui(page.locator('.picker')).toHaveCount(0)
    await ui.poll(async () => new URL(page.url()).searchParams.get('id')).not.toBe(id)
    const nextId = new URL(page.url()).searchParams.get('id')!
    expect(new URL(page.url()).searchParams.get('cwd')).toBe(home)
    await ui.poll(async () => (await session(nextId)).spec).toBe('opencode/vercel/zai/glm-5.4')
    expect(launches.slice(before).map(entry => entry.options.spec)).toEqual(['opencode/vercel/zai/glm-5.4'])
    await ui(page.locator('.surface')).toHaveCount(2)
    await ui(page.locator('.surface.active .row')).toHaveCount(0)
    const old = await session(id)
    expect(old.status).not.toBe('exited')
    expect(old.state.rows.map(entry => entry.text)).toEqual(['stay here', 'done: stay here'])
    await page.close()
})

test('while a reply runs same-provider rows are disabled with the note, and new chat rows still work', async () => {
    const { page, id } = await pageFor()
    await say(page, 'wait')
    await ui.poll(async () => (await session(id)).status).toBe('working')
    await openPicker(page)
    await ui(page.locator('.picker-note')).toHaveText('the model can be changed once this reply finishes')
    await ui(page.getByRole('option').filter({ hasText: 'Opus' })).toHaveAttribute('aria-disabled', 'true')
    await ui(page.getByRole('option').filter({ hasText: 'Sonnet' })).toHaveAttribute('aria-disabled', 'true')
    const row = page.getByRole('option').filter({ hasText: 'GLM 5.4' })
    await ui(row).toHaveAttribute('aria-disabled', 'false')
    await ui(row.locator('.picker-new')).toHaveText('new chat')
    await page.getByRole('option').filter({ hasText: 'Sonnet' }).click({ force: true })
    await ui(page.locator('.picker')).toBeVisible()
    expect((await session(id)).spec).toBe('claude/opus')
    await row.click()
    await ui(page.locator('.picker')).toHaveCount(0)
    await ui.poll(async () => new URL(page.url()).searchParams.get('id')).not.toBe(id)
    const nextId = new URL(page.url()).searchParams.get('id')!
    await ui.poll(async () => (await session(nextId)).spec).toBe('opencode/vercel/zai/glm-5.4')
    expect((await session(id)).status).toBe('working')
    await page.close()
})

test('a saved chat keeps its own model and level when opened with a new chat spec', async () => {
    const id = crypto.randomUUID()
    await mkdir(join(home, '.osm', 'chats'), { recursive: true })
    await writeFile(app.chats.file(id).name!, JSON.stringify({
        id, name: 'saved', title: 'old', cwd: home, session: 'sess-saved', spec: 'claude/sonnet', effort: 'low',
        updated: new Date().toISOString(), rows: [{ kind: 'user', text: 'from before' }],
    }))
    const before = launches.length
    const page = await browser.newPage({ viewport: { width: 900, height: 600 } })
    await page.goto(`${app.server.url}?${new URLSearchParams({ id, cwd: home, spec: 'claude/haiku' })}`)
    await ui(page.locator('.surface.active .user').first()).toHaveText('from before')
    await ui.poll(async () => (await session(id)).spec).toBe('claude/sonnet')
    expect(launches.slice(before).map(entry => entry.options.spec)).toEqual(['claude/sonnet'])
    expect(launches[before]!.options.config.effort).toBe('low')
    await ui.poll(async () => (await session(id)).state.models?.current).toBe('sonnet')
    await openPicker(page)
    await ui(page.locator('.picker-model.selected')).toContainText('Sonnet')
    await ui(page.locator('.picker-level.selected')).toHaveText('low')
    await page.close()
})

test('inside the mac app new chat rows are left out when the chat has messages', async () => {
    const id = crypto.randomUUID(), page = await browser.newPage({ viewport: { width: 900, height: 600 } })
    await page.addInitScript(() => { (window as any).webkit = { messageHandlers: { agent: { postMessage: () => {} } } } })
    const url = `${app.server.url}?${new URLSearchParams({ id, cwd: home, embedded: '1' })}`
    await page.goto(url)
    await page.waitForFunction(() => typeof (window as any).osmActive === 'function')
    await page.evaluate(() => (window as any).osmActive(true))
    await ui(page.locator('.surface.active textarea')).toBeFocused()
    await say(page, 'hello')
    await ui(page.locator('.surface.active .assistant').last()).toContainText('done: hello')
    await openPicker(page)
    await ui(page.locator('.picker-heading')).toHaveText(['claude'])
    await ui(page.getByRole('option')).toHaveText(['Opus✓', 'Sonnet', 'Haiku'])
    await ui(page.locator('.picker-new')).toHaveCount(0)
    await page.keyboard.press('Escape')
    await ui(page.locator('.picker')).toHaveCount(0)
    await page.close()
})

test('under 480px the picker becomes a bottom sheet with 44px rows', async () => {
    // all nine token pass models, so the sheet has to scroll to fit
    const many = new Models({ home, ids: ['deepseek/deepseek-v4.1-flash', 'deepseek/deepseek-v4.1-flash-1017', 'deepseek/deepseek-v4.1-flash-1214',
        'zai/glm-5.3', 'zai/glm-5.3-flash', 'zai/glm-5.4', 'moonshotai/kimi-k3', 'moonshotai/kimi-k3.1-pro', 'amazon/ergo-1.0'],
        env: { AI_GATEWAY_API_KEY: 'test-key' }, fetch: async () => { throw new Error('offline') } })
    const extra = serveAgent({ port: 0, home, launch, models: many, usage: () => usage })
    const page = await browser.newPage({ viewport: { width: 360, height: 800 } })
    try {
        await page.goto(`${extra.server.url}?${new URLSearchParams({ id: crypto.randomUUID(), cwd: home })}`)
        await ui(page.locator('.surface.active textarea')).toBeFocused()
        await openPicker(page)
        const box = (await page.locator('.picker').boundingBox())!
        expect(Math.round(box.x)).toBe(0)
        expect(Math.round(box.width)).toBe(360)
        expect(Math.abs(box.y + box.height - 800)).toBeLessThanOrEqual(1)
        expect(box.height).toBeLessThanOrEqual(800 * 0.85 + 0.5)
        const row = (await page.locator('.picker-model').first().boundingBox())!
        expect(row.height).toBeGreaterThanOrEqual(44)
        // only the model list scrolls; thinking and usage stay visible at the bottom
        const scrolling = await page.locator('.picker').evaluate(el => {
            const list = el.querySelector('.picker-models') as HTMLElement
            return { panel: el.scrollHeight <= el.clientHeight + 1, list: list.scrollHeight > list.clientHeight }
        })
        expect(scrolling).toEqual({ panel: true, list: true })
        const levels = await page.locator('.picker-level').evaluateAll(list => list.map(el => { const r = el.getBoundingClientRect(); return { x: r.x, y: r.y, width: r.width, height: r.height } }))
        expect(levels.every(level => level.y >= 0 && level.y + level.height <= 800)).toBe(true)
        expect(levels.every(level => level.height >= 44)).toBe(true)
        expect(Math.max(...levels.map(level => level.width)) - Math.min(...levels.map(level => level.width))).toBeLessThanOrEqual(1)
        expect(Math.min(...levels.map(level => level.x))).toBeLessThanOrEqual(box.x + 14)
        expect(Math.max(...levels.map(level => level.x + level.width))).toBeGreaterThanOrEqual(box.x + box.width - 14)
        const last = (await page.locator('.picker .usage .usage-row').last().boundingBox())!
        expect(last.y + last.height).toBeLessThanOrEqual(800)
        const padding = await page.locator('.picker').evaluate(el => { const s = getComputedStyle(el); return [parseFloat(s.paddingLeft), parseFloat(s.paddingBottom)] })
        expect(padding[1]).toBeGreaterThanOrEqual(padding[0])
        expect(800 - (last.y + last.height)).toBeGreaterThanOrEqual(padding[0]! - 1)
    } finally {
        await page.close()
        await extra.stop()
    }
})
