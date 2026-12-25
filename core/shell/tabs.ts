// each window's tabs, kept on disk so they outlive the window and the server
import { mkdirSync, readFileSync, renameSync, writeFileSync } from 'node:fs'
import { dirname } from 'node:path'

export type Saved = { id: string; type: 'term' | 'edit' | 'web' | 'agent'; path: string; at: number; parent?: string; label?: string; name?: string }
export type Layout = { current?: string; folded: string[]; tabs: Saved[] }
// where each agent's tab sits, remembered after it is closed
export type Places = Record<string, { at: number; parent?: string }>
type Stored = { windows: Record<string, Layout & { saved: number }>; places: Places }

export class Tabs {
    private stored: Stored = { windows: {}, places: {} }
    private live = new Map<any, string>()   // which window each connected page is

    constructor(readonly file: string) {
        try { this.stored = JSON.parse(readFileSync(file, 'utf8')) }
        catch (error) { if ((error as NodeJS.ErrnoException).code !== 'ENOENT') console.error('could not read the saved tabs', error) }
    }

    get places() { return this.stored.places }

    private closed() {
        const open = new Set(this.live.values())
        return Object.entries(this.stored.windows).filter(([id]) => !open.has(id)).sort(([, a], [, b]) => b.saved - a.saved)
    }

    // each window keeps its own tabs, so two never overwrite each other. one that reloads or reconnects gets its own back,
    // and a new one takes over the last one closed. held means the page still has its tabs, so it must not be given another's
    claim(page: unknown, asked = '', held = false) {
        const own = asked && ![...this.live.values()].includes(asked) ? asked : undefined
        const window = own ?? (held ? undefined : this.closed()[0]?.[0]) ?? crypto.randomUUID()
        this.live.set(page, window)
        const { current, folded = [], tabs = [] } = this.stored.windows[window] ?? {}
        return { window, layout: { current, folded, tabs } as Layout }
    }

    release(page: unknown) {
        const window = this.live.get(page)
        if (!window) return
        this.live.delete(page)
        const layout = this.stored.windows[window]
        if (!layout) return
        if (layout.tabs.length) layout.saved = Date.now()
        else delete this.stored.windows[window]
        this.write()
    }

    save(page: unknown, layout: Layout) {
        const window = this.live.get(page)
        if (!window) return
        this.stored.windows[window] = { ...layout, saved: Date.now() }
        const agents = new Set<string>()
        for (const { type, id, at, parent } of layout.tabs) if (type === 'agent') { agents.add(id); this.stored.places[id] = { at, parent } }
        // an agent belongs to the window it was last opened in, so a closed one gives it up
        for (const [other, kept] of this.closed()) {
            kept.tabs = kept.tabs.filter(tab => !agents.has(tab.id))
            if (!kept.tabs.length) delete this.stored.windows[other]
        }
        this.write()
    }

    // the connected page showing an agent
    showing(agent?: string) {
        for (const [page, window] of this.live) if (this.stored.windows[window]?.tabs.some(tab => tab.id === agent)) return page
    }

    // a tab with no page to tell is there the next time a window opens
    add(tab: Omit<Saved, 'at'>) {
        const [window, layout] = this.closed()[0] ?? [crypto.randomUUID(), { folded: [], tabs: [], saved: 0 }]
        if (layout.tabs.some(other => other.id === tab.id)) return
        const at = this.stored.places[tab.id]?.at ?? Date.now()
        layout.tabs.push({ ...tab, at })
        layout.tabs.sort((a, b) => a.at - b.at)
        this.stored.windows[window] = { ...layout, saved: Date.now() }
        this.stored.places[tab.id] = { at, parent: tab.parent }
        this.write()
    }

    // what was open under an agent in windows since closed: the agents it started, and theirs
    family(agent: string) {
        const found: Saved[] = [], ids = new Set([agent])
        const tabs = this.closed().flatMap(([, layout]) => layout.tabs)
        for (let more = true; more;) {
            more = false
            for (const tab of tabs) if (tab.parent && ids.has(tab.parent) && !ids.has(tab.id)) { ids.add(tab.id); found.push(tab); more = true }
        }
        return found
    }

    // written at once, as the server may exit right after the last window goes
    private write() {
        try {
            mkdirSync(dirname(this.file), { recursive: true })
            writeFileSync(`${this.file}.tmp`, JSON.stringify(this.stored))
            // windows refuses to replace a file while something else has it open
            for (let tries = 0; ; tries++) {
                try { return renameSync(`${this.file}.tmp`, this.file) }
                catch (error) { if (tries >= 40) throw error; Bun.sleepSync(25) }
            }
        } catch (error) { console.error('could not save the tabs', error) }
    }
}
