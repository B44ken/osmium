// the latest claude usage the server knows, saved for the sidebar and pushed to every page
import { readFileSync } from 'node:fs'
import { mkdir } from 'node:fs/promises'
import { homedir } from 'node:os'
import { dirname, join } from 'node:path'
import type { ShellMessage, UsageValues } from '../types'
import { atomicWrite } from './files'

type Provider = keyof UsageValues
const providers: Provider[] = ['claude']

export type Options = {
    home?: string
    now?: () => number
    send?: (message: { usage: UsageValues }) => void
}

export class Usage {
    private values: UsageValues = {}
    private now: () => number
    private send?: (message: { usage: UsageValues }) => void
    private file: string
    private saving = Promise.resolve()

    constructor(options: Options = {}) {
        this.now = options.now ?? (() => Date.now())
        this.send = options.send
        this.file = join(options.home ?? homedir(), '.osm', 'usage.json')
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

    connect(ws: { send(data: string): void }) { ws.send(JSON.stringify({ usage: this.snapshot() } satisfies ShellMessage)) }

    record(provider: Provider, percent: number, resets: number) {
        if (!Number.isFinite(percent) || !Number.isFinite(resets)) return
        const before = this.values[provider]
        this.values[provider] = { percent, resets, at: this.now() }
        if (!before || before.percent !== percent || before.resets !== resets) this.publish()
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
}
