// the agents and language servers. they are too big to come with osmium, so each is, in this order: in the source's
// node_modules, the user's own, or downloaded from npm on first use. opencode takes the user's own first
import { existsSync } from 'node:fs'
import { mkdir, readdir, rename, rm } from 'node:fs/promises'
import { homedir } from 'node:os'
import { join } from 'node:path'
import claude from '@agentclientprotocol/claude-agent-acp/package.json'
import codex from '@agentclientprotocol/codex-acp/package.json'
import { bun, root } from '../paths'

// ponytail: every x64 gets opencode's baseline build, which also runs without avx2
function opencodeBuild() {
    const musl = process.platform === 'linux' && !(process.report.getReport() as { header: { glibcVersionRuntime?: string } }).header.glibcVersionRuntime
    return `${process.platform === 'win32' ? 'windows' : process.platform}-${process.arch}${process.arch === 'x64' ? '-baseline' : ''}${musl ? '-musl' : ''}`
}

// file is a pattern inside node_modules. least says which of the user's own will do
const programs: Record<string, { packages: string[], file: string, least?: string, first?: boolean }> = {
    claude: { packages: ['@anthropic-ai/claude-agent-sdk'], file: '@anthropic-ai/claude-agent-sdk-*/claude{,.exe}', least: `>=${claude.minimumClaudeCodeVersion}` },
    codex: { packages: ['@openai/codex'], file: '@openai/codex-*/vendor/*/bin/codex{,.exe}', least: `>=${codex.minimumCodexVersion}` },
    // opencode 2's npm package only picks a build in a postinstall script, so this takes the build's own package
    opencode: { packages: ['@opencode/cli'], file: `@opencode/cli-${opencodeBuild()}/bin/opencode{,.exe}`, least: '^2.0.0', first: true },
    'typescript-language-server': { packages: ['typescript-language-server', 'typescript'], file: 'typescript-language-server/lib/cli.mjs' },
    pyright: { packages: ['pyright'], file: 'pyright/langserver.index.js' },
    'yaml-language-server': { packages: ['yaml-language-server'], file: 'yaml-language-server/bin/yaml-language-server' },
}

const find = async (modules: string, file: string) => {
    if (existsSync(modules)) for await (const path of new Bun.Glob(file).scan({ cwd: modules, absolute: true, dot: true })) return path
}
const versionOf = async (command: string) => {
    const proc = Bun.spawn([command, '--version'], { stdin: 'ignore', stdout: 'pipe', stderr: 'ignore', windowsHide: true, timeout: 10_000 })
    return /\d+\.\d+\.\d+/.exec(await new Response(proc.stdout).text())?.[0] ?? ''
}

// bun installs it with osmium's own lockfile, which fixes the versions and has the checksum of every file it downloads
async function download(name: string, folder: string, lock: string) {
    const { packages, file } = programs[name]!, all = join(folder, '..'), temporary = `${folder}.${crypto.randomUUID()}`
    await mkdir(temporary, { recursive: true })
    try {
        await Bun.write(join(temporary, 'package.json'), JSON.stringify({ dependencies: Object.fromEntries(packages.map(name => [name, '*'])) }))
        await Bun.write(join(temporary, 'bun.lock'), lock)
        const { command, env } = bun('install', '--linker', 'hoisted', '--backend', 'hardlink', '--cache-dir', join(temporary, 'cache'))
        const proc = Bun.spawn(command, { cwd: temporary, env: { ...process.env, ...env }, stdin: 'ignore', stdout: 'ignore', stderr: 'pipe', windowsHide: true })
        const [errors, code] = await Promise.all([new Response(proc.stderr).text(), proc.exited])
        if (code || !await find(join(temporary, 'node_modules'), file)) throw new Error(`could not download ${name}: ${errors.trim() || `exit ${code}`}`)
        await rm(join(temporary, 'cache'), { recursive: true, force: true })
        await rename(temporary, folder)
    } catch (error) { await rm(temporary, { recursive: true, force: true }); throw error }
    // versions before this one, and downloads that were cut off
    for (const other of await readdir(all)) if (other.startsWith(`${name}@`) && join(all, other) !== folder) await rm(join(all, other), { recursive: true, force: true }).catch(() => {})
}
const downloads = new Map<string, Promise<void>>()

// the path of one, after a download if it takes one. say hears about that
export async function program(name: string, say: (text: string) => void = () => {}) {
    const { packages, file, least, first } = programs[name]!
    const beside = await find(join(root, 'node_modules'), file)
    if (beside && !first) return beside
    const mine = least && Bun.which(name), version = mine ? await versionOf(mine) : ''
    if (mine && Bun.semver.satisfies(version, least)) return mine
    if (beside) return beside
    const lock = await Bun.file(join(root, 'bun.lock')).text()
    const pinned = lock.split(`"${packages[0]}": ["${packages[0]}@`)[1]!.split('"')[0]!
    const folder = join(homedir(), '.osm/programs', `${name}@${pinned}`), modules = join(folder, 'node_modules')
    const have = await find(modules, file)
    if (have) return have
    say(`${mine ? `your ${name} is ${version || 'unknown'} and osmium needs ${least}. ` : ''}downloading ${name} ${pinned}, only this once…`)
    if (!downloads.has(name)) downloads.set(name, download(name, folder, lock).finally(() => downloads.delete(name)))
    await downloads.get(name)
    say(`downloaded ${name} ${pinned}`)
    return (await find(modules, file))!
}
