import { afterAll, beforeAll, expect, test } from "bun:test"
import { chromium, expect as playwright, type Browser, type Page } from "@playwright/test"
import { mkdirSync, readFileSync, rmSync, writeFileSync } from "node:fs"
import { join } from "node:path"
import { tmpdir } from "node:os"

const serverFile = join(import.meta.dir, "server.ts")
let browser: Browser
beforeAll(async () => { browser = await chromium.launch() }, 60_000)
afterAll(async () => { await browser.close() }, 60_000)

const base = (port: number) => `http://127.0.0.1:${port}`
const sleep = (ms: number) => Bun.sleep(ms)

async function freePort() {
    const probe = Bun.serve({ port: 0, hostname: "127.0.0.1", fetch: () => new Response("") })
    const port = probe.port!
    await probe.stop(true)
    return port
}
// long enough for a busy computer; a check that passes does not wait
const patience = 20_000
const ui = playwright.configure({ timeout: patience })

async function waitFor<T>(check: () => Promise<T | undefined | false> | T | undefined | false, ms = patience): Promise<T | undefined> {
    const end = Date.now() + ms
    while (Date.now() < end) {
        try { const value = await check(); if (value) return value as T } catch {}
        await sleep(25)
    }
    return undefined
}

const newHome = () => {
    const home = join(tmpdir(), `osmium-tabs-${crypto.randomUUID()}`)
    mkdirSync(join(home, ".osm"), { recursive: true })
    writeFileSync(join(home, ".osm", "osm.yaml"), "agent:\n  model: 'invalid/model'\n  loop: 0\nwindow:\n  sidebar:\n    slidedelay: 0.05\n")
    return home
}
const clean = (home: string) => {
    for (let i = 0; i < 20; i++) { try { rmSync(home, { recursive: true, force: true }); return } catch { Bun.sleepSync(50) } }
}
async function startServer(port: number, home: string, env: Record<string, string> = {}) {
    const proc = Bun.spawn([process.execPath, serverFile], {
        env: { ...process.env, OSM_PORT: String(port), USERPROFILE: home, HOME: home, ...env },
        cwd: home, stdin: "ignore", stdout: "ignore", stderr: "ignore",
    })
    const up = await waitFor(async () => (await fetch(`${base(port)}/health`)).status === 200, 25_000)
    if (!up) { proc.kill(); throw new Error("server did not start") }
    return proc
}
// the real shell server uses the bridge fixture for these tests instead of a provider
const fixtureEnv = { OSM_TEST_LAUNCH: join(import.meta.dir, "tabs-fixture.ts") }
// a crash, not a quit: the server gets no chance to tell its pages anything
async function crashServer(proc: ReturnType<typeof Bun.spawn>) {
    if (process.platform === "win32") await Bun.spawn(["taskkill", "/F", "/PID", String(proc.pid)], { stdout: "ignore", stderr: "ignore" }).exited
    else proc.kill("SIGKILL")
    await proc.exited
}
async function stopServer(proc: ReturnType<typeof Bun.spawn>, port: number) {
    if (proc.exitCode === null) await fetch(`${base(port)}/quit`, { method: "POST" }).catch(() => {})
    const done = await Promise.race([proc.exited.then(() => true), sleep(5000).then(() => false)])
    if (!done) { proc.kill(); await proc.exited }
}
const openPage = async (port: number, width = 900, height = 600, prepare?: (page: Page) => Promise<unknown>) => {
    const page = await browser.newPage({ viewport: { width, height } })
    if (prepare) await prepare(page)
    await page.goto(`${base(port)}/`)
    return page
}
const closedPage = async (page: Page, port: number) => {
    await page.close()
    await waitFor(async () => (await fetch(`${base(port)}/windows`).then(r => r.json())) === 0, 3000)
}

type SeedTab = { id: string; type: "term" | "agent"; at: number; parent?: string; label?: string; name?: string }
const writeChat = (home: string, id: string, name: string, title: string, parent?: string) => {
    const dir = join(home, ".osm", "chats")
    mkdirSync(dir, { recursive: true })
    writeFileSync(join(dir, `${id}.json`), JSON.stringify({
        id, name, parent, title, renamed: title, cwd: home, updated: new Date().toISOString(), session: "", spec: "invalid/model", rows: [{ kind: "user", text: "hi" }],
    }))
}
const seedTabs = (home: string, port: number, current: string, tabs: SeedTab[], folded: string[] = []) => {
    writeFileSync(join(home, ".osm", `tabs-${port}.json`), JSON.stringify({
        windows: { seed: { current, folded, saved: Date.now(), tabs: tabs.map(tab => ({ ...tab, path: home })) } },
        places: {},
    }))
}
const writePlaces = (home: string, port: number, places: Record<string, { at: number; parent?: string }>) => {
    const file = join(home, ".osm", `tabs-${port}.json`)
    writeFileSync(file, JSON.stringify({ ...JSON.parse(readFileSync(file, "utf8")), places }))
}
const P = "11111111-1111-4111-8111-111111111111", C = "22222222-2222-4222-8222-222222222222"
const GC = "33333333-3333-4333-8333-333333333333", TERM = "44444444-4444-4444-8444-444444444444"
const seedChain = (home: string) => {
    writeChat(home, P, "luna", "Parent")
    writeChat(home, C, "nova", "Child One", P)
    writeChat(home, GC, "iris", "Grandchild", C)
}
const chainPlaces = { [P]: { at: 200 }, [C]: { at: 300, parent: P }, [GC]: { at: 400, parent: C } }
const chainRows = (list: Row[]) => list.filter(row => [P, C, GC].includes(row.tab ?? ""))
type StoredLayout = { current?: string; folded: string[]; tabs: { id: string; type: string; at: number; parent?: string; label?: string; name?: string; path: string; spec?: string }[]; saved: number }
const windowsOf = (home: string, port: number): Record<string, StoredLayout> => {
    try { return JSON.parse(readFileSync(join(home, ".osm", `tabs-${port}.json`), "utf8")).windows } catch { return {} }
}
const firstWindow = (home: string, port: number) => Object.values(windowsOf(home, port)).sort((a, b) => b.saved - a.saved)[0]
const waitLayout = (home: string, port: number, check: (layout: StoredLayout) => boolean, ms = patience) =>
    waitFor(() => { const layout = firstWindow(home, port); return layout && check(layout) ? layout : undefined }, ms)

const agentCall = (port: number, body: object) => fetch(`${base(port)}/agents`, { method: "POST", headers: { "content-type": "application/json" }, body: JSON.stringify(body) }).then(r => r.json()) as Promise<any>
const agentsText = (port: number) => agentCall(port, { action: "list" }).then(body => JSON.stringify(body))
const agentStatus = (text: string, name: string) => (JSON.parse(text).agents as { name: string; status: string }[]).find(agent => agent.name === name)?.status
const firstAgentName = async (port: number) => waitFor(async () => {
    const agents = (await agentCall(port, { action: "list" })).agents as { name: string; status: string }[]
    return agents.find(agent => ["idle", "working", "exited"].includes(agent.status))?.name
})

type Row = { label: string; kind: string; tab?: string; margin: string; expanded: string | null; fold: string | null; foldText: string }
const rows = (page: Page): Promise<Row[]> => page.locator("aside .list > .row").evaluateAll(list => list.map(el => {
    const row = el as HTMLElement
    const label = [...el.querySelectorAll(":scope > span")].find(span => !span.classList.contains("fold"))?.textContent ?? ""
    const fold = el.querySelector(":scope > .fold") as HTMLElement | null
    return { label, kind: row.className, tab: row.dataset.tab, margin: row.style.marginLeft, expanded: row.getAttribute("aria-expanded"), fold: fold?.getAttribute("aria-expanded") ?? null, foldText: fold?.textContent ?? "" }
}))
const tabRows = async (page: Page) => (await rows(page)).filter(row => row.tab)
const withSidebar = async <T>(page: Page, run: () => Promise<T>): Promise<T> => {
    await page.keyboard.down("Alt")
    await ui(page.locator("aside")).toHaveClass(/visible/)
    try { return await run() } finally { await page.keyboard.up("Alt") }
}
const pickRow = async (page: Page, id: string) => {
    await page.keyboard.down("Alt")
    await page.locator(`aside .list > .row[data-tab="${id}"]`).click()
    await page.keyboard.up("Alt")
}
const clickFold = async (page: Page, id: string) => {
    await page.keyboard.down("Alt")
    await page.locator(`aside .list > .row[data-tab="${id}"] .fold`).click()
    await page.keyboard.up("Alt")
}
const newTab = async (page: Page, kind: "terminal" | "agent") => {
    await page.keyboard.press("Alt+KeyT")
    await page.locator("dialog button").filter({ hasText: kind }).click()
}
const iframeIds = (page: Page) => page.locator(".view iframe").evaluateAll(list => list.map(frame => new URL((frame as HTMLIFrameElement).src).searchParams.get("id")))
const activeId = (page: Page) => page.locator(".view.active iframe").evaluateAll(list => list.length ? new URL((list[0] as HTMLIFrameElement).src).searchParams.get("id") : null)
const isTermActive = (page: Page) => page.locator(".view.active .term").count()

