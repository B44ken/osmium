// linux's part of open.ts: the window, and starting at login
import { execFileSync, spawnSync } from 'node:child_process'
import { existsSync, mkdirSync, rmSync, writeFileSync } from 'node:fs'
import { homedir } from 'node:os'
import { dirname, join, resolve } from 'node:path'
import { load } from '../config'
import type { ConnectWindow, Registry } from './open'

const root = resolve(import.meta.dir, '../..')

// the window of platform/linux, else a chromium's app window, else the default browser
export function openLinux(page: string, address?: string, keep = false): ConnectWindow | undefined {
    const { open, width, height } = load().window
    const run = (command: string[], wait = false) => {
        const proc = Bun.spawn(command, { detached: !wait, stdin: 'ignore', stdout: 'ignore', stderr: 'ignore' })
        if (wait) return { exited: proc.exited }
        proc.unref()
        return undefined
    }
    const say = () => void console.log(`open ${page} in a browser`)
    if (!process.env.DISPLAY && !process.env.WAYLAND_DISPLAY) return say()
    if (open !== 'browser') {
        const app = join(root, 'platform/linux/build/osmium')
        // says what to install when the libraries are missing
        if (!existsSync(app)) spawnSync('sh', [join(root, 'platform/linux/build.sh')], { stdio: 'inherit' })
        if (existsSync(app)) return run(address ? [app, '--url', address, String(width), String(height)] : [app], keep)
        const chromium = ['chromium', 'chromium-browser', 'google-chrome', 'google-chrome-stable', 'microsoft-edge', 'microsoft-edge-stable']
            .map(name => Bun.which(name)).find(Boolean)
        if (chromium) {
            // a snap may not write to hidden folders in the home
            const profile = chromium.startsWith('/snap/') ? join(homedir(), 'snap/chromium/common/osmium') : join(homedir(), '.osm/chromium')
            return run([chromium, `--app=${page}`, `--user-data-dir=${profile}`, `--window-size=${width},${height}`, '--no-first-run', '--no-default-browser-check'])
        }
    }
    return Bun.which('xdg-open') ? run(['xdg-open', page]) : say()
}

const unit = () => join(process.env.XDG_CONFIG_HOME || join(homedir(), '.config'), 'systemd/user/osmium.service')
const systemctl = (...args: string[]) => execFileSync('systemctl', ['--user', ...args], { stdio: ['ignore', 'pipe', 'pipe'] })

export const systemd: Registry = {
    get: () => existsSync(unit()) ? unit() : undefined,
    set() {
        const percent = (value: string) => value.replaceAll('%', '%%')
        const quote = (value: string) => `"${percent(value).replaceAll('\\', '\\\\').replaceAll('"', '\\"')}"`
        // on a desktop, wait for the session, which has the display that terminals pass on to what they run
        let target = 'default.target'
        try { systemctl('is-active', 'graphical-session.target'); target = 'graphical-session.target' } catch {}
        const log = percent(join(root, 'log.txt'))
        mkdirSync(dirname(unit()), { recursive: true })
        writeFileSync(unit(), `[Unit]
Description=osmium server${target === 'default.target' ? '' : `\nAfter=${target}`}

[Service]
ExecStart=${[process.execPath, join(root, 'core/server/daemon.ts')].map(arg => quote(arg).replaceAll('$', '$$$$')).join(' ')}
Environment=${quote(`PATH=${process.env.PATH ?? ''}`)}
StandardOutput=append:${log}
StandardError=append:${log}
# what was started in a terminal and meant to outlive it is left alone, as on a mac
KillMode=process

[Install]
WantedBy=${target}
`)
        try { systemctl('daemon-reload'); systemctl('reenable', 'osmium.service') }
        catch (error) { rmSync(unit(), { force: true }); throw error }
    },
    remove() {
        try { systemctl('disable', 'osmium.service') } catch {}
        rmSync(unit(), { force: true })
        try { systemctl('daemon-reload') } catch {}
    },
}
