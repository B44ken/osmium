// each window's tabs, kept on disk so they outlive the window and the server
import { mkdirSync, readFileSync, renameSync, writeFileSync } from 'node:fs'
import { dirname } from 'node:path'

export type Saved = { id: string; type: 'term' | 'edit' | 'web' | 'agent'; path: string; at: number; parent?: string; label?: string; name?: string; spec?: string }
export type Layout = { current?: string; folded: string[]; tabs: Saved[] }
// where each agent's tab sits, remembered after it is closed
export type Places = Record<string, { at: number; parent?: string }>
export type Kind = 'phone' | 'desk'
type Stored = { windows: Record<string, Layout & { saved: number; kind?: Kind }>; places: Places }
type Live = { window: string; page: string; kind: Kind }

export class Tabs {
    private stored: Stored = { windows: {}, places: {} }
    private live = new Map<any, Live>()   // which window each connected page is, and which page load it is

    constructor(readonly file: string) {
        try { this.stored = JSON.parse(readFileSync(file, 'utf8')) }
        catch (error) { if ((error as NodeJS.ErrnoException).code !== 'ENOENT') console.error('could not read the saved tabs', error) }
    }

    get places() { return this.stored.places }

    private closed(kind?: Kind) {
        const open = new Set([...this.live.values()].map(entry => entry.window))
        return Object.entries(this.stored.windows)
            .filter(([id, layout]) => !open.has(id) && (!kind || (layout.kind ?? 'desk') === kind))
            .sort(([, a], [, b]) => b.saved - a.saved)
    }

    // each window keeps its own tabs, so two never overwrite each other. one that reloads or reconnects gets its own back,
    // and a new one takes over the last one closed of its own kind. a reload whose old socket is still listed replaces it.
    claim(sock: unknown, asked = '', held = false, kind: Kind = 'desk', page = '') {
        const holder = [...this.live].find(([, entry]) => entry.window === asked)
        let own: string | undefined
        if (asked && !holder) own = asked
        else if (asked && page && holder![1].page === page) { this.live.delete(holder![0]); own = asked }   // the old connection is dead
        const window = own ?? (held ? undefined : this.closed(kind)[0]?.[0]) ?? crypto.randomUUID()
        this.live.set(sock, { window, page, kind })
        const { current, folded = [], tabs = [] } = this.stored.windows[window] ?? {}
        return { window, layout: { current, folded, tabs } as Layout }
    }

    release(sock: unknown) {
        const entry = this.live.get(sock)
        if (!entry) return
        this.live.delete(sock)
        const layout = this.stored.windows[entry.window]
        if (!layout) return
        if (layout.tabs.length) layout.saved = Date.now()
        else delete this.stored.windows[entry.window]
        this.write()
    }

    save(sock: unknown, layout: Layout) {
        const entry = this.live.get(sock)
        if (!entry) return
        this.stored.windows[entry.window] = { ...layout, saved: Date.now(), kind: entry.kind }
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
        for (const [page, entry] of this.live) if (this.stored.windows[entry.window]?.tabs.some(tab => tab.id === agent)) return page
    }

    // whether a connected window, of one kind or any, still shows this tab
    shows(id: string, kind?: Kind) {
        for (const entry of this.live.values())
            if ((!kind || entry.kind === kind) && this.stored.windows[entry.window]?.tabs.some(tab => tab.id === id)) return true
        return false
    }

    // the agent tabs this page's window had saved before its next layout arrives
    agentIds(sock: unknown) {
        const entry = this.live.get(sock)
        return this.stored.windows[entry?.window ?? '']?.tabs.filter(tab => tab.type === 'agent').map(tab => tab.id) ?? []
    }

    // whether any window, open or closed, still keeps this tab; a terminal with no page and no tab is ended
    has(id: string) {
        return Object.values(this.stored.windows).some(layout => layout.tabs.some(tab => tab.id === id))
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

    // written at once, so a reload or the next window sees the latest tabs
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