test("closing the page and opening a new one keeps tabs, order, names, nesting, folds and current", async () => {
    const port = await freePort(), home = newHome()
    let proc: ReturnType<typeof Bun.spawn> | undefined, page: Page | undefined
    try {
        proc = await startServer(port, home)
        page = await openPage(port)
        await ui(page.locator(".term")).toHaveCount(1)
        const termLayout = await waitLayout(home, port, layout => layout.tabs.length === 1)
        const termId = termLayout!.tabs[0]!.id

        await newTab(page, "agent")
        await ui(page.locator(".view.active iframe")).toHaveCount(1)
        const parentId = (await activeId(page))!
        const parentName = (await firstAgentName(port))!
        await agentCall(port, { action: "rename", name: parentName, text: "Parent" })
        const tabByName = (name: string) => waitLayout(home, port, layout => layout.tabs.some(tab => tab.name === name))
            .then(layout => layout!.tabs.find(tab => tab.name === name)!.id)
        const spawn = async (from: string) => {
            const name = (await agentCall(port, { action: "start", from, model: "invalid/model", text: "hi" })).name as string
            return { name, id: await tabByName(name) }
        }
        const c1 = await spawn(parentName), gc = await spawn(c1.name), c2 = await spawn(parentName)
        for (const [name, title] of [[c1.name, "Child One"], [gc.name, "Grandchild"], [c2.name, "Child Two"]] as const)
            await agentCall(port, { action: "rename", name, text: title })

        await clickFold(page, parentId)
        await pickRow(page, termId)
        await ui.poll(() => isTermActive(page!)).toBe(1)
        await withSidebar(page, async () => {
            await ui(page!.locator("aside .list > .row.heading").filter({ hasText: "files" })).toBeVisible()
            await page!.locator("aside .list > .row.heading").filter({ hasText: "files" }).click()
        })
        const before = await waitLayout(home, port, layout =>
            layout.current === termId && layout.folded.includes(parentId) && layout.folded.includes("files") && layout.tabs.length === 5)
        expect(before!.tabs.map(tab => tab.id)).toEqual([termId, parentId, c1.id, gc.id, c2.id])

        await closedPage(page, port)
        page = await openPage(port)
        await ui(page.locator(".view")).toHaveCount(5)
        await ui.poll(() => isTermActive(page!)).toBe(1)

        await withSidebar(page, async () => {
            await ui(page!.locator("aside .list > .row.heading").filter({ hasText: "files" })).toBeVisible()
            const list = await rows(page!)
            const headings = list.filter(row => row.kind.includes("heading"))
            expect(headings.find(row => row.label === "files")!.expanded).toBe("false")
            expect(headings.find(row => row.label === "agents")!.expanded).toBe("true")
            const parent = list.find(row => row.tab === parentId)!
            expect(parent).toMatchObject({ label: "Parent", margin: "0px", fold: "false" })
            expect(parent.foldText).toContain("3")
            expect(list.some(row => [c1.id, gc.id, c2.id].includes(row.tab ?? ""))).toBe(false)
            await page!.locator(`aside .list > .row[data-tab="${parentId}"] .fold`).click()
            const open = await tabRows(page!)
            expect(open.map(row => row.tab)).toEqual([termId, parentId, c1.id, gc.id, c2.id])
            expect(open.find(row => row.tab === parentId)).toMatchObject({ label: "Parent", margin: "0px", fold: "true" })
            expect(open.find(row => row.tab === c1.id)).toMatchObject({ label: "Child One", margin: "16px" })
            expect(open.find(row => row.tab === gc.id)).toMatchObject({ label: "Grandchild", margin: "32px" })
            expect(open.find(row => row.tab === c2.id)).toMatchObject({ label: "Child Two", margin: "16px" })
        })
        expect(await isTermActive(page)).toBe(1)
    } finally {
        if (page) await page.close().catch(() => {})
        if (proc) await stopServer(proc, port)
        clean(home)
    }
}, 90_000)

test("the same tabs come back after the server process stops and starts", async () => {
    const port = await freePort(), home = newHome()
    const p = "11111111-1111-4111-8111-111111111111", c1 = "22222222-2222-4222-8222-222222222222"
    const gc = "33333333-3333-4333-8333-333333333333", c2 = "44444444-4444-4444-8444-444444444444"
    const term = "55555555-5555-4555-8555-555555555555"
    for (const [id, name, title, parent] of [[p, "luna", "Parent", undefined], [c1, "nova", "Child One", p], [gc, "iris", "Grandchild", c1], [c2, "milo", "Child Two", p]] as const)
        writeChat(home, id, name, title, parent)
    const tabs: SeedTab[] = [
        { id: term, type: "term", at: 100 },
        { id: p, type: "agent", at: 200, label: "Parent", name: "luna" },
        { id: c1, type: "agent", at: 300, label: "Child One", name: "nova", parent: p },
        { id: gc, type: "agent", at: 400, label: "Grandchild", name: "iris", parent: c1 },
        { id: c2, type: "agent", at: 500, label: "Child Two", name: "milo", parent: p },
    ]
    const expected = [term, p, c1, gc, c2]
    const checkRestored = async (page: Page) => {
        await ui(page.locator(".view")).toHaveCount(5)
        await ui.poll(() => activeId(page!)).toBe(p)
        await sleep(300)
        expect(await iframeIds(page)).toEqual([p])   // only the current agent loaded its frame
        const list = await tabRows(page)
        expect(list.map(row => row.tab)).toEqual(expected)
        expect(list.find(row => row.tab === p)).toMatchObject({ label: "Parent", margin: "0px" })
        expect(list.find(row => row.tab === c1)).toMatchObject({ label: "Child One", margin: "16px" })
        expect(list.find(row => row.tab === gc)).toMatchObject({ label: "Grandchild", margin: "32px" })
        expect(list.find(row => row.tab === c2)).toMatchObject({ label: "Child Two", margin: "16px" })
        const text = await agentsText(port)
        expect(agentStatus(text, "nova")).toBe("stopped")
        expect(agentStatus(text, "iris")).toBe("stopped")
        expect(agentStatus(text, "milo")).toBe("stopped")
        expect(agentStatus(text, "luna")).not.toBe("stopped")
    }
    let proc: ReturnType<typeof Bun.spawn> | undefined, page: Page | undefined
    try {
        seedTabs(home, port, p, tabs)
        proc = await startServer(port, home)
        page = await openPage(port)
        await checkRestored(page)

        await pickRow(page, c1)
        await ui.poll(() => activeId(page!)).toBe(c1)
        await ui.poll(async () => agentStatus(await agentsText(port), "nova")).not.toBe("stopped")
        await pickRow(page, p)
        await ui.poll(() => activeId(page!)).toBe(p)
        await waitLayout(home, port, layout => layout.current === p)

        await closedPage(page, port)
        page = undefined
        await stopServer(proc, port)
        proc = await startServer(port, home)
        page = await openPage(port)
        await checkRestored(page)
    } finally {
        if (page) await page.close().catch(() => {})
        if (proc) await stopServer(proc, port)
        clean(home)
    }
}, 90_000)

test("a tab the user closed stays closed", async () => {
    const port = await freePort(), home = newHome()
    const p = "11111111-1111-4111-8111-111111111111", c1 = "22222222-2222-4222-8222-222222222222"
    const c2 = "33333333-3333-4333-8333-333333333333", term = "44444444-4444-4444-8444-444444444444"
    writeChat(home, p, "luna", "Parent")
    writeChat(home, c1, "nova", "Child One", p)
    writeChat(home, c2, "milo", "Child Two", p)
    const tabs: SeedTab[] = [
        { id: term, type: "term", at: 100 },
        { id: p, type: "agent", at: 200, label: "Parent", name: "luna" },
        { id: c1, type: "agent", at: 300, label: "Child One", name: "nova", parent: p },
        { id: c2, type: "agent", at: 400, label: "Child Two", name: "milo", parent: p },
    ]
    let proc: ReturnType<typeof Bun.spawn> | undefined, page: Page | undefined
    try {
        seedTabs(home, port, p, tabs)
        proc = await startServer(port, home)
        // the first frame is slow, so restoring and pressing shortcuts happens before it loads
        page = await openPage(port, 900, 600, page => page.route("**/agent?*", async route => { await sleep(400); await route.continue() }))
        await ui(page.locator(".view")).toHaveCount(4)
        await pickRow(page, c1)
        await ui.poll(() => activeId(page!)).toBe(c1)
        await page.keyboard.press("Alt+KeyW")
        await ui(page.locator(".view")).toHaveCount(3)
        const after = await waitLayout(home, port, layout => !layout.tabs.some(tab => tab.id === c1))
        expect(after!.tabs.map(tab => tab.id)).toEqual([term, p, c2])
        expect(after!.current).toBe(p)   // the closed subagent's parent
        await ui.poll(async () => (await tabRows(page!)).map(row => row.tab)).toEqual([term, p, c2])
        await ui.poll(() => activeId(page!)).toBe(p)

        await closedPage(page, port)
        page = await openPage(port)
        await ui(page.locator(".view")).toHaveCount(3)
        await ui.poll(() => activeId(page!)).toBe(p)
        const list = await tabRows(page)
        expect(list.map(row => row.tab)).toEqual([term, p, c2])
        expect(list.find(row => row.tab === p)).toMatchObject({ label: "Parent", foldText: "" })
        expect(list.find(row => row.tab === c2)).toMatchObject({ label: "Child Two", margin: "16px" })
        expect(list.some(row => row.tab === c1)).toBe(false)
    } finally {
        if (page) await page.close().catch(() => {})
        if (proc) await stopServer(proc, port)
        clean(home)
    }
}, 90_000)

