// where osmium's own files are, and how to run it again: from this source folder, or as the one compiled file that
// build.ts makes. nothing else asks which of the two it is
import { readdirSync, realpathSync, statSync } from 'node:fs'
import { homedir } from 'node:os'
import { dirname, join, resolve } from 'node:path'

const compiled = Bun.isStandaloneExecutable
const self = realpathSync(process.execPath)
// build.ts puts what is read from here at the same places inside the compiled file
export const root = compiled ? dirname(Bun.main) : resolve(import.meta.dir, '..')
// the command that runs osmium with these arguments. a project's .env is for the project, not for an agent working in it
export const osm = (...args: string[]) => compiled ? [self, ...args] : [self, '--no-env-file', join(root, 'core/cmd/osm.ts'), ...args]
// the command that runs a script or `install`, as bun: the compiled file can be that too
export const bun = (...args: string[]) => ({ command: [self, ...args], env: { BUN_BE_BUN: '1' } })
// the folder to put on PATH for `osm`
export const bin = compiled ? dirname(self) : root
export const log = join(homedir(), '.osm/log.txt')
// the native window, and from source what builds it. the compiled file comes with its window: on a mac it is inside the app
const [window, script, runner]: [string, string, string[]] = process.platform === 'darwin' ? ['', 'platform/mac/mkapp', ['sh']]
    : process.platform === 'win32' ? ['Osmium.exe', 'platform/win/build.ps1', ['powershell.exe', '-NoProfile', '-ExecutionPolicy', 'Bypass', '-File']]
    : ['osmium', 'platform/linux/build.sh', ['sh']]
const inside = compiled && resolve(self, '../../..').endsWith('.app')
export const app = !window ? inside ? resolve(self, '../../..') : join(homedir(), 'Applications/Osmium.app')
    : compiled ? join(bin, window) : join(root, dirname(script), 'build', window)
export const buildApp = compiled ? undefined : [...runner, join(root, script)]

export const mtime = (path: string) => { try { return statSync(path).mtimeMs } catch { return 0 } }
const latest = (dir: string): number => Math.max(0, ...readdirSync(dir, { withFileTypes: true })
    .map(entry => entry.isDirectory() ? latest(join(dir, entry.name)) : mtime(join(dir, entry.name))))
// when osmium's code last changed: a server older than this is running old code
export const changed = () => compiled ? mtime(self) : Math.max(latest(join(root, 'core')), mtime(join(root, 'package.json')), mtime(join(root, 'bun.lock')))

// the window's source is newer than the window
export const appChanged = () => {
    if (compiled) return false
    const folder = join(root, dirname(script)), built = mtime(window ? app : join(app, 'Contents/MacOS/Osmium'))
    return readdirSync(folder, { withFileTypes: true }).some(entry => entry.isFile() && !entry.name.startsWith('.') && mtime(join(folder, entry.name)) > built)
}

// a client for the browser. build.ts keeps what this returns inside the compiled file, beside where its source would be
export async function bundle(entry: string) {
    const built = (type: string) => join(root, entry.replace(/\.ts$/, `.${type}`))
    if (compiled) return { js: await Bun.file(built('js')).text(), css: await Bun.file(built('css')).text() }
    const { outputs } = await Bun.build({ entrypoints: [join(root, entry)], target: 'browser' })
    const text = async (type: string) => await outputs.find(file => file.path.endsWith(type))?.text() ?? ''
    return { js: await text('.js'), css: await text('.css') }
}
