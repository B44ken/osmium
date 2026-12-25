import { afterAll, beforeAll, expect, test } from "bun:test"
import { chromium, expect as ui, type Browser, type Page } from "@playwright/test"
import { mkdirSync, readFileSync, rmSync, writeFileSync } from "node:fs"
import { join } from "node:path"
import { tmpdir } from "node:os"

const serverFile = join(import.meta.dir, "server.ts")
let browser: Browser
beforeAll(async () => { browser = await chromium.launch() })
afterAll(async () => { await browser.close() })

const base = (port: number) => `http://127.0.0.1:${port}`
const sleep = (ms: number) => Bun.sleep(ms)

async function freePort() {
    const probe = Bun.serve({ port: 0, hostname: "127.0.0.1", fetch: () => new Response("") })
    const port = probe.port!
    await probe.stop(true)
    return port
}
async function waitFor<T>(check: () => Promise<T | undefined | false> | T | undefined | false, ms = 8000): Promise<T | undefined> {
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
async function startServer(port: number, home: string) {
    const proc = Bun.spawn([process.execPath, serverFile], {
        env: { ...process.env, OSM_PORT: String(port), OSM_LINGER: "120000", USERPROFILE: home, HOME: home },
        cwd: home, stdin: "ignore", stdout: "ignore", stderr: "ignore",
    })
    const up = await waitFor(async () => (await fetch(`${base(port)}/health`)).status === 200)
    if (!up) { proc.kill(); throw new Error("server did not start") }
    return proc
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
type StoredLayout = { current?: string; folded: string[]; tabs: { id: string; type: string; at: number; parent?: string; label?: string; name?: string; path: string }[]; saved: number }
const windowsOf = (home: string, port: number): Record<string, StoredLayout> => {
    try { return JSON.parse(readFileSync(join(home, ".osm", `tabs-${port}.json`), "utf8")).windows } catch { return {} }
}
const firstWindow = (home: string, port: number) => Object.values(windowsOf(home, port)).sort((a, b) => b.saved - a.saved)[0]
const waitLayout = (home: string, port: number, check: (layout: StoredLayout) => boolean, ms = 5000) =>
    waitFor(() => { const layout = firstWindow(home, port); return layout && check(layout) ? layout : undefined }, ms)

const agentsText = (port: number) => fetch(`${base(port)}/agents`).then(r => r.text())
const agentLines = (text: string) => text.trim().split("\n").filter(Boolean)
const agentStatus = (text: string, name: string) => {
    for (const line of agentLines(text)) {
        const single = /^(\w[\w\d]*) is (idle|working|exited|stopped)/.exec(line)
        if (single && single[1] === name) return single[2]
        const listed = /^(\w[\w\d]*)(?: \(.*?\))?: (idle|working|exited|stopped)/.exec(line)
        if (listed && listed[1] === name) return listed[2]
    }
    return undefined
}
const firstAgentName = async (port: number) => waitFor(async () => {
    const line = agentLines(await agentsText(port)).find(line => /^(\w[\w\d]*)(?: \(.*?\))?: (idle|working|exited)/.test(line))
    return line ? /^(\w[\w\d]*)/.exec(line)![1] : undefined
}, 5000)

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
        await fetch(`${base(port)}/agents/${parentName}`, { method: "PUT", body: "Parent" })
        const tabByName = (name: string) => waitLayout(home, port, layout => layout.tabs.some(tab => tab.name === name), 5000)
            .then(layout => layout!.tabs.find(tab => tab.name === name)!.id)
        const spawn = async (from: string) => {
            const reply = await fetch(`${base(port)}/agents?${new URLSearchParams({ from, model: "invalid/model" })}`, { method: "POST", body: "hi" }).then(r => r.text())
            const name = reply.trim().split(" ").at(-1)!
            return { name, id: await tabByName(name) }
        }
        const c1 = await spawn(parentName), gc = await spawn(c1.name), c2 = await spawn(parentName)
        for (const [name, title] of [[c1.name, "Child One"], [gc.name, "Grandchild"], [c2.name, "Child Two"]] as const)
            await fetch(`${base(port)}/agents/${name}`, { method: "PUT", body: title })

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
}, 30_000)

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
}, 30_000)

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
        expect(after!.current).toBe(c2)   // the last remaining tab
        await ui.poll(async () => (await tabRows(page!)).map(row => row.tab)).toEqual([term, p, c2])

        await closedPage(page, port)
        page = await openPage(port)
        await ui(page.locator(".view")).toHaveCount(3)
        await ui.poll(() => activeId(page!)).toBe(c2)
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
}, 30_000)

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
}, 30_000)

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
}, 30_000)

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
            const response = await fetch(`${base(port)}/agents/${name}?from=nova`, { method: "POST", body: "wake" })
            expect(response.status).toBe(200)
            return response.text()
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
}, 30_000)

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
        page = await openPage(port)
        await ui(page.locator(".view")).toHaveCount(2)
        await ui.poll(async () => (await page!.locator(".view.active .term").innerText()).includes("PS "), { timeout: 10_000 })
        expect(await tabRows(page)).toHaveLength(2)

        await stopServer(proc, port)
        proc = undefined
        await ui.poll(async () => (await page!.locator(".view.active .term").innerText()).includes("terminal disconnected"))

        proc = await startServer(port, home)
        await ui.poll(async () => {
            const text = await page!.locator(".view.active .term").innerText()
            return text.includes("PS ") && !text.includes("terminal disconnected")
        }, { timeout: 15_000 })
        expect(await page.locator(".view").count()).toBe(2)
        expect(await isTermActive(page)).toBe(1)
        const list = await tabRows(page)
        expect(list.map(row => row.tab)).toEqual([term, p])
        expect(list.find(row => row.tab === p)).toMatchObject({ label: "Parent" })

        await page.locator(".view.active .term").click()
        await page.keyboard.type("echo AFTERREVIVE")
        await page.keyboard.press("Enter")
        await ui.poll(async () => (await page!.locator(".view.active .term").innerText()).includes("AFTERREVIVE"), { timeout: 10_000 })
        const layout = await waitLayout(home, port, layout => layout.current === term && layout.tabs.length === 2)
        expect(layout!.tabs.map(tab => tab.id)).toEqual([term, p])
    } finally {
        if (page) await page.close().catch(() => {})
        if (proc) await stopServer(proc, port)
        clean(home)
    }
}, 40_000)