test("a reload keeps the tabs, and two open pages keep separate tabs", async () => {
    const port = await freePort(), home = newHome()
    const p = "11111111-1111-4111-8111-111111111111", c1 = "22222222-2222-4222-8222-222222222222"
    const term = "33333333-3333-4333-8333-333333333333"
    writeChat(home, p, "luna", "Parent")
    writeChat(home, c1, "nova", "Child One", p)
    const tabs: SeedTab[] = [
        { id: term, type: "term", at: 100 },
        { id: p, type: "agent", at: 200, label: "Parent", name: "luna" },
        { id: c1, type: "agent", at: 300, label: "Child One", name: "nova", parent: p },
    ]
    let proc: ReturnType<typeof Bun.spawn> | undefined, first: Page | undefined, second: Page | undefined
    try {
        seedTabs(home, port, c1, tabs)
        proc = await startServer(port, home)
        first = await openPage(port)
        await ui(first.locator(".view")).toHaveCount(3)
        await ui.poll(() => activeId(first!)).toBe(c1)

        await first.reload()
        await ui.poll(() => first!.locator(".view").count()).toBe(3)
        await ui.poll(() => activeId(first!)).toBe(c1)
        expect(await first.locator(".view").count()).toBe(3)

        await pickRow(first, term)
        await ui.poll(() => isTermActive(first!)).toBe(1)
        await clickFold(first, p)
        await waitLayout(home, port, layout => layout.current === term && layout.folded.includes(p))
        await first.reload()
        await ui.poll(() => isTermActive(first!)).toBe(1)
        await ui.poll(() => first!.locator(".view").count()).toBe(3)
        await withSidebar(first, async () => {
            const list = await rows(first!)
            expect(list.find(row => row.tab === p)!.fold).toBe("false")
            expect(list.some(row => row.tab === c1)).toBe(false)
            expect(list.find(row => row.kind.includes("selected"))?.tab).toBe(term)
            await first!.locator(`aside .list > .row[data-tab="${p}"] .fold`).click()
            expect((await tabRows(first!)).map(row => row.tab)).toEqual([term, p, c1])
        })

        second = await openPage(port)
        await ui(second.locator(".term")).toHaveCount(1)
        await ui(second.locator(".view")).toHaveCount(1)
        expect(await tabRows(second)).toHaveLength(1)
        await newTab(second, "terminal")
        await ui(second.locator(".view")).toHaveCount(2)
        await waitLayout(home, port, layout => layout.tabs.length === 2 && layout.tabs.every(tab => tab.type === "term"))
        expect(await tabRows(second)).toHaveLength(2)

        // the first page's tabs were not touched by the second page's save
        expect((await tabRows(first)).filter(row => row.tab === p)).toHaveLength(1)
        await first.reload()
        await ui.poll(() => first!.locator(".view").count()).toBe(3)
        await ui.poll(() => isTermActive(first!)).toBe(1)
        await second.reload()
        await ui.poll(() => second!.locator(".view").count()).toBe(2)
        expect((await tabRows(first)).some(row => row.tab === p)).toBe(true)
        expect((await tabRows(second)).every(row => row.label === "~" || row.label.length > 0)).toBe(true)
        expect(await tabRows(second)).toHaveLength(2)
        const saved = Object.values(windowsOf(home, port))
        expect(saved.map(layout => layout.tabs.length).sort()).toEqual([2, 3])
    } finally {
        if (second) await second.close().catch(() => {})
        if (first) await first.close().catch(() => {})
        if (proc) await stopServer(proc, port)
        clean(home)
    }
}, 90_000)

test("opening an agent from past chats brings back the agents that were open under it", async () => {
    const port = await freePort(), home = newHome()
    const p = "11111111-1111-4111-8111-111111111111", c1 = "22222222-2222-4222-8222-222222222222"
    const gc = "33333333-3333-4333-8333-333333333333", c2 = "44444444-4444-4444-8444-444444444444"
    writeChat(home, p, "luna", "Parent")
    writeChat(home, c1, "nova", "Child One", p)
    writeChat(home, gc, "iris", "Grandchild", c1)
    writeChat(home, c2, "milo", "Child Two", p)
    const tabs: SeedTab[] = [
        { id: p, type: "agent", at: 200, label: "Parent", name: "luna" },
        { id: c1, type: "agent", at: 300, label: "Child One", name: "nova", parent: p },
        { id: gc, type: "agent", at: 400, label: "Grandchild", name: "iris", parent: c1 },
        { id: c2, type: "agent", at: 500, label: "Child Two", name: "milo", parent: p },
    ]
    let proc: ReturnType<typeof Bun.spawn> | undefined, first: Page | undefined, second: Page | undefined
    try {
        seedTabs(home, port, p, tabs)
        proc = await startServer(port, home)
        first = await openPage(port)
        await ui(first.locator(".view")).toHaveCount(4)
        await waitLayout(home, port, layout => layout.tabs.length === 4 && layout.current === p)

        second = await openPage(port)
        await ui(second.locator(".term")).toHaveCount(1)
        await closedPage(first, port)
        first = undefined

        await newTab(second, "agent")
        await ui(second.locator(".view.active iframe")).toHaveCount(1)
        await ui.poll(() => second!.locator(".view").count()).toBe(2)

        await second.keyboard.down("Alt")
        await ui(second.locator("aside .list > .row.heading").filter({ hasText: "past chats" })).toBeVisible()
        await second.locator("aside .list > .row").filter({ hasText: "Parent" }).first().click()
        await ui.poll(() => second!.locator(".view").count()).toBe(6)
        await ui.poll(async () => {
            const list = await tabRows(second!)
            return [p, c1, gc, c2].every(id => list.some(row => row.tab === id))
        }).toBe(true)
        const list = await tabRows(second)
        const ours = list.filter(row => [p, c1, gc, c2].includes(row.tab!))
        expect(ours.map(row => row.tab)).toEqual([p, c1, gc, c2])
        expect(ours.find(row => row.tab === p)).toMatchObject({ label: "Parent", margin: "0px" })
        expect(ours.find(row => row.tab === c1)).toMatchObject({ margin: "16px" })
        expect(ours.find(row => row.tab === gc)).toMatchObject({ margin: "32px" })
        expect(ours.find(row => row.tab === c2)).toMatchObject({ margin: "16px" })
        await second.keyboard.up("Alt")
        expect(await activeId(second)).toBe(p)
        expect(await tabRows(second)).toContainEqual(expect.objectContaining({ tab: p }))
    } finally {
        if (first) await first.close().catch(() => {})
        if (second) await second.close().catch(() => {})
        if (proc) await stopServer(proc, port)
        clean(home)
    }
}, 90_000)

test("a background message keeps the current tab, and a closed agent returns in its old place under its parent", async () => {
    const port = await freePort(), home = newHome()
    const p = "11111111-1111-4111-8111-111111111111", c1 = "22222222-2222-4222-8222-222222222222"
    const c2 = "33333333-3333-4333-8333-333333333333", term = "44444444-4444-4444-8444-444444444444"
    writeChat(home, p, "luna", "Parent")
    writeChat(home, c1, "nova", "Child One", p)
    writeChat(home, c2, "milo", "Child Two", p)
    const tabs: SeedTab[] = [
        { id: term, type: "term", at: 100 },
        { id: p, type: "agent", at: 200, label: "Parent", name: "luna" },
        { id: c1, type: "agent", at: 300, label: "Child One", name: "nova", parent: p },
        { id: c2, type: "agent", at: 400, label: "Child Two", name: "milo", parent: p },
    ]
    let proc: ReturnType<typeof Bun.spawn> | undefined, page: Page | undefined
    try {
        seedTabs(home, port, term, tabs)
        proc = await startServer(port, home)
        page = await openPage(port)
        await ui(page.locator(".view")).toHaveCount(4)
        await ui.poll(() => isTermActive(page!)).toBe(1)
        await waitFor(async () => agentStatus(await agentsText(port), "nova") === "stopped")

        const reply = async (name: string) => {
            const body = await agentCall(port, { action: "message", name, text: "wake", from: "nova" })
            expect(body.status).toBe("reopened")
            return JSON.stringify(body)
        }

        // its tab is there, stopped and lazy: the message loads it without switching tabs
        expect(await reply("nova")).toContain("reopened")
        await ui.poll(async () => (await iframeIds(page!)).includes(c1)).toBe(true)
        await ui.poll(async () => agentStatus(await agentsText(port), "nova")).not.toBe("stopped")
        expect(await isTermActive(page)).toBe(1)
        expect(await activeId(page)).toBeNull()
        expect(await page.locator(".view").count()).toBe(4)

        // close that tab, message it again once stopped: it comes back at its old depth and order
        await pickRow(page, c1)
        await ui.poll(() => activeId(page!)).toBe(c1)
        await page.keyboard.press("Alt+KeyW")
        await ui(page.locator(".view")).toHaveCount(3)
        await ui.poll(async () => agentStatus(await agentsText(port), "nova")).toBe("stopped")
        await pickRow(page, term)
        await ui.poll(() => isTermActive(page!)).toBe(1)
        expect(await reply("nova")).toContain("reopened")
        await ui.poll(() => page!.locator(".view").count()).toBe(4)
        await ui.poll(async () => (await tabRows(page!)).some(row => row.tab === c1)).toBe(true)
        await ui.poll(async () => (await iframeIds(page!)).includes(c1)).toBe(true)
        expect(await isTermActive(page)).toBe(1)
        const list = await tabRows(page)
        expect(list.map(row => row.tab)).toEqual([term, p, c1, c2])
        expect(list.find(row => row.tab === p)).toMatchObject({ margin: "0px" })
        expect(list.find(row => row.tab === c1)).toMatchObject({ margin: "16px" })
        expect(list.find(row => row.tab === c2)).toMatchObject({ margin: "16px" })
        const layout = await waitLayout(home, port, layout => layout.tabs.length === 4 && layout.tabs.some(tab => tab.id === c1 && tab.parent === p))
        expect(layout!.tabs.map(tab => tab.id)).toEqual([term, p, c1, c2])
        expect(layout!.current).toBe(term)
    } finally {
        if (page) await page.close().catch(() => {})
        if (proc) await stopServer(proc, port)
        clean(home)
    }
}, 90_000)

