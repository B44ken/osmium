// the limits in osm.yaml: each is a command that prints how much of it is used, run every few minutes while a page is open
import { homedir } from 'node:os'
import { load } from '../config'
import type { UsageValues } from '../types'
import { environment, shellRun } from './terminals'

const EVERY = 5 * 60_000, LIMIT = 20_000, windows = process.platform === 'win32'
type Value = UsageValues[string]
type Proc = ReturnType<typeof Bun.spawn>

// as people write it: `Dec 28 at 1:10am`, `Dec 30 at 3am`, or `3am` for the next one, on this computer's clock
function said(at: string) {
    const [, day, hour, minute, half] = /^(?:([a-z]{3,9} \d{1,2})(?: at|,)? )?(\d{1,2})(?::(\d\d))? ?([ap]m)$/i.exec(at) ?? []
    if (!hour) return NaN
    const now = new Date(), date = new Date(`${day ?? now.toDateString().slice(4, 10)} ${now.getFullYear()} ${hour}:${minute ?? '00'} ${half}`)
    if (!day && +date <= +now) date.setDate(date.getDate() + 1)
    if (day && +now - +date > 180 * 86_400_000) date.setFullYear(date.getFullYear() + 1)
    return +date
}

// the last line, as a shell's own startup may print too: `42`, `42 RESETS` (a date, or epoch seconds or ms), or words with `42%` and `resets RESETS` in them
export function parse(printed: string): Value | undefined {
    const line = printed.trimEnd().split('\n').at(-1)!.trim()
    const [, used, at] = /^(-?[\d.]+(?:e-?\d+)?)%?(?:\s+(\d\S*))?$/i.exec(line) ?? /(?:^|\s)([\d.]+)%(?:.*\bresets ([^(]+))?/i.exec(line) ?? []
    const percent = Number(used || NaN), epoch = Number(at)
    const resets = !at ? undefined : epoch ? epoch < 1e11 ? epoch * 1000 : epoch : /^\d{4}-/.test(at) ? Date.parse(at.trim()) : said(at.trim())
    if (Number.isNaN(percent) || Number.isNaN(resets)) return
    return { percent: Math.min(100, Math.max(0, percent)), ...(resets && { resets }) }
}

// an interactive shell may give each job a group of its own, so the group alone would miss some
function end(proc: Proc) {
    if (windows) return void Bun.spawnSync(['taskkill', '/T', '/F', '/PID', String(proc.pid)])
    const pids = [proc.pid]
    try {
        const rows = Bun.spawnSync(['ps', '-A', '-o', 'pid=,ppid=']).stdout.toString().split('\n').map(row => row.trim().split(/\s+/).map(Number))
        for (const pid of pids) pids.push(...rows.filter(row => row[1] === pid).map(row => row[0]!))
    } catch {}
    for (const pid of [-proc.pid, ...pids]) try { process.kill(pid, 'SIGKILL') } catch {}
}

export function watchUsage(watched: () => boolean, tell: (usage: UsageValues) => void) {
    // by command, so a changed one starts over
    const known = new Map<string, { at: number; value?: Value; proc?: Proc }>()
    let limits: [label: string, command: string][] = [], sent = '{}'
    const reset = (value?: Value) => !!value?.resets && value.resets <= Date.now()
    const values = (): UsageValues => Object.fromEntries(limits.flatMap(([label, command]) => {
        const value = known.get(command)?.value
        return value && !reset(value) ? [[label, value]] : []
    }))
    const publish = () => {
        const now = values(), text = JSON.stringify(now)
        if (text !== sent) { sent = text; tell(now) }
    }
    const run = async (label: string, command: string) => {
        const limit = { ...known.get(command), at: Date.now() }
        known.set(command, limit)
        let wrong = ''
        try {
            const proc = limit.proc = Bun.spawn(shellRun(command), { cwd: homedir(), env: { ...environment(), TERM: 'dumb' }, detached: !windows, windowsHide: true,
                stdin: 'ignore', stdout: 'pipe', stderr: 'ignore', maxBuffer: 1 << 16, killSignal: 'SIGKILL' })
            const done = await Promise.race([Promise.all([new Response(proc.stdout).text(), proc.exited]), Bun.sleep(LIMIT)])
            const value = done?.[1] === 0 ? parse(done[0]) : undefined
            if (value) limit.value = value
            else wrong = !done ? 'took too long' : done[1] ? `ended with ${done[1]}` : 'printed no percentage'
            if (!done) end(proc)
        } catch { wrong = 'could not start' }
        limit.proc = undefined
        // never what it printed, which may hold a secret
        if (wrong) console.error(`usage: ${label}: the command ${wrong}`)
        publish()
    }
    const check = () => {
        if (!watched()) return
        try { limits = Object.entries(load().usage ?? {}).filter(([, command]) => typeof command === 'string') } catch {}   // half edited
        for (const [label, command] of limits) {
            const last = known.get(command)
            // a limit that was just reset is asked about at once, but one whose reset was already past has to wait
            if (!last || !last.proc && (Date.now() - last.at >= EVERY || reset(last.value) && last.value!.resets! > last.at)) void run(label, command)
        }
        publish()
    }
    const timer = setInterval(check, 30_000)
    return { values, check, stop() { clearInterval(timer); for (const { proc } of known.values()) if (proc) end(proc) } }
}
