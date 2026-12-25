// keeps server.ts alive: a clean exit ends the supervisor, a crash is tried again after a growing wait
import { mkdirSync, readFileSync, unlinkSync, writeFileSync } from 'node:fs'
import { homedir } from 'node:os'
import { dirname, join } from 'node:path'

const server = join(import.meta.dir, 'server.ts')
const MIN = 1000, MAX = 60_000, UP = 60_000

export async function supervise(script = server, { env = process.env, sleep = Bun.sleep, onServer = (_: ReturnType<typeof Bun.spawn>) => {}, stdout = 'inherit' as any, stderr = 'inherit' as any } = {}): Promise<number> {
    let delay = MIN
    for (;;) {
        const started = Date.now()
        const proc = Bun.spawn([process.execPath, script], { cwd: homedir(), env, stdin: 'ignore', stdout, stderr })
        onServer(proc)
        // a signal to the supervisor goes to the server, which stops cleanly and ends us too
        let ending = false
        const forward = () => { ending = true; proc.kill() }
        process.on('SIGINT', forward); process.on('SIGTERM', forward)
        const code = await proc.exited
        process.off('SIGINT', forward); process.off('SIGTERM', forward)
        if (code === 0 || ending) return 0
        // a long healthy run starts over at one second
        if (Date.now() - started >= UP) delay = MIN
        await sleep(delay)
        delay = Math.min(MAX, delay * 2)
    }
}

// one supervisor per server port and profile, so a second spawn is a no-op
function lock(port: number) {
    const file = join(homedir(), '.osm', port === 7222 ? 'daemon.lock' : `daemon-${port}.lock`)
    const alive = (pid: number) => { try { process.kill(pid, 0); return true } catch { return false } }
    mkdirSync(dirname(file), { recursive: true })
    for (let tries = 0; tries < 2; tries++) {
        try { writeFileSync(file, String(process.pid), { flag: 'wx' }); return file }
        catch (error) {
            if ((error as NodeJS.ErrnoException).code !== 'EEXIST') throw error
            const pid = Number(readFileSync(file, 'utf8')) || 0
            if (pid !== process.pid && pid && alive(pid)) return
            try { unlinkSync(file) } catch {}
        }
    }
    return
}

if (import.meta.main) {
    const held = lock(Number(process.env.OSM_PORT) || 7222)
    if (!held) process.exit(0)
    let code = 0
    try { code = await supervise() }
    finally { try { if (readFileSync(held, 'utf8') === String(process.pid)) unlinkSync(held) } catch {} }
    process.exit(code)
}