test("when the server goes away and comes back the page reconnects, tabs stay and the terminal starts a new shell", async () => {
    const port = await freePort(), home = newHome()
    const p = "11111111-1111-4111-8111-111111111111", term = "22222222-2222-4222-8222-222222222222"
    writeChat(home, p, "luna", "Parent")
    const tabs: SeedTab[] = [
        { id: term, type: "term", at: 100 },
        { id: p, type: "agent", at: 200, label: "Parent", name: "luna" },
    ]
    let proc: ReturnType<typeof Bun.spawn> | undefined, page: Page | undefined
    try {
        seedTabs(home, port, term, tabs)
        proc = await startServer(port, home)
        const events: string[] = []
        page = await openPage(port, 900, 600, p => {
            p.on("websocket", socket => { if (socket.url().includes("/events")) events.push(socket.url()) })
            return Promise.resolve()
        })
        await ui(page.locator(".view")).toHaveCount(2)
        await ui.poll(async () => (await page!.locator(".view.active .term").innerText()).includes("PS "), { timeout: 30_000 })
        expect(await tabRows(page)).toHaveLength(2)

        // a crash, not a quit: the page hears nothing and keeps trying
        await crashServer(proc)
        proc = undefined
        await ui.poll(async () => (await page!.locator(".view.active .term").innerText()).includes("terminal disconnected"))
        // while the server is gone the same page keeps its page value on every try
        await sleep(1500)
        const same = events.map(url => new URL(url).searchParams)
        expect(same.length).toBeGreaterThan(1)
        expect(new Set(same.map(params => params.get("page"))).size).toBe(1)
        expect(same.every(params => params.get("kind") === "desk")).toBe(true)

        proc = await startServer(port, home)
        await ui.poll(async () => {
            const text = await page!.locator(".view.active .term").innerText()
            return text.includes("PS ") && !text.includes("terminal disconnected")
        })
        expect(await page.locator(".view").count()).toBe(2)
        expect(await isTermActive(page)).toBe(1)
        const list = await tabRows(page)
        expect(list.map(row => row.tab)).toEqual([term, p])
        expect(list.find(row => row.tab === p)).toMatchObject({ label: "Parent" })

        await page.locator(".view.active .term").click()
        await page.keyboard.type("echo AFTERREVIVE")
        await page.keyboard.press("Enter")
        await ui.poll(async () => (await page!.locator(".view.active .term").innerText()).includes("AFTERREVIVE"), { timeout: 30_000 })
        const layout = await waitLayout(home, port, layout => layout.current === term && layout.tabs.length === 2)
        expect(layout!.tabs.map(tab => tab.id)).toEqual([term, p])
    } finally {
        if (page) await page.close().catch(() => {})
        if (proc) await stopServer(proc, port)
        clean(home)
    }
}, 90_000)

test("picking a grandchild from past chats brings both closed parents lazy and unfolded, and survives a reload", async () => {
    const port = await freePort(), home = newHome()
    let proc: ReturnType<typeof Bun.spawn> | undefined, page: Page | undefined
    try {
        seedChain(home)
        seedTabs(home, port, TERM, [{ id: TERM, type: "term", at: 100 }])
        writePlaces(home, port, chainPlaces)
        proc = await startServer(port, home)
        page = await openPage(port)
        await ui(page.locator(".term")).toHaveCount(1)
        await newTab(page, "agent")
        await ui(page.locator(".view.active iframe")).toHaveCount(1)
        await ui.poll(() => page!.locator(".view").count()).toBe(2)

        await page.keyboard.down("Alt")
        await ui(page.locator("aside .list > .row.heading").filter({ hasText: "past chats" })).toBeVisible()
        await ui.poll(async () => (await rows(page!)).some(row => !row.tab && row.label.includes("Grandchild"))).toBe(true)
        await page.locator("aside .list > .row").filter({ hasText: "Grandchild" }).first().click()
        await page.keyboard.up("Alt")
        await ui.poll(() => page!.locator(".view").count()).toBe(5)
        await ui.poll(() => activeId(page!)).toBe(GC)
        await ui.poll(async () => chainRows(await tabRows(page!)).length).toBe(3)
        await ui.poll(async () => chainRows(await tabRows(page!)).find(row => row.tab === GC)?.label).toBe("Grandchild")

        const ours = chainRows(await tabRows(page))
        expect(ours.map(row => row.tab)).toEqual([P, C, GC])
        expect(ours.find(row => row.tab === P)).toMatchObject({ label: "Parent", margin: "0px", fold: "true" })
        expect(ours.find(row => row.tab === C)).toMatchObject({ label: "Child One", margin: "16px", fold: "true" })
        expect(ours.find(row => row.tab === GC)).toMatchObject({ label: "Grandchild", margin: "32px" })
        expect(await tabRows(page)).toContainEqual(expect.objectContaining({ tab: GC, kind: expect.stringContaining("selected") }))
        await sleep(300)
        const frames = await iframeIds(page)
        expect(frames).toContain(GC)
        expect(frames).not.toContain(P)
        expect(frames).not.toContain(C)
        const status = await agentsText(port)
        expect(agentStatus(status, "luna")).toBe("stopped")
        expect(agentStatus(status, "nova")).toBe("stopped")
        await waitLayout(home, port, layout => layout.current === GC && layout.tabs.find(tab => tab.id === GC)?.label === "Grandchild"
            && layout.tabs.find(tab => tab.id === C)?.parent === P && layout.tabs.find(tab => tab.id === GC)?.parent === C)

        await page.reload()
        await ui(page.locator(".view")).toHaveCount(5)
        await ui.poll(() => activeId(page!)).toBe(GC)
        await ui.poll(async () => chainRows(await tabRows(page!)).length).toBe(3)
        await ui.poll(async () => chainRows(await tabRows(page!)).map(row => row.label)).toEqual(["Parent", "Child One", "Grandchild"])
        const back = chainRows(await tabRows(page))
        expect(back.map(row => row.tab)).toEqual([P, C, GC])
        expect(back.find(row => row.tab === P)).toMatchObject({ label: "Parent", margin: "0px", fold: "true" })
        expect(back.find(row => row.tab === C)).toMatchObject({ label: "Child One", margin: "16px", fold: "true" })
        expect(back.find(row => row.tab === GC)).toMatchObject({ label: "Grandchild", margin: "32px" })
        await sleep(300)
        expect((await iframeIds(page)).filter(id => id === P || id === C)).toEqual([])
        const restored = await agentsText(port)
        expect(agentStatus(restored, "luna")).toBe("stopped")
        expect(agentStatus(restored, "nova")).toBe("stopped")

        await pickRow(page, P)
        await ui.poll(() => activeId(page!)).toBe(P)
        await ui.poll(async () => agentStatus(await agentsText(port), "luna")).not.toBe("stopped")
    } finally {
        if (page) await page.close().catch(() => {})
        if (proc) await stopServer(proc, port)
        clean(home)
    }
}, 90_000)

test("a grandchild woken in the background brings its closed parents without taking the user's tab", async () => {
    const port = await freePort(), home = newHome()
    let proc: ReturnType<typeof Bun.spawn> | undefined, page: Page | undefined
    try {
        seedChain(home)
        seedTabs(home, port, TERM, [{ id: TERM, type: "term", at: 100 }])
        writePlaces(home, port, chainPlaces)
        proc = await startServer(port, home)
        page = await openPage(port)
        await ui(page.locator(".term")).toHaveCount(1)
        await sleep(300)

        expect(await agentCall(port, { action: "message", name: "iris", text: "wake", from: "arlo" })).toEqual({ name: "iris", status: "reopened" })
        await ui.poll(() => page!.locator(".view").count()).toBe(4)
        await ui.poll(async () => chainRows(await tabRows(page!)).length).toBe(3)
        expect(await isTermActive(page)).toBe(1)
        expect(await activeId(page)).toBeNull()
        expect(await iframeIds(page)).toContain(GC)

        const list = await tabRows(page)
        expect(list.map(row => row.tab)).toEqual([TERM, P, C, GC])
        const ours = chainRows(list)
        expect(ours.find(row => row.tab === P)).toMatchObject({ label: "Parent", margin: "0px" })
        expect(ours.find(row => row.tab === C)).toMatchObject({ label: "Child One", margin: "16px" })
        expect(ours.find(row => row.tab === GC)).toMatchObject({ margin: "32px" })
        await sleep(300)
        expect((await iframeIds(page)).filter(id => id === P || id === C)).toEqual([])
        const status = await agentsText(port)
        expect(agentStatus(status, "luna")).toBe("stopped")
        expect(agentStatus(status, "nova")).toBe("stopped")
        await waitLayout(home, port, layout => layout.current === TERM && layout.tabs.length === 4
            && layout.tabs.find(tab => tab.id === C)?.parent === P && layout.tabs.find(tab => tab.id === GC)?.parent === C)

        await page.reload()
        await ui(page.locator(".view")).toHaveCount(4)
        await ui.poll(async () => chainRows(await tabRows(page!)).length).toBe(3)
        expect(await isTermActive(page)).toBe(1)
        expect(await activeId(page)).toBeNull()
        const back = await tabRows(page)
        expect(back.map(row => row.tab)).toEqual([TERM, P, C, GC])
        expect(chainRows(back).find(row => row.tab === P)).toMatchObject({ label: "Parent", margin: "0px" })
        expect(chainRows(back).find(row => row.tab === C)).toMatchObject({ label: "Child One", margin: "16px" })
        expect(chainRows(back).find(row => row.tab === GC)).toMatchObject({ margin: "32px" })
        await sleep(300)
        expect((await iframeIds(page)).filter(id => id === P || id === C)).toEqual([])
        const restored = await agentsText(port)
        expect(agentStatus(restored, "luna")).toBe("stopped")
        expect(agentStatus(restored, "nova")).toBe("stopped")
    } finally {
        if (page) await page.close().catch(() => {})
        if (proc) await stopServer(proc, port)
        clean(home)
    }
}, 90_000)

