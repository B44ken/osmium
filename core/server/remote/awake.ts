// keeps the computer from sleeping while remote is on. the screen may still turn off.
import { dlopen, FFIType } from 'bun:ffi'

export const ES_SYSTEM_REQUIRED = 0x00000001
export const ES_DISPLAY_REQUIRED = 0x00000002
export const ES_CONTINUOUS = 0x80000000

let cached: ((flags: number) => number) | null | undefined

function kernel32() {
    if (cached !== undefined) return cached
    try {
        const lib = dlopen('kernel32.dll', { SetThreadExecutionState: { args: [FFIType.u32], returns: FFIType.u32 } })
        cached = flags => Number(lib.symbols.SetThreadExecutionState(flags))
    } catch { cached = null }
    return cached
}

export function setThreadExecutionState(flags: number): number {
    const call = kernel32()
    if (!call) return 0
    try { return call(flags) } catch { return 0 }
}

export function preventSleep(options: { platform?: string; set?: (flags: number) => number } = {}) {
    const platform = options.platform ?? process.platform
    if (platform === 'darwin') {
        const proc = Bun.spawn(['caffeinate', '-i', '-w', String(process.pid)], { stdin: 'ignore', stdout: 'ignore', stderr: 'ignore' })
        proc.unref()
        return () => proc.kill()
    }
    if (platform === 'linux') {
        if (!Bun.which('systemd-inhibit')) return () => {}
        // logind holds sleep off for as long as tail watches this server
        const proc = Bun.spawn(['systemd-inhibit', '--what=idle:sleep', '--who=osmium', '--why=remote is on', 'tail', `--pid=${process.pid}`, '-f', '/dev/null'], { stdin: 'ignore', stdout: 'ignore', stderr: 'ignore' })
        proc.unref()
        return () => proc.kill()
    }
    if (platform !== 'win32') return () => {}
    const set = options.set ?? setThreadExecutionState
    let active = true
    try { set(ES_CONTINUOUS | ES_SYSTEM_REQUIRED) } catch { active = false }
    return () => {
        if (!active) return
        active = false
        try { set(ES_CONTINUOUS) } catch {}
    }
}
