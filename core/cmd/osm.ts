#!/usr/bin/env bun
import { $, file, sleep, spawn, FileSink } from "bun"
import { resolve } from "path"
import { closeSync, openSync } from "node:fs"
import { modelURL } from '../web/model'
import config from '../config'

const base = `${import.meta.dir}/../../`
const help = `osmium\n  osm term\n  osm edit PATH...\n  osm web URL|PATH (including step, stp, glb)\n  osm agent\n  osm server stop\n  osm server always [on|off]\n  osm remote [on|off|token]\n  osm remote password\n  osm remote devices [rm N]\n  osm remote connect TARGET [--port PORT]`

const types = ["term", "edit", "web", "agent", ...(process.platform === 'win32' ? [] : ["serve"])]
const [sub, ...rest] = process.argv.slice(2)
const [action, ...options] = rest
const arg = rest[0]

if (sub === 'remote' && action !== 'connect') {
  const { runCli } = await import('../remote/cli')
  process.exit(await runCli(rest))
}
// not in the help: Osmium.exe runs it to bring the server up
if (process.platform === 'win32' && sub === 'start') await (await import('../shell/open')).start(), process.exit(0)
if (process.platform === 'win32' && sub === 'server' && action === 'stop') await (await import('../shell/open')).stop(), process.exit(0)
if (process.platform === 'win32' && sub === 'server' && action === 'always') {
  try { console.log((await import('../shell/open')).always(options[0]) ? 'always on' : 'always off') }
  catch (error) { console.log(String((error as Error).message ?? error)); process.exit(1) }
  process.exit(0)
}
if (process.platform === 'win32' && sub === 'remote' && action === 'connect') {
  let target = '', sshPort: number | undefined
  for (let i = 0; i < options.length; i++) {
    const part = options[i]!
    if (part === '--port') sshPort = Number(options[++i])
    else if (part.startsWith('--port=')) sshPort = Number(part.slice('--port='.length))
    else if (!target) target = part
  }
  if (!target) { console.log('osm remote connect TARGET [--port PORT]'); process.exit(1) }
  try { await (await import('../shell/open')).connect(target, { port: sshPort ?? 7222 }) }
  catch (error) { console.log(String((error as Error).message ?? error)); process.exit(1) }
  process.exit(0)
}
if((!types.includes(sub))) console.log(help), process.exit(0)

const type = sub ?? "term"

// windows has no swift shell: everything runs in the one-page webview instead
if (process.platform === 'win32') {
  const { open } = await import('../shell/open')
  await open(type, arg)
  process.exit(0)
}

const establish = async (): Promise<boolean> => {
  if (!await file(`/tmp/osm.fifo`).exists())
    await $`mkfifo /tmp/osm.fifo`

  try { await $`pgrep -a Osmium`.quiet(); return false }
  catch {
    const app = `${process.env.HOME}/Applications/Osmium.app`
    // a failed rebuild (e.g. no metal compiler without Xcode) shouldn't block launching the installed app.
    await $`sh ${base}platform/mac/mkapp`.quiet().catch(async p => {
      if (!await file(`${app}/Contents/MacOS/Osmium`).exists()) { console.log(p.stdout.toString()); process.exit(1) }
      console.error('osm: rebuild failed, opening the installed app')
    })
    await $`open -a ${app}`
    await sleep(500)
    return true
  }
}

const ensureServer = async (port: number, script: string, hot = false) => {
  const up = async () => fetch(`http://127.0.0.1:${port}/`, { signal: AbortSignal.timeout(300) }).then(() => true, () => false)
  if (await up()) return
  // --hot: this server outlives the shell that spawned it, so without a watcher it would serve the
  // bundle it booted with forever. reloads in place, keeping open lsp sockets and the port.
  // servers outlive this terminal; inherited output becomes unusable when it closes.
  const log = openSync(`${base}log.txt`, 'a')
  spawn([process.execPath, ...(hot ? ['--hot'] : []), `${base}${script}`], { detached: true, stdin: 'ignore', stdout: log, stderr: log }).unref()
  closeSync(log)
  for (let i = 0; i < 50; i++) { if (await up()) return; await sleep(100) }
  console.error(`osm: ${script} did not come up on :${port}; see log.txt`)
  process.exit(1)
}

const send = (fs: FileSink, type: string, path: string) =>
  fs.write(JSON.stringify({ cmd: "new", type, path, id: crypto.randomUUID() }) + "\n")

const inject = async (type: string, path: string) => {
  const fs = file(`/tmp/osm.fifo`).writer()
  send(fs, type, path)
  await fs.end()
}

// not in the help: the app runs this itself before its first web terminal; it must not try to launch the app
if (type === 'serve') await ensureServer(7223, 'core/web/server.ts', true), process.exit(0)

const fresh = await establish()
if (type === 'edit') {
  await ensureServer(7223, 'core/web/server.ts', true)
  for (const path of rest.length ? rest : ['.']) await inject('edit', resolve(path))
}
else if (type === 'agent')
  await ensureServer(7224, 'core/agent/web/server.ts').then(() => inject('agent', process.cwd()))
else if (type === 'web') {
  const url = arg === undefined ? 'about:blank'
    : await file(arg).exists() ? Bun.pathToFileURL(resolve(arg)).href
    : (URL.parse(arg) ?? new URL(`https://${arg}`)).href
  const model = modelURL(url)
  if (model) await ensureServer(7223, 'core/web/server.ts', true)
  await inject('web', model ?? url)
}
else if (!(fresh && type == 'term')) {
  if (type === 'term' && config.term.engine === 'web') await ensureServer(7223, 'core/web/server.ts', true)
  await inject(type, process.cwd())
}

process.exit(0)