test("a parent open in another window stays there and the subagent shows at the top level here", async () => {
    const port = await freePort(), home = newHome()
    let proc: ReturnType<typeof Bun.spawn> | undefined, first: Page | undefined, second: Page | undefined
    try {
        seedChain(home)
        seedTabs(home, port, C, [{ id: C, type: "agent", at: 300, label: "Child One", name: "nova", parent: P }])
        writePlaces(home, port, chainPlaces)
        proc = await startServer(port, home)
        first = await openPage(port)
        await ui(first.locator(".view")).toHaveCount(1)
        await ui.poll(() => activeId(first!)).toBe(C)
        await waitLayout(home, port, layout => layout.current === C && layout.tabs.length === 1)

        second = await openPage(port)
        await ui(second.locator(".term")).toHaveCount(1)
        await newTab(second, "agent")
        await ui(second.locator(".view.active iframe")).toHaveCount(1)
        await second.keyboard.down("Alt")
        await ui(second.locator("aside .list > .row.heading").filter({ hasText: "past chats" })).toBeVisible()
        await ui.poll(async () => (await rows(second!)).some(row => !row.tab && row.label.includes("Grandchild"))).toBe(true)
        await second.locator("aside .list > .row").filter({ hasText: "Grandchild" }).first().click()
        await second.keyboard.up("Alt")
        await ui.poll(() => second!.locator(".view").count()).toBe(3)
        await ui.poll(async () => (await tabRows(second!)).some(row => row.tab === GC)).toBe(true)
        await ui.poll(async () => (await tabRows(second!)).find(row => row.tab === GC)?.label).toBe("Grandchild")
        const here = await tabRows(second)
        expect(here.map(row => row.tab)).not.toContain(C)
        expect(here.map(row => row.tab)).not.toContain(P)
        expect(here.find(row => row.tab === GC)).toMatchObject({ label: "Grandchild", margin: "0px" })
        expect((await tabRows(first)).map(row => row.tab)).toEqual([C])
        expect(await tabRows(first)).toHaveLength(1)
        await waitLayout(home, port, layout => layout.tabs.some(tab => tab.id === GC && tab.label === "Grandchild"))
        expect(Object.values(windowsOf(home, port)).map(layout => layout.tabs.length).sort()).toEqual([1, 3])

        await second.reload()
        await ui(second.locator(".view")).toHaveCount(3)
        await ui.poll(async () => (await tabRows(second!)).some(row => row.tab === GC)).toBe(true)
        await ui.poll(async () => (await tabRows(second!)).find(row => row.tab === GC)?.label).toBe("Grandchild")
        const back = await tabRows(second)
        expect(back.map(row => row.tab)).not.toContain(C)
        expect(back.map(row => row.tab)).not.toContain(P)
        expect(back.find(row => row.tab === GC)).toMatchObject({ label: "Grandchild", margin: "0px" })
        expect((await tabRows(first)).map(row => row.tab)).toEqual([C])
    } finally {
        if (second) await second.close().catch(() => {})
        if (first) await first.close().catch(() => {})
        if (proc) await stopServer(proc, port)
        clean(home)
    }
}, 90_000)

test("closing the current grandchild makes its open parent current and survives a reload", async () => {
    const port = await freePort(), home = newHome()
    let proc: ReturnType<typeof Bun.spawn> | undefined, page: Page | undefined
    try {
        seedChain(home)
        seedTabs(home, port, GC, [
            { id: TERM, type: "term", at: 100 },
            { id: P, type: "agent", at: 200, label: "Parent", name: "luna" },
            { id: C, type: "agent", at: 300, label: "Child One", name: "nova", parent: P },
            { id: GC, type: "agent", at: 400, label: "Grandchild", name: "iris", parent: C },
        ])
        proc = await startServer(port, home)
        page = await openPage(port)
        await ui(page.locator(".view")).toHaveCount(4)
        await ui.poll(() => activeId(page!)).toBe(GC)
        await sleep(300)
        expect(await iframeIds(page)).toEqual([GC])

        await page.keyboard.press("Alt+KeyW")
        await ui(page.locator(".view")).toHaveCount(3)
        await ui.poll(() => activeId(page!)).toBe(C)
        await ui.poll(async () => (await tabRows(page!)).some(row => row.tab === C && row.kind.includes("selected"))).toBe(true)
        await ui.poll(async () => agentStatus(await agentsText(port), "nova")).not.toBe("stopped")
        expect(agentStatus(await agentsText(port), "luna")).toBe("stopped")
        const list = await tabRows(page)
        expect(list.map(row => row.tab)).toEqual([TERM, P, C])
        expect(list.find(row => row.tab === P)).toMatchObject({ label: "Parent", margin: "0px" })
        expect(list.find(row => row.tab === C)).toMatchObject({ label: "Child One", margin: "16px" })
        const layout = await waitLayout(home, port, layout => layout.current === C && layout.tabs.length === 3)
        expect(layout!.tabs.map(tab => tab.id)).toEqual([TERM, P, C])
        expect(layout!.tabs.find(tab => tab.id === C)?.parent).toBe(P)

        await page.reload()
        await ui(page.locator(".view")).toHaveCount(3)
        await ui.poll(() => activeId(page!)).toBe(C)
        const back = await tabRows(page)
        expect(back.map(row => row.tab)).toEqual([TERM, P, C])
        expect(back.find(row => row.tab === P)).toMatchObject({ label: "Parent", margin: "0px" })
        expect(back.find(row => row.tab === C)).toMatchObject({ label: "Child One", margin: "16px" })
    } finally {
        if (page) await page.close().catch(() => {})
        if (proc) await stopServer(proc, port)
        clean(home)
    }
}, 90_000)

test("closing the current grandchild with its parent closed opens that parent and its own parents", async () => {
    const port = await freePort(), home = newHome()
    let proc: ReturnType<typeof Bun.spawn> | undefined, page: Page | undefined
    try {
        seedChain(home)
        seedTabs(home, port, GC, [
            { id: TERM, type: "term", at: 100 },
            { id: P, type: "agent", at: 200, label: "Parent", name: "luna" },
            { id: GC, type: "agent", at: 400, label: "Grandchild", name: "iris", parent: C },
        ])
        writePlaces(home, port, chainPlaces)
        proc = await startServer(port, home)
        page = await openPage(port)
        await ui(page.locator(".view")).toHaveCount(3)
        await ui.poll(() => activeId(page!)).toBe(GC)
        await sleep(300)
        expect(await iframeIds(page)).toEqual([GC])

        await page.keyboard.press("Alt+KeyW")
        await ui.poll(() => page!.locator(".view").count()).toBe(3)
        await ui.poll(() => activeId(page!)).toBe(C)
        await ui.poll(async () => agentStatus(await agentsText(port), "nova")).not.toBe("stopped")
        await sleep(300)
        const list = await tabRows(page)
        expect(list.map(row => row.tab)).toEqual([TERM, P, C])
        expect(list.find(row => row.tab === P)).toMatchObject({ label: "Parent", margin: "0px" })
        expect(list.find(row => row.tab === C)).toMatchObject({ label: "Child One", margin: "16px" })
        expect(await iframeIds(page)).toContain(C)
        expect(await iframeIds(page)).not.toContain(P)
        expect(agentStatus(await agentsText(port), "luna")).toBe("stopped")
        const layout = await waitLayout(home, port, layout => layout.current === C && layout.tabs.length === 3
            && layout.tabs.some(tab => tab.id === C && tab.parent === P))
        expect(layout!.tabs.map(tab => tab.id)).toEqual([TERM, P, C])

        await page.reload()
        await ui(page.locator(".view")).toHaveCount(3)
        await ui.poll(() => activeId(page!)).toBe(C)
        const back = await tabRows(page)
        expect(back.map(row => row.tab)).toEqual([TERM, P, C])
        expect(back.find(row => row.tab === P)).toMatchObject({ label: "Parent", margin: "0px" })
        expect(back.find(row => row.tab === C)).toMatchObject({ label: "Child One", margin: "16px" })
        expect(agentStatus(await agentsText(port), "luna")).toBe("stopped")
    } finally {
        if (page) await page.close().catch(() => {})
        if (proc) await stopServer(proc, port)
        clean(home)
    }
}, 90_000)

test("a tab that is not current closes without changing the current grandchild", async () => {
    const port = await freePort(), home = newHome()
    let proc: ReturnType<typeof Bun.spawn> | undefined, page: Page | undefined
    try {
        seedChain(home)
        seedTabs(home, port, GC, [
            { id: TERM, type: "term", at: 100 },
            { id: P, type: "agent", at: 200, label: "Parent", name: "luna" },
            { id: C, type: "agent", at: 300, label: "Child One", name: "nova", parent: P },
            { id: GC, type: "agent", at: 400, label: "Grandchild", name: "iris", parent: C },
        ])
        proc = await startServer(port, home)
        page = await openPage(port)
        await ui(page.locator(".view")).toHaveCount(4)
        await ui.poll(() => activeId(page!)).toBe(GC)

        await pickRow(page, TERM)
        await ui.poll(() => isTermActive(page!)).toBe(1)
        await page.locator(".view.active .term").click()
        await ui.poll(async () => (await page!.locator(".view.active .term").innerText()).includes("PS "))
        await page.keyboard.type("Start-Sleep -Milliseconds 2000; exit")
        await page.keyboard.press("Enter")
        await pickRow(page, GC)
        await ui.poll(() => activeId(page!)).toBe(GC)
        await ui.poll(() => page!.locator(".view").count()).toBe(3)
        await ui.poll(() => activeId(page!)).toBe(GC)
        expect(await activeId(page)).toBe(GC)
        const list = await tabRows(page)
        expect(list.map(row => row.tab)).toEqual([P, C, GC])
        expect(list.find(row => row.tab === P)).toMatchObject({ label: "Parent", margin: "0px" })
        expect(list.find(row => row.tab === C)).toMatchObject({ label: "Child One", margin: "16px" })
        expect(list.find(row => row.tab === GC)).toMatchObject({ label: "Grandchild", margin: "32px" })
        const layout = await waitLayout(home, port, layout => layout.current === GC && layout.tabs.length === 3)
        expect(layout!.tabs.map(tab => tab.id)).toEqual([P, C, GC])

        await page.reload()
        await ui(page.locator(".view")).toHaveCount(3)
        await ui.poll(() => activeId(page!)).toBe(GC)
        expect((await tabRows(page)).map(row => row.tab)).toEqual([P, C, GC])
    } finally {
        if (page) await page.close().catch(() => {})
        if (proc) await stopServer(proc, port)
        clean(home)
    }
}, 90_000)

