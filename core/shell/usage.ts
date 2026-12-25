// the latest claude and vercel usage the server knows, saved for the sidebar and pushed to every page
import { readFileSync } from 'node:fs'
import { mkdir } from 'node:fs/promises'
import { homedir } from 'node:os'
import { dirname, join } from 'node:path'
import { atomicWrite } from '../agent/web/chats'

export type UsageValue = { percent: number, resets: number, at: number }
export type UsageValues = { claude?: UsageValue, vercel?: UsageValue }
type Provider = keyof UsageValues
const providers: Provider[] = ['claude', 'vercel']
const VERCEL = 'https://ai-gateway.vercel.sh/v1/credits'
const FIVE_MINUTES = 5 * 60_000

const number = (value: unknown) => {
    if (typeof value === 'number') return Number.isFinite(value) ? value : null
    if (typeof value !== 'string' || !value.trim()) return null
    const n = Number(value)
    return Number.isFinite(n) ? n : null
}

// opencode's config is jsonc: keep strings intact while dropping comments and trailing commas
export const stripJsonc = (text: string) => {
    let out = '', quoted = false, escaped = false
    for (let i = 0; i < text.length; i++) {
        const c = text[i]!, next = text[i + 1]
        if (quoted) {
            out += c
            if (escaped) escaped = false
            else if (c === '\\') escaped = true
            else if (c === '"') quoted = false
        } else if (c === '"') { quoted = true; out += c }
        else if (c === '/' && next === '/') { while (i < text.length && text[i] !== '\n') i++; out += '\n' }
        else if (c === '/' && next === '*') { i += 2; while (i < text.length && !(text[i] === '*' && text[i + 1] === '/')) i++; i++ }
        else out += c
    }
    return out.replace(/("(?:\\.|[^"\\])*")|,(\s*[}\]])/g, (_, str, close) => str ?? close)
}

// read afresh every time so a changed key or environment takes effect without a restart
export function readKey(home: string, env: Record<string, string | undefined> = process.env) {
    try {
        const config = JSON.parse(stripJsonc(readFileSync(join(home, '.config/opencode/opencode.jsonc'), 'utf8').replace(/^\uFEFF/, '')))
        const key = config?.provider?.vercel?.options?.apiKey
        if (typeof key === 'string' && key.trim()) return key.trim()
    } catch {}
    const fallback = env.AI_GATEWAY_API_KEY
    return typeof fallback === 'string' && fallback.trim() ? fallback.trim() : undefined
}

// null means no bar, undefined means keep what was there: vercel could not read its remaining pass credit
export const parseCredits = (body: any): { percent: number, resets: number } | null | undefined => {
    const pass = body?.token_pass
    if (!pass) return null
    if (pass.remaining == null) return undefined
    const granted = number(pass.granted), remaining = number(pass.remaining)
    if (granted === null || remaining === null || granted <= 0) return null
    const resets = typeof pass.resets_at === 'string' ? Date.parse(pass.resets_at) : NaN
    if (!Number.isFinite(resets)) return null
    return { percent: (granted - remaining) / granted * 100, resets }
}

export type Options = {
    home?: string
    env?: Record<string, string | undefined>
    fetch?: (input: string, init?: any) => Promise<{ ok: boolean, status: number, json(): Promise<any> }>
    now?: () => number
    pages?: () => number
    send?: (message: { usage: UsageValues }) => void
    every?: number
}

export class Usage {
    private values: UsageValues = {}
    private home: string
    private env: Record<string, string | undefined>
    private get: NonNullable<Options['fetch']>
    private now: () => number
    private pages: () => number
    private send?: (message: { usage: UsageValues }) => void
    private every: number
    private file: string
    private saving = Promise.resolve()
    private timer?: ReturnType<typeof setInterval>
    private lastVercel = 0
    private fetching?: Promise<void>
    private stopped = false

    constructor(options: Options = {}) {
        this.home = options.home ?? homedir()
        this.env = options.env ?? process.env
        this.get = options.fetch ?? ((input, init) => fetch(input, init))
        this.now = options.now ?? (() => Date.now())
        this.pages = options.pages ?? (() => 0)
        this.send = options.send
        this.every = options.every ?? FIVE_MINUTES
        this.file = join(this.home, '.osm', 'usage.json')
        try {
            const stored = JSON.parse(readFileSync(this.file, 'utf8').replace(/^\uFEFF/, ''))
            for (const provider of providers) {
                const value = stored?.[provider]
                if (value && Number.isFinite(value.percent) && Number.isFinite(value.resets) && Number.isFinite(value.at))
                    this.values[provider] = { percent: value.percent, resets: value.resets, at: value.at }
            }
        } catch {}
    }

    // only what has not reset yet ever leaves the server
    snapshot(now = this.now()): UsageValues {
        const out: UsageValues = {}
        for (const provider of providers) {
            const value = this.values[provider]
            if (value && value.resets > now) out[provider] = { ...value }
        }
        return out
    }

    connect(ws: { send(data: string): void }) { ws.send(JSON.stringify({ usage: this.snapshot() })) }

    record(provider: Provider, percent: number, resets: number) {
        if (!Number.isFinite(percent) || !Number.isFinite(resets)) return
        const before = this.values[provider]
        this.values[provider] = { percent, resets, at: this.now() }
        if (!before || before.percent !== percent || before.resets !== resets) this.publish()
        this.write()
    }

    private clear(provider: Provider) {
        if (!this.values[provider]) return
        delete this.values[provider]
        this.publish()
        this.write()
    }

    private publish() { this.send?.({ usage: this.snapshot() }) }

    private write() {
        const text = JSON.stringify(this.values)
        this.saving = this.saving.then(async () => {
            await mkdir(dirname(this.file), { recursive: true })
            await atomicWrite(this.file, text)
        }).catch(() => {})
    }

    flush() { return this.saving }

    start() {
        if (this.timer) return
        this.stopped = false
        this.timer = setInterval(() => { if (this.pages() > 0) void this.refreshVercel() }, this.every)
        this.timer.unref?.()
        void this.refreshVercel()
    }

    stop() { this.stopped = true; clearInterval(this.timer); this.timer = undefined }

    // a turn ending can ask sooner, but no more often than every 30 seconds
    turn() { void this.refreshVercel(false) }

    async refreshVercel(force = true): Promise<void> {
        if (this.stopped) return
        const now = this.now()
        if (!force && now - this.lastVercel < 30_000) return
        if (this.fetching) return this.fetching
        this.lastVercel = now
        const key = readKey(this.home, this.env)
        if (!key) { this.clear('vercel'); return }
        this.fetching = (async () => {
            try {
                const response = await this.get(VERCEL, { headers: { Authorization: `Bearer ${key}` }, signal: AbortSignal.timeout(10_000) })
                if (!response.ok) return
                const parsed = parseCredits(await response.json())
                if (parsed === null) this.clear('vercel')
                else if (parsed) this.record('vercel', parsed.percent, parsed.resets)
            } catch {}
            finally { this.fetching = undefined }
        })()
        return this.fetching
    }
}
