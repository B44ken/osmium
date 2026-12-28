import { mkdirSync, writeFileSync } from "node:fs"
import { rename, rm, stat, utimes } from "node:fs/promises"
import { basename, join, resolve } from "node:path"
import type { PastChat, Row, State } from "../../client/agent/state"

export type Stored = PastChat & { session: string; spec: string; effort?: string; renamed?: string; rows: Omit<Row, "id">[]; queued?: State["queued"]; loop?: boolean; name?: string; parent?: string }
// the arguments that say what a call does, so one reads best on its own; a description says more than its command, a search's pattern more than its path
const mainArguments = ["description", "command", "file_path", "filePath", "notebook_path", "url", "query", "pattern", "path", "skill", "prompt"]
const shown = (value: unknown) => typeof value === "string" ? value : JSON.stringify(value) ?? ""
// our agent tool, however the provider prefixes it: mcp__osmium__agent, osmium_agent, mcp.osmium.agent...
const agentTool = (name: string) => {
    const flat = name.toLowerCase().replace(/[^a-z0-9]+/g, "_").replace(/^_+|_+$/g, "")
    return flat === "osmium_agent" || flat === "mcp_osmium_agent"
}
const agentArguments = (named?: Record<string, unknown>) => {
    const text = (key: string) => typeof named?.[key] === "string" ? named[key] as string : ""
    const action = text("action"), target = text("name")
    if (action === "list") return "list"
    if (action === "read") return target ? `read ${target}${named?.last !== undefined ? ` last ${shown(named.last)}` : ""}` : "read"
    if (action === "message") return `${target ? `message ${target}${named?.interrupt === true ? " (interrupt)" : ""}: ` : "message: "}${text("text")}`
    if (action === "start") return `${text("model") ? `start ${text("model")}: ` : "start: "}${text("text")}`
    if (action === "rename") return `${target ? `rename ${target}: ` : "rename: "}${text("text")}`
    if (action === "end_loop") return target ? `end_loop ${target}` : "end_loop"
    return [action, target, text("text")].filter(Boolean).join(" ")
}
export const toolLine = (name: string, input: unknown = {}) => {
    const named = input && typeof input === "object" && !Array.isArray(input) ? input as Record<string, unknown> : undefined
    const ours = agentTool(name)
    const args = ours ? agentArguments(named)
        : mainArguments.map(key => named?.[key]).find(value => typeof value === "string" && value) as string | undefined
            ?? (named ? Object.entries(named).filter(([, value]) => value != null && value !== "").map(([key, value]) => `${key}: ${shown(value)}`).join(", ")
                : shown(input ?? ""))
    // one row whatever the arguments hold. the pane cuts it to its width, so this only bounds what is kept and what agents read
    const label = ours ? "[agent]" : args ? `[${name}]` : name
    const line = Array.from((args ? `${label} ${args}` : label).replace(/\s+/g, " ").trim())
    return line.length > 500 ? `${line.slice(0, 497).join("")}...` : line.join("")
}
export const atomicWrite = async (path: string, text: string) => {
    const temporary = `${path}.${crypto.randomUUID()}.tmp`
    await Bun.write(temporary, text)
    // windows refuses to replace a file while anything has it open, even for a moment to read it
    for (let tries = 0; ; tries++) {
        try { return await rename(temporary, path) }
        catch (error) {
            if (tries >= 40 || !['EPERM', 'EACCES', 'EBUSY'].includes((error as NodeJS.ErrnoException).code!)) { await rm(temporary, { force: true }); throw error }
            await Bun.sleep(25)
        }
    }
}

// a fresh install has neither history directory; other filesystem errors still surface.
// scanning from a cwd keeps windows backslashes out of the glob, where they would be escapes.
async function files(dir: string, pattern: string) {
    try { return (await Array.fromAsync(new Bun.Glob(pattern).scan({ cwd: dir }))).map(name => join(dir, name)) }
    catch (error) { if ((error as NodeJS.ErrnoException).code === 'ENOENT') return []; throw error }
}

export class Chats {
    constructor(readonly home: string) {}
    cwd(path: string) { return resolve(path === '~' || !path ? this.home : path.startsWith('~/') ? `${this.home}/${path.slice(2)}` : path) }
    file(id: string) { return Bun.file(`${this.home}/.osm/chats/${id}.json`) }
    image(name: string) { return `${this.home}/.osm/chats/images/${name}` }
    // synchronous, so a message never overtakes the one before it while its images are written
    keep(url: string) {
        const head = /^data:image\/(png|jpeg|gif|webp);base64,/.exec(url)
        if (!head) throw new Error('not a png, jpeg, gif or webp image')
        const name = `${crypto.randomUUID()}.${head[1]}`
        mkdirSync(this.image(''), { recursive: true })
        writeFileSync(this.image(name), Buffer.from(url.slice(head[0].length), 'base64'))
        return name
    }
    legacyDir(cwd: string) { return `${this.home}/.claude/projects/${this.cwd(cwd).replaceAll(process.platform === 'win32' ? /[^a-zA-Z0-9]/g : /[/.]/g, '-')}` }