test("a parent closed on purpose stays closed when its open child gets a message", async () => {
    const port = await freePort(), home = newHome()
    let proc: ReturnType<typeof Bun.spawn> | undefined, page: Page | undefined
    try {
        seedChain(home)
        seedTabs(home, port, TERM, [
            { id: TERM, type: "term", at: 100 },
            { id: C, type: "agent", at: 300, label: "Child One", name: "nova", parent: P },
        ])
        writePlaces(home, port, chainPlaces)
        proc = await startServer(port, home)
        page = await openPage(port)
        await ui(page.locator(".term")).toHaveCount(1)
        await ui.poll(async () => (await tabRows(page!)).some(row => row.tab === C)).toBe(true)
        expect(agentStatus(await agentsText(port), "nova")).toBe("stopped")

        expect(await agentCall(port, { action: "message", name: "nova", text: "wake", from: "arlo" })).toEqual({ name: "nova", status: "reopened" })
        await ui.poll(async () => (await iframeIds(page!)).includes(C)).toBe(true)
        await ui.poll(async () => agentStatus(await agentsText(port), "nova")).not.toBe("stopped")
        await sleep(300)
        expect(await page.locator(".view").count()).toBe(2)
        expect(await isTermActive(page)).toBe(1)
        const list = await tabRows(page)
        expect(list.map(row => row.tab)).toEqual([TERM, C])
        expect(list.some(row => row.tab === P)).toBe(false)
        expect(list.find(row => row.tab === C)).toMatchObject({ label: "Child One", margin: "0px" })
        const layout = await waitLayout(home, port, layout => layout.current === TERM && layout.tabs.length === 2)
        expect(layout!.tabs.map(tab => tab.id)).toEqual([TERM, C])
        expect(layout!.tabs.find(tab => tab.id === C)?.parent).toBe(P)

        await page.reload()
        await ui(page.locator(".view")).toHaveCount(2)
        await sleep(300)
        expect((await tabRows(page)).map(row => row.tab)).toEqual([TERM, C])
        expect(agentStatus(await agentsText(port), "luna")).toBe("stopped")
    } finally {
        if (page) await page.close().catch(() => {})
        if (proc) await stopServer(proc, port)
        clean(home)
    }
}, 90_000)

test("closing the current subagent while the server is down falls back to the last tab", async () => {
    const port = await freePort(), home = newHome()
    let proc: ReturnType<typeof Bun.spawn> | undefined, page: Page | undefined
    try {
        seedChain(home)
        seedTabs(home, port, GC, [
            { id: TERM, type: "term", at: 100 },
            { id: GC, type: "agent", at: 400, label: "Grandchild", name: "iris", parent: C },
        ])
        writePlaces(home, port, chainPlaces)
        proc = await startServer(port, home)
        page = await openPage(port)
        await ui(page.locator(".view")).toHaveCount(2)
        await ui.poll(() => activeId(page!)).toBe(GC)
        await ui.poll(async () => (await page!.locator(".view .term").innerText()).includes("PS "))
        await stopServer(proc, port)
        proc = undefined
        await ui.poll(async () => (await page!.locator(".view .term").innerText()).includes("terminal disconnected"))

        await page.keyboard.press("Alt+KeyW")
        await ui(page.locator(".view")).toHaveCount(1)
        await ui.poll(() => isTermActive(page!)).toBe(1)
        expect(await activeId(page)).toBeNull()
    } finally {
        if (page) await page.close().catch(() => {})
        if (proc) await stopServer(proc, port)
        clean(home)
    }
}, 90_000)

test("a failed family lookup still hands a closed subagent over to the last tab", async () => {
    const port = await freePort(), home = newHome()
    let proc: ReturnType<typeof Bun.spawn> | undefined, page: Page | undefined
    try {
        seedChain(home)
        seedTabs(home, port, GC, [
            { id: TERM, type: "term", at: 100 },
            { id: GC, type: "agent", at: 400, label: "Grandchild", name: "iris", parent: C },
        ])
        writePlaces(home, port, chainPlaces)
        writeFileSync(join(home, ".osm", "chats", `${C}.json`), "{ not json")
        proc = await startServer(port, home)
        page = await openPage(port)
        await ui(page.locator(".view")).toHaveCount(2)
        await ui.poll(() => activeId(page!)).toBe(GC)
        await sleep(300)

        await page.keyboard.press("Alt+KeyW")
        await ui(page.locator(".view")).toHaveCount(1)
        await ui.poll(() => isTermActive(page!)).toBe(1)
        expect(await activeId(page)).toBeNull()
    } finally {
        if (page) await page.close().catch(() => {})
        if (proc) await stopServer(proc, port)
        clean(home)
    }
}, 90_000)

test("a missing parent and a circle of parents do not hang or throw", async () => {
    const port = await freePort(), home = newHome()
    const orphan = "55555555-5555-4555-8555-555555555555", a = "66666666-6666-4666-8666-666666666666"
    const b = "77777777-7777-4777-8777-777777777777", self = "88888888-8888-4888-8888-888888888888"
    const errors: string[] = []
    let proc: ReturnType<typeof Bun.spawn> | undefined, page: Page | undefined
    try {
        writeChat(home, orphan, "milo", "Orphan", "gone-forever")
        writeChat(home, a, "otto", "Circle One", b)
        writeChat(home, b, "juno", "Circle Two", a)
        writeChat(home, self, "vera", "Self Parent", self)
        seedTabs(home, port, TERM, [{ id: TERM, type: "term", at: 100 }])
        writePlaces(home, port, {
            [orphan]: { at: 200 }, [a]: { at: 300, parent: b }, [b]: { at: 250, parent: a }, [self]: { at: 400, parent: self },
        })
        proc = await startServer(port, home)
        page = await openPage(port, 900, 600, async page => { page.on("pageerror", error => errors.push(String(error))) })
        await ui(page.locator(".term")).toHaveCount(1)
        await newTab(page, "agent")
        await ui(page.locator(".view.active iframe")).toHaveCount(1)

        await page.keyboard.down("Alt")
        await ui(page.locator("aside .list > .row.heading").filter({ hasText: "past chats" })).toBeVisible()
        await ui.poll(async () => (await rows(page!)).some(row => !row.tab && row.label.includes("Orphan"))).toBe(true)
        await page.locator("aside .list > .row").filter({ hasText: "Orphan" }).first().click()
        await ui.poll(() => page!.locator(".view").count()).toBe(3)
        await ui.poll(async () => (await tabRows(page!)).find(row => row.tab === orphan)?.label).toBe("Orphan")
        expect((await tabRows(page)).find(row => row.tab === orphan)).toMatchObject({ label: "Orphan", margin: "0px" })

        await ui.poll(async () => (await rows(page!)).some(row => !row.tab && row.label.includes("Circle One"))).toBe(true)
        await page.locator("aside .list > .row").filter({ hasText: "Circle One" }).first().click()
        await ui.poll(() => page!.locator(".view").count()).toBe(5)
        await ui.poll(async () => (await tabRows(page!)).find(row => row.tab === a)?.label).toBe("Circle One")
        const circle = await tabRows(page)
        expect(circle.find(row => row.tab === b)).toMatchObject({ label: "Circle Two", margin: "0px" })
        expect(circle.find(row => row.tab === a)).toMatchObject({ label: "Circle One", margin: "16px" })

        await ui.poll(async () => (await rows(page!)).some(row => !row.tab && row.label.includes("Self Parent"))).toBe(true)
        await page.locator("aside .list > .row").filter({ hasText: "Self Parent" }).first().click()
        await ui.poll(() => page!.locator(".view").count()).toBe(6)
        await ui.poll(async () => (await tabRows(page!)).find(row => row.tab === self)?.label).toBe("Self Parent")
        expect((await tabRows(page)).find(row => row.tab === self)).toMatchObject({ label: "Self Parent", margin: "0px" })
        await page.keyboard.up("Alt")
        await waitLayout(home, port, layout => layout.tabs.find(tab => tab.id === orphan)?.label === "Orphan"
            && layout.tabs.find(tab => tab.id === a)?.label === "Circle One"
            && layout.tabs.find(tab => tab.id === b)?.label === "Circle Two"
            && layout.tabs.find(tab => tab.id === self)?.label === "Self Parent")

        await page.reload()
        await ui(page.locator(".view")).toHaveCount(6)
        await ui.poll(async () => (await tabRows(page!)).find(row => row.tab === self)?.label).toBe("Self Parent")
        await ui.poll(async () => (await tabRows(page!)).find(row => row.tab === orphan)?.label).toBe("Orphan")
        await ui.poll(async () => (await tabRows(page!)).find(row => row.tab === a)?.label).toBe("Circle One")
        const back = await tabRows(page)
        expect(back.find(row => row.tab === orphan)).toMatchObject({ label: "Orphan", margin: "0px" })
        expect(back.find(row => row.tab === b)).toMatchObject({ label: "Circle Two", margin: "0px" })
        expect(back.find(row => row.tab === a)).toMatchObject({ label: "Circle One", margin: "16px" })
        expect(back.find(row => row.tab === self)).toMatchObject({ label: "Self Parent", margin: "0px" })
        expect(errors).toEqual([])
    } finally {
        if (page) await page.close().catch(() => {})
        if (proc) await stopServer(proc, port)
        clean(home)
    }
}, 90_000)

test("a terminal keeps running when its window closes or reloads, and its screen is replayed when it comes back", async () => {
    const port = await freePort(), home = newHome()
    let proc: ReturnType<typeof Bun.spawn> | undefined, page: Page | undefined
    const health = () => fetch(`${base(port)}/health`).then(r => ({ terminals: Number(r.headers.get("x-osmium-terminals")) || 0 }))
    try {
        proc = await startServer(port, home)
        page = await openPage(port)
        await ui(page.locator(".term")).toHaveCount(1)
        const term = page.locator(".view.active .term")
        await ui.poll(async () => (await term.innerText()).includes("PS "))
        await term.click()
        await page.keyboard.type("echo MARKER-ONE")
        await page.keyboard.press("Enter")
        await ui.poll(async () => (await term.innerText()).includes("MARKER-ONE"))
        const first = await waitLayout(home, port, layout => layout.tabs.length === 1)
        const id = first!.tabs[0]!.id

        // the window closes: the shell is still there
        await closedPage(page, port)
        page = undefined
        await sleep(300)
        expect((await health()).terminals).toBe(1)
        expect((await fetch(`${base(port)}/health`)).status).toBe(200)

        // the next window attaches to the same shell, with its screen replayed
        page = await openPage(port)
        await ui(page.locator(".view")).toHaveCount(1)
        await ui.poll(async () => {
            const text = await page!.locator(".view.active .term").innerText()
            return text.includes("MARKER-ONE") && !text.includes("terminal disconnected")
        })
        expect((await health()).terminals).toBe(1)
        expect(await tabRows(page)).toHaveLength(1)

        // reloading the page does the same
        await page.reload()
        await ui.poll(async () => (await page!.locator(".view.active .term").innerText()).includes("MARKER-ONE"))
        expect((await health()).terminals).toBe(1)
        await page.locator(".view.active .term").click()
        await page.keyboard.type("echo MARKER-TWO")
        await page.keyboard.press("Enter")
        await ui.poll(async () => (await page!.locator(".view.active .term").innerText()).includes("MARKER-TWO"))

        // closing the tab ends the shell
        await page.keyboard.press("Alt+KeyW")
        await ui(page.locator(".view")).toHaveCount(0)
        await ui.poll(async () => (await health()).terminals === 0).toBe(true)
        expect(id).toBeTruthy()
    } finally {
        if (page) await page.close().catch(() => {})
        if (proc) await stopServer(proc, port)
        clean(home)
    }
}, 90_000)

