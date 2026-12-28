// the picker's model list: agent.models in osm.yaml, each written PROVIDER/MODEL. vercel's get their names from the gateway catalog
import { readFileSync } from "node:fs"
import { mkdir } from "node:fs/promises"
import { homedir } from "node:os"
import { dirname, join } from "node:path"
import type { ModelGroup } from "../../types"
import { atomicWrite } from "../files"
import { readKey } from "../usage"

const CATALOG = "https://ai-gateway.vercel.sh/v1/models"
const DAY = 24 * 60 * 60_000

const VERCEL = "opencode/vercel/"

export type Options = {
    home?: string
    ids?: string[] | (() => string[])
    env?: Record<string, string | undefined>
    fetch?: (input: string, init?: any) => Promise<{ ok: boolean, status: number, json(): Promise<any> }>
    now?: () => number
}

// a readable name before the catalog answers, never a raw provider id
export const human = (id: string) => {
    const words = id.split("/").at(-1)!.split(/[-_]+/).filter(Boolean)
    return words.map((word, i) => i ? word : word.charAt(0).toUpperCase() + word.slice(1)).join(" ")
}

const tokens = (id: string) => id.split("/").at(-1)!.split(/[-_]+/).filter(Boolean)
// two models can share a display name, such as snapshots of one model: add the shortest tail that tells them apart
export function distinct<T extends { id: string, name: string }>(entries: T[]) {
    const out = new Map<number, string>()
    const byName = new Map<string, number[]>()
    entries.forEach((entry, i) => byName.set(entry.name, [...byName.get(entry.name) ?? [], i]))
    for (const indexes of byName.values()) {
        if (indexes.length < 2) continue
        const parts = indexes.map(i => tokens(entries[i]!.id))
        const common = (parts[0] ?? []).findIndex((token, at) => parts.some(part => part[at] !== token))
        const cut = common < 0 ? Math.min(...parts.map(part => part.length)) : common
        const extra = parts.map(part => part.slice(cut))
        for (const i of indexes) {
            const tail = extra[indexes.indexOf(i)]!
            if (!tail.length) continue
            for (let size = 1; size <= tail.length; size++) {
                const suffix = tail.slice(-size).join(" ")
                if (extra.every((other, at) => other === tail || other.slice(-size).join(" ") !== suffix)) {
                    out.set(i, `${entries[i]!.name} ${suffix}`)
                    break
                }
            }
        }
    }
    return entries.map((entry, i) => ({ ...entry, name: out.get(i) ?? entry.name }))
}

export class Models {
    private names: Record<string, string> = {}
    private at = 0
    private fetching?: Promise<void>
    private home: string
    private listIds: () => string[]
    private env: Record<string, string | undefined>
    private get: NonNullable<Options["fetch"]>
    private now: () => number
    private file: string

    constructor(options: Options = {}) {
        this.home = options.home ?? homedir()
        const ids = options.ids
        this.listIds = typeof ids === "function" ? ids : () => ids ?? []
        this.env = options.env ?? process.env
        this.get = options.fetch ?? ((input, init) => fetch(input, init))
        this.now = options.now ?? (() => Date.now())
        this.file = join(this.home, ".osm", "models.json")
        try {
            const stored = JSON.parse(readFileSync(this.file, "utf8").replace(/^\uFEFF/, ""))
            if (stored?.names && typeof stored.names === "object")
                for (const [id, name] of Object.entries(stored.names)) if (typeof name === "string") this.names[id] = name
            if (typeof stored?.at === "number") this.at = stored.at
        } catch {}
    }

    private key() { return !!readKey(this.home, this.env) }

    groups(): { groups: ModelGroup[] } {
        const groups = new Map<string, { id: string, spec: string, name: string }[]>()
        for (const spec of this.listIds()) {
            const vercel = spec.startsWith(VERCEL)
            // opencode cannot run these without the key either
            if (vercel && !this.key()) continue
            const id = vercel ? spec.slice(VERCEL.length) : spec
            const group = vercel ? "token pass" : spec.split("/")[0]!
            groups.set(group, [...groups.get(group) ?? [], { id, spec, name: vercel && this.names[id] || human(id) }])
        }
        if (groups.has("token pass") && this.now() - this.at > DAY) void this.refresh()
        return { groups: [...groups].map(([name, entries]) => ({ name, models: distinct(entries).map(({ spec, name }) => ({ spec, name })) })) }
    }

    async refresh(): Promise<void> {
        if (this.fetching) return this.fetching
        this.fetching = (async () => {
            try {
                const response = await this.get(CATALOG, { signal: AbortSignal.timeout(10_000) })
                if (!response.ok) return
                const body = await response.json()
                const list = Array.isArray(body?.data) ? body.data : Array.isArray(body) ? body : []
                const names: Record<string, string> = {}
                for (const entry of list) if (typeof entry?.id === "string" && typeof entry?.name === "string") names[entry.id] = entry.name
                if (!Object.keys(names).length) return
                this.names = names
                this.at = this.now()
                await mkdir(dirname(this.file), { recursive: true })
                await atomicWrite(this.file, JSON.stringify({ at: this.at, names }))
            } catch {}
            finally { this.fetching = undefined }
        })()
        return this.fetching
    }
}