    async load(id: string, cwd: string): Promise<Stored | undefined> {
        if (await this.file(id).exists()) return this.file(id).json()
        const file = Bun.file(`${this.legacyDir(cwd)}/${id}.jsonl`)
        if (!await file.exists()) return
        const rows = legacyRows(await file.text())
        return { id, cwd: this.cwd(cwd), session: id, spec: 'claude/opus', title: rows.find(r => r.kind === 'user')?.text ?? '', updated: new Date(file.lastModified).toISOString(), rows }
    }

    async save(chat: Omit<Stored, 'title' | 'updated'> & { title?: string }) {
        const sent = chat.rows.find(r => r.kind === 'user' || r.kind === 'peer'), first = sent ?? chat.queued?.[0]
        if (!first) return
        // claude cannot resume a session that nothing was ever said to
        const stored: Stored = { ...chat, session: sent ? chat.session : '', title: Array.from(chat.title || first.text || '[image]').slice(0, 80).join(''), updated: new Date().toISOString(), rows: chat.rows.map(({ kind, text, images, output, status }) => ({ kind, text, images, output, status })) }
        await atomicWrite(this.file(chat.id).name!, JSON.stringify(stored))
    }

    // the id can come straight off a url, so only one that stays in the folder is read
    async stored(id: string): Promise<Stored | undefined> {
        if (/^[\w-]+$/.test(id) && await this.file(id).exists()) return this.file(id).json()
    }

    // chats of agents that ran since then, the latest first: these can be found by name once stopped
    async agents(since: number) {
        const found = await Promise.all((await files(`${this.home}/.osm/chats`, '*.json')).map(async path => {
            const ran = (await stat(path).catch(() => undefined))?.mtimeMs ?? 0
            const chat: Stored | undefined = ran < since ? undefined : await Bun.file(path).json().catch(() => undefined)
            return chat?.name ? { ran, chat: chat as Stored & { name: string } } : undefined
        }))
        return found.filter(entry => !!entry).sort((a, b) => b.ran - a.ran).map(entry => entry.chat)
    }

    // records when it last ran, without moving it up the past chats
    async touch(id: string) { const now = new Date(); await utimes(this.file(id).name!, now, now).catch(() => {}) }

    async amend(id: string, change: Partial<Stored>) {
        const chat = await this.stored(id)
        if (chat) await atomicWrite(this.file(id).name!, JSON.stringify({ ...chat, ...change }))
    }

    async list(cwd: string): Promise<PastChat[]> {
        const want = this.cwd(cwd)
        const ours: Stored[] = []
        for (const path of await files(`${this.home}/.osm/chats`, '*.json')) {
            const chat: Stored = await Bun.file(path).json()
            if (chat.cwd === want) ours.push(chat)
        }
        const taken = new Set(ours.flatMap(chat => [chat.id, chat.session]))
        const past: PastChat[] = ours.map(({ id, title, renamed, cwd, updated, name }) => ({ id, title: renamed || title, cwd, updated, name }))
        for (const path of await files(this.legacyDir(want), '*.jsonl')) {
            const id = basename(path, '.jsonl')
            if (taken.has(id)) continue
            const file = Bun.file(path)
            const first = records(await file.slice(0, 128 << 10).text())
                .find(o => o.type === 'user' && messageText(o.message))
            if (first) past.push({ id, cwd: want, title: Array.from(messageText(first.message)!).slice(0, 80).join(''), updated: new Date(file.lastModified).toISOString() })
        }
        return past.sort((a, b) => b.updated.localeCompare(a.updated))
    }
}

// claude's legacy logs can contain partial final lines; native history skipped those too.
const records = (body: string): any[] => body.split('\n').flatMap(line => {
    try { return [JSON.parse(line)] } catch { return [] }
})
const messageText = (message: any): string | undefined => typeof message?.content === 'string'
    ? message.content || undefined
    : message?.content?.filter((b: any) => b.type === 'text').map((b: any) => b.text).join('\n') || undefined

function legacyRows(body: string): Omit<Row, 'id'>[] {
    return records(body).flatMap(o => {
        if (!['user', 'assistant'].includes(o.type) || !o.message) return []
        const kind = o.type as 'user' | 'assistant', content = o.message.content
        if (typeof content === 'string') return content ? [{ kind, text: content }] : []
        return (content ?? []).flatMap((b: any) => b.type === 'text' && b.text
            ? [{ kind, text: b.text }]
            : b.type === 'tool_use' ? [{ kind: 'tool', text: toolLine(b.name ?? 'tool', b.input) }] : [])
    })
}