test("a lost terminal socket reattaches by itself and replays the shell that kept running", async () => {
    const port = await freePort(), home = newHome()
    let proc: ReturnType<typeof Bun.spawn> | undefined, page: Page | undefined
    const termUrls: string[] = []
    try {
        proc = await startServer(port, home)
        page = await openPage(port, 900, 600, async p => {
            await p.addInitScript(() => {
                const Original = window.WebSocket, sockets: WebSocket[] = []
                ;(window as any).__ws = sockets
                ;(window as any).WebSocket = class extends Original {
                    constructor(...args: any[]) { super(args[0] as any, args[1] as any); sockets.push(this) }
                }
            })
            p.on("websocket", socket => { if (socket.url().includes("/term")) termUrls.push(socket.url()) })
        })
        const term = page.locator(".view.active .term")
        await ui.poll(async () => (await term.innerText()).includes("PS "))
        await term.click()
        await page.keyboard.type('for ($i = 0; ; $i++) { "CT $i"; Start-Sleep -Milliseconds 100 }')
        await page.keyboard.press("Enter")
        await ui.poll(async () => (await term.innerText()).includes("CT 3"))
        const count = async () => Math.max(0, ...[...(await term.innerText()).matchAll(/CT (\d+)/g)].map(match => Number(match[1])))
        const before = await count()
        expect(termUrls).toHaveLength(1)

        // drop just the terminal socket; the server leaves the shell running, and the page comes back by itself
        expect(await page.evaluate(() => {
            const ws = ((window as any).__ws as WebSocket[]).find(socket => socket.url.includes("/term"))
            if (!ws) return false
            ws.close()
            return true
        })).toBe(true)
        await ui.poll(async () => (await term.innerText()).includes("terminal disconnected")).toBe(true)
        await ui.poll(async () => {
            const text = await term.innerText()
            return text.includes("CT ") && !text.includes("terminal disconnected")
        }).toBe(true)
        await ui.poll(() => termUrls.length >= 2).toBe(true)
        await ui.poll(async () => (await count()) > before).toBe(true)
        expect((await fetch(`${base(port)}/health`).then(r => r.headers.get("x-osmium-terminals")))).toBe("1")
    } finally {
        if (page) await page.close().catch(() => {})
        if (proc) await stopServer(proc, port)
        clean(home)
    }
}, 90_000)

test("alt+q quits the server and tells the page, which stops trying to come back", async () => {
    const port = await freePort(), home = newHome()
    let proc: ReturnType<typeof Bun.spawn> | undefined, page: Page | undefined
    const events: string[] = []
    try {
        proc = await startServer(port, home)
        page = await openPage(port, 900, 600, p => { p.on("websocket", socket => { if (socket.url().includes("/events")) events.push(socket.url()) }); return Promise.resolve() })
        await ui(page.locator(".term")).toHaveCount(1)
        await ui.poll(async () => (await page!.locator(".view.active .term").innerText()).includes("PS "))
        const layout = await waitLayout(home, port, layout => layout.tabs.length === 1)
        const termId = layout!.tabs[0]!.id
        expect(events).toHaveLength(1)
        await page.keyboard.press("Alt+KeyQ")
        const exited = await Promise.race([proc.exited.then(() => true), sleep(8000).then(() => false)])
        expect(exited).toBe(true)
        expect(proc.exitCode).toBe(0)
        proc = undefined
        // the page was told to quit, so it does not reconnect to the dead server
        await sleep(1800)
        expect(events).toHaveLength(1)
        // the tabs are still saved for the next window
        const saved = firstWindow(home, port)
        expect(saved.tabs.map(tab => tab.id)).toContain(termId)
    } finally {
        if (page) await page.close().catch(() => {})
        if (proc) await stopServer(proc, port)
        clean(home)
    }
}, 90_000)

test("a phone page and a desktop page say which kind they are, with one page id per load", async () => {
    const port = await freePort(), home = newHome()
    let proc: ReturnType<typeof Bun.spawn> | undefined, context: any, page: Page | undefined
    try {
        proc = await startServer(port, home)
        const desktop = await openPage(port)
        const deskUrls: string[] = []
        desktop.on("websocket", socket => { if (socket.url().includes("/events")) deskUrls.push(socket.url()) })
        await desktop.reload()
        await ui(desktop.locator(".term")).toHaveCount(1)
        await ui.poll(() => deskUrls.length > 0).toBe(true)
        const desk = new URL(deskUrls[0]!).searchParams
        expect(desk.get("kind")).toBe("desk")
        expect(desk.get("page")).toBeTruthy()
        await desktop.close()

        context = await browser.newContext({ viewport: { width: 412, height: 915 }, hasTouch: true, isMobile: true })
        page = await context.newPage()
        const phoneUrls: string[] = []
        page!.on("websocket", socket => { if (socket.url().includes("/events")) phoneUrls.push(socket.url()) })
        await page!.goto(`${base(port)}/`)
        await ui(page!.locator(".term")).toHaveCount(1)
        await ui.poll(() => phoneUrls.length > 0).toBe(true)
        const phone = new URL(phoneUrls[0]!).searchParams
        expect(phone.get("kind")).toBe("phone")
        expect(phone.get("page")).toBeTruthy()
        expect(phone.get("page")).not.toBe(desk.get("page"))
    } finally {
        if (page) await page.close().catch(() => {})
        if (context) await context.close().catch(() => {})
        if (proc) await stopServer(proc, port)
        clean(home)
    }
}, 90_000)

const statusOf = async (port: number, name: string) => agentStatus(await agentsText(port), name)

test("a working agent's tab moves to the other window when the window showing it closes", async () => {
    const port = await freePort(), home = newHome()
    writeChat(home, P, "luna", "Parent")
    let proc: ReturnType<typeof Bun.spawn> | undefined, a: Page | undefined, b: Page | undefined
    try {
        proc = await startServer(port, home, fixtureEnv)
        a = await openPage(port)
        await ui(a.locator(".term")).toHaveCount(1)
        await agentCall(port, { action: "message", name: "luna", text: "wait", from: "script" })
        expect(await waitFor(async () => await statusOf(port, "luna") === "working")).toBe(true)
        await ui.poll(() => a!.locator(".view").count()).toBe(2)
        await ui.poll(async () => (await tabRows(a!)).some(row => row.tab === P)).toBe(true)
        expect(await waitLayout(home, port, layout => layout.tabs.some(tab => tab.id === P))).toBeTruthy()

        // a second window opens while the first still shows the working agent: it gets nothing yet
        b = await openPage(port)
        await ui(b.locator(".term")).toHaveCount(1)
        await sleep(400)
        expect(await b.locator(".view").count()).toBe(1)
        expect((await tabRows(b)).some(row => row.tab === P)).toBe(false)

        // the window showing it closes mid-turn: five seconds later the other window gets its tab, in the background
        a.close(); a = undefined
        await waitFor(async () => (await fetch(`${base(port)}/windows`).then(r => r.json())) === 1)
        await ui.poll(() => b!.locator(".view").count()).toBe(2)
        await ui.poll(async () => (await tabRows(b!)).some(row => row.tab === P)).toBe(true)
        expect(await isTermActive(b)).toBe(1)   // the user's tab stayed current
        expect(await statusOf(port, "luna")).toBe("working")
        expect(await waitLayout(home, port, layout => layout.tabs.some(tab => tab.id === P))).toBeTruthy()
    } finally {
        if (a) await a.close().catch(() => {})
        if (b) await b.close().catch(() => {})
        if (proc) await stopServer(proc, port)
        clean(home)
    }
}, 90_000)

test("an agent woken with no tab gets one in the background, with its closed parents", async () => {
    const port = await freePort(), home = newHome()
    writeChat(home, P, "luna", "Parent")
    writeChat(home, C, "nova", "Child One", P)
    let proc: ReturnType<typeof Bun.spawn> | undefined, page: Page | undefined
    try {
        proc = await startServer(port, home, fixtureEnv)
        page = await openPage(port)
        await ui(page.locator(".term")).toHaveCount(1)
        const answer = await agentCall(port, { action: "message", name: "nova", text: "wait", from: "script" })
        expect(answer).toEqual({ name: "nova", status: "reopened" })
        await ui.poll(async () => await statusOf(port, "nova")).toBe("working")
        await ui.poll(() => page!.locator(".view").count()).toBe(3)
        await ui.poll(async () => (await tabRows(page!)).some(row => row.tab === P)).toBe(true)
        await ui.poll(async () => (await tabRows(page!)).some(row => row.tab === C)).toBe(true)
        const list = await tabRows(page)
        expect(list.find(row => row.tab === P)).toMatchObject({ label: "Parent", margin: "0px" })
        expect(list.find(row => row.tab === C)).toMatchObject({ label: "Child One", margin: "16px" })
        expect(await isTermActive(page)).toBe(1)   // it did not pull the user off their tab
    } finally {
        if (page) await page.close().catch(() => {})
        if (proc) await stopServer(proc, port)
        clean(home)
    }
}, 90_000)

