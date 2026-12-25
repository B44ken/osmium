import { expect, test } from "bun:test"
import { mkdirSync, rmSync, writeFileSync } from "node:fs"
import { join } from "node:path"
import { tmpdir } from "node:os"
import { Tabs, type Layout } from "./tabs"

const make = () => {
    const dir = join(tmpdir(), `osmium-claim-${crypto.randomUUID()}`)
    mkdirSync(dir, { recursive: true })
    const tabs = new Tabs(join(dir, "tabs.json"))
    return { tabs, done: () => rmSync(dir, { recursive: true, force: true }) }
}
const layout = (ids: string[]): Layout => ({ folded: [], tabs: ids.map((id, i) => ({ id, type: "term" as const, path: "/", at: i + 1 })) })

test("a new page takes the last closed window of its own kind only", () => {
    const { tabs, done } = make()
    try {
        const phone = tabs.claim("phone-open", "", false, "phone", "p1")
        tabs.save("phone-open", layout(["phone-tab"]))
        tabs.release("phone-open")
        const desk = tabs.claim("desk-open", "", false, "desk", "d1")
        tabs.save("desk-open", layout(["desk-tab"]))
        tabs.release("desk-open")

        const secondDesk = tabs.claim("desk-new", "", false, "desk", "d2")
        expect(secondDesk.window).toBe(desk.window)
        expect(secondDesk.layout.tabs.map(tab => tab.id)).toEqual(["desk-tab"])
        const secondPhone = tabs.claim("phone-new", "", false, "phone", "p2")
        expect(secondPhone.window).toBe(phone.window)
        expect(secondPhone.layout.tabs.map(tab => tab.id)).toEqual(["phone-tab"])
        // a page that asks for its own window gets it back once the old connection has gone
        tabs.release("desk-new")
        const reload = tabs.claim("desk-reload", desk.window, false, "desk", "d3")
        expect(reload.window).toBe(desk.window)
        expect(reload.layout.tabs.map(tab => tab.id)).toEqual(["desk-tab"])
    } finally { done() }
})

test("windows saved before kinds existed belong to desk", () => {
    const dir = join(tmpdir(), `osmium-claim-${crypto.randomUUID()}`)
    mkdirSync(dir, { recursive: true })
    try {
        writeFileSync(join(dir, "tabs.json"), JSON.stringify({ windows: { old: { ...layout(["old-tab"]), saved: 1 } }, places: {} }))
        const tabs = new Tabs(join(dir, "tabs.json"))
        expect(tabs.claim("phone", "", false, "phone", "p1").window).not.toBe("old")
        const desk = tabs.claim("desk", "", false, "desk", "d1")
        expect(desk.window).toBe("old")
        expect(desk.layout.tabs.map(tab => tab.id)).toEqual(["old-tab"])
    } finally { rmSync(dir, { recursive: true, force: true }) }
})

test("the default kind is desk and a window with a live page is not handed out", () => {
    const { tabs, done } = make()
    try {
        const first = tabs.claim("a", "", false, "desk", "pa")
        tabs.save("a", layout(["one"]))
        const second = tabs.claim("b", "", false, "desk", "pb")
        expect(second.window).not.toBe(first.window)
        expect(second.layout.tabs).toEqual([])
    } finally { done() }
})

test("a reconnect with the same page value takes its window over from a dead connection", () => {
    const { tabs, done } = make()
    try {
        const old = tabs.claim("old", "", false, "desk", "same-page")
        tabs.save("old", layout(["tab-1"]))
        // the old socket has not been noticed dead yet, and the same page reconnects
        const again = tabs.claim("new", old.window, false, "desk", "same-page")
        expect(again.window).toBe(old.window)
        expect(again.layout.tabs.map(tab => tab.id)).toEqual(["tab-1"])

        // the dead socket's close does not release the window from its new holder
        tabs.release("old")
        const other = tabs.claim("other", old.window, false, "desk", "another-page")
        expect(other.window).not.toBe(old.window)

        // a different page value asking for a held window keeps today's behaviour
        const otherAgain = tabs.claim("third", old.window, false, "desk", "same-page")
        expect(otherAgain.window).toBe(old.window)
    } finally { done() }
})

test("has tells whether any saved window still keeps a tab", () => {
    const { tabs, done } = make()
    try {
        const page = tabs.claim("p", "", false, "desk", "page")
        expect(tabs.has("t1")).toBe(false)
        tabs.save("p", layout(["t1"]))
        expect(tabs.has("t1")).toBe(true)
        tabs.release("p")
        expect(tabs.has("t1")).toBe(true)
        // another window saving does not drop a terminal tab from a closed window
        const other = tabs.claim("q", "", true, "desk", "other")
        tabs.save("q", layout(["t2"]))
        expect(tabs.has("t1")).toBe(true)
        expect(tabs.has("t2")).toBe(true)
    } finally { done() }
})