test("a phone connecting while the desk shows a working agent gets its own tab for it", async () => {
    const port = await freePort(), home = newHome()
    writeChat(home, P, "luna", "Parent")
    let proc: ReturnType<typeof Bun.spawn> | undefined, desk: Page | undefined, phone: Page | undefined, context: any
    try {
        proc = await startServer(port, home, fixtureEnv)
        desk = await openPage(port)
        await ui(desk.locator(".term")).toHaveCount(1)
        await agentCall(port, { action: "message", name: "luna", text: "wait", from: "script" })
        await ui.poll(async () => await statusOf(port, "luna")).toBe("working")
        await ui.poll(() => desk!.locator(".view").count()).toBe(2)
        await ui.poll(async () => (await iframeIds(desk!)).includes(P)).toBe(true)

        context = await browser.newContext({ viewport: { width: 412, height: 915 }, hasTouch: true, isMobile: true })
        phone = await context.newPage()
        await phone!.goto(`${base(port)}/`)
        await ui.poll(async () => (await iframeIds(phone!)).includes(P)).toBe(true)
        expect((await tabRows(phone!)).some(row => row.tab === P)).toBe(true)
        // both kinds keep their own window and their own copy of the tab
        expect(await waitFor(() => Object.values(windowsOf(home, port) as Record<string, StoredLayout & { kind?: string }>)
            .some(layout => layout.kind === "phone" && layout.tabs.some(tab => tab.id === P)))).toBe(true)
        expect(await desk.locator(".view").count()).toBe(2)
        expect((await iframeIds(desk)).filter(id => id === P)).toHaveLength(1)
        expect(await statusOf(port, "luna")).toBe("working")
    } finally {
        if (phone) await phone.close().catch(() => {})
        if (context) await context.close().catch(() => {})
        if (desk) await desk.close().catch(() => {})
        if (proc) await stopServer(proc, port)
        clean(home)
    }
}, 90_000)

test("closing a working agent's tab stops it and the tab does not come back", async () => {
    const port = await freePort(), home = newHome()
    writeChat(home, P, "luna", "Parent")
    writeChat(home, C, "nova", "Child One")
    let proc: ReturnType<typeof Bun.spawn> | undefined, page: Page | undefined, extra: Page | undefined
    try {
        proc = await startServer(port, home, fixtureEnv)
        page = await openPage(port)
        await ui(page.locator(".term")).toHaveCount(1)
        await agentCall(port, { action: "message", name: "luna", text: "wait", from: "script" })
        await ui.poll(async () => await statusOf(port, "luna")).toBe("working")
        await ui.poll(() => page!.locator(".view").count()).toBe(2)
        await ui.poll(async () => (await iframeIds(page!)).includes(P)).toBe(true)
        await pickRow(page, P)
        await ui.poll(() => activeId(page!)).toBe(P)

        // closing the tab and another agent starting to work race with each other
        await Promise.all([
            page.keyboard.press("Alt+KeyW"),
            agentCall(port, { action: "message", name: "nova", text: "wait", from: "script" }),
        ])
        await ui.poll(async () => await statusOf(port, "luna")).toBe("stopped")
        await ui.poll(async () => await statusOf(port, "nova")).toBe("working")
        await ui.poll(async () => (await iframeIds(page!)).includes(C)).toBe(true)
        await sleep(800)
        expect((await tabRows(page)).some(row => row.tab === P)).toBe(false)
        expect((await iframeIds(page)).filter(id => id === P)).toHaveLength(0)
        expect(await page.locator(".view").count()).toBe(2)   // terminal and nova, no luna

        // another window connecting runs the check again; the closed tab still stays closed
        extra = await openPage(port)
        await ui(extra.locator(".term")).toHaveCount(1)
        await sleep(500)
        expect((await tabRows(page)).some(row => row.tab === P)).toBe(false)
        expect(await page.locator(".view").count()).toBe(2)
    } finally {
        if (extra) await extra.close().catch(() => {})
        if (page) await page.close().catch(() => {})
        if (proc) await stopServer(proc, port)
        clean(home)
    }
}, 90_000)

test("a reload of a window showing a working agent adds no tabs", async () => {
    const port = await freePort(), home = newHome()
    writeChat(home, P, "luna", "Parent")
    let proc: ReturnType<typeof Bun.spawn> | undefined, page: Page | undefined
    try {
        proc = await startServer(port, home, fixtureEnv)
        page = await openPage(port)
        await ui(page.locator(".term")).toHaveCount(1)
        await agentCall(port, { action: "message", name: "luna", text: "wait", from: "script" })
        await ui.poll(async () => await statusOf(port, "luna")).toBe("working")
        await ui.poll(() => page!.locator(".view").count()).toBe(2)
        await ui.poll(async () => (await iframeIds(page!)).includes(P)).toBe(true)
        await waitLayout(home, port, layout => layout.tabs.some(tab => tab.id === P))

        await page.reload()
        await ui.poll(() => page!.locator(".view").count()).toBe(2)
        await ui.poll(async () => (await iframeIds(page!)).includes(P)).toBe(true)
        // past the five second check after the old page left
        await sleep(5600)
        expect(await page.locator(".view").count()).toBe(2)
        expect((await tabRows(page)).filter(row => row.tab === P)).toHaveLength(1)
        expect((await iframeIds(page)).filter(id => id === P)).toHaveLength(1)
        expect((await tabRows(page)).length).toBe(2)
    } finally {
        if (page) await page.close().catch(() => {})
        if (proc) await stopServer(proc, port)
        clean(home)
    }
}, 90_000)

test("a page's start message opens a new chat in a new tab with that spec", async () => {
    const port = await freePort(), home = newHome()
    let proc: ReturnType<typeof Bun.spawn> | undefined, page: Page | undefined
    try {
        proc = await startServer(port, home, fixtureEnv)
        page = await openPage(port)
        await ui(page.locator(".term")).toHaveCount(1)
        await newTab(page, "agent")
        const firstId = (await activeId(page))!
        const frame = page.frameLocator(".view.active iframe")
        const box = frame.getByRole("textbox", { name: "message" })
        await ui(box).toBeVisible()
        await box.fill("hello")
        await box.press("Enter")
        await ui(frame.locator(".assistant").last()).toHaveText("finished")
        await box.press("Alt+KeyM")
        await ui(frame.locator(".picker")).toBeVisible()
        await frame.getByRole("option").filter({ hasText: "Sonnet" }).click()

        await ui.poll(() => page!.locator(".view").count()).toBe(3)
        const secondId = (await activeId(page))!
        expect(secondId).not.toBe(firstId)
        const src = await page.locator(".view.active iframe").getAttribute("src")
        expect(new URL(src!, base(port)).searchParams.get("spec")).toBe("claude/sonnet")
        await ui.poll(async () => {
            const agents = (await agentCall(port, { action: "list" })).agents as any[]
            return agents.some(agent => agent.model === "claude/sonnet" && agent.cwd === home)
        }).toBe(true)
        expect(await waitLayout(home, port, layout => layout.tabs.find(tab => tab.id === secondId)?.spec === "claude/sonnet")).toBeTruthy()

        // a reload keeps the brand-new chat's spec, its id and its kind
        await page.reload()
        await ui.poll(() => page!.locator(".view").count()).toBe(3)
        expect(await activeId(page)).toBe(secondId)
        const reloaded = await page.locator(".view.active iframe").getAttribute("src")
        expect(new URL(reloaded!, base(port)).searchParams.get("spec")).toBe("claude/sonnet")

        // the new chat is a normal tab of this window: working keeps it and ensureTabs adds nothing
        const next = page.frameLocator(".view.active iframe").getByRole("textbox", { name: "message" })
        await next.fill("wait")
        await next.press("Enter")
        await ui(page.frameLocator(".view.active iframe").locator(".assistant")).toHaveText("working")
        await sleep(500)
        expect(await page.locator(".view").count()).toBe(3)
        expect((await iframeIds(page)).filter(id => id === secondId)).toHaveLength(1)
        expect((await tabRows(page)).filter(row => row.tab === secondId)).toHaveLength(1)
    } finally {
        if (page) await page.close().catch(() => {})
        if (proc) await stopServer(proc, port)
        clean(home)
    }
}, 90_000)

test("switching an empty chat to another provider keeps its tab and keeps working", async () => {
    const port = await freePort(), home = newHome()
    let proc: ReturnType<typeof Bun.spawn> | undefined, page: Page | undefined
    try {
        proc = await startServer(port, home, fixtureEnv)
        page = await openPage(port)
        await ui(page.locator(".term")).toHaveCount(1)
        await newTab(page, "agent")
        const id = (await activeId(page))!
        const frame = page.frameLocator(".view.active iframe")
        const box = frame.getByRole("textbox", { name: "message" })
        await ui(box).toBeVisible()
        await waitLayout(home, port, layout => layout.tabs.some(tab => tab.id === id))

        await box.press("Alt+KeyM")
        await ui(frame.locator(".picker")).toBeVisible()
        await frame.getByRole("option").filter({ hasText: "Sonnet" }).click()
        const running = () => fetch(`${base(port)}/running`).then(r => r.json()) as Promise<any[]>
        await ui.poll(async () => (await running()).find(agent => agent.id === id)?.model).toBe("claude/sonnet")

        // same tab, same window, still live and connected to the fresh session
        expect(await page.locator(".view").count()).toBe(2)
        expect(await activeId(page)).toBe(id)
        expect((await iframeIds(page)).filter(other => other === id)).toHaveLength(1)
        expect((await tabRows(page)).filter(row => row.tab === id)).toHaveLength(1)
        const next = frame.getByRole("textbox", { name: "message" })
        await next.fill("wait")
        await next.press("Enter")
        await ui(frame.locator(".assistant")).toHaveText("working")
        await sleep(500)
        expect(await page.locator(".view").count()).toBe(2)
        expect(await activeId(page)).toBe(id)
        expect((await iframeIds(page)).filter(other => other === id)).toHaveLength(1)
        expect((await tabRows(page)).filter(row => row.tab === id)).toHaveLength(1)
        const now = (await running()).find(agent => agent.id === id)
        expect(now).toMatchObject({ id, model: "claude/sonnet", busy: true })
    } finally {
        if (page) await page.close().catch(() => {})
        if (proc) await stopServer(proc, port)
        clean(home)
    }
}, 90_000)
