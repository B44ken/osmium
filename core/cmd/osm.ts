#!/usr/bin/env bun
// the one way in: the commands, and the parts of osmium that run as processes of their own
import { always, connect, open, start, stop } from '../server/open'

const help = `osmium\n  osm term\n  osm edit PATH...\n  osm web URL|PATH (including step, stp, glb)\n  osm agent\n  osm quit\n  osm server always [on|off]\n  osm remote [on|off|token]\n  osm remote password\n  osm remote name NAME\n  osm remote devices [rm N]\n  osm connect TARGET [--port PORT]\n  osm opencode ARGS... (the one agents use, such as: osm opencode auth login)`

const [sub, ...rest] = process.argv.slice(2)
const [action, ...options] = rest

// `remote connect` is `osm connect` now: the old words get the help, like any others
if (sub === 'remote' && action !== 'connect') {
  const { runCli } = await import('../server/remote/cli')
  process.exit(await runCli(rest))
}
// not in the help: the app runs it to bring the server up
if (sub === 'start') await start(), process.exit(0)
if (sub === 'quit') await stop(), process.exit(0)
if (sub === 'server' && action === 'always') {
  try { console.log(always(options[0]) ? 'always on' : 'always off') }
  catch (error) { console.log(String((error as Error).message ?? error)); process.exit(1) }
  process.exit(0)
}
if (sub === 'opencode') {
  const { program } = await import('../server/programs')
  try { process.exit(await Bun.spawn([await program('opencode', console.log), ...rest], { stdio: ['inherit', 'inherit', 'inherit'] }).exited) }
  catch (error) { console.log(String((error as Error).message ?? error)); process.exit(1) }
}
if (sub === 'connect') {
  let target = '', sshPort: number | undefined
  for (let i = 0; i < rest.length; i++) {
    const part = rest[i]!
    if (part === '--port') sshPort = Number(rest[++i])
    else if (part.startsWith('--port=')) sshPort = Number(part.slice('--port='.length))
    else if (!target) target = part
  }
  if (!target) { console.log('osm connect TARGET [--port PORT]'); process.exit(1) }
  try { await connect(target, { port: sshPort ?? 7222 }) }
  catch (error) { console.log(String((error as Error).message ?? error)); process.exit(1) }
  process.exit(0)
}

// not in the help either: what osmium starts by itself. each runs until it is done
const parts: Record<string, () => Promise<unknown>> = {
  daemon: () => import('../server/daemon').then(({ daemon }) => daemon()),
  serve: () => import('../server/server'),
}
if (sub && Object.hasOwn(parts, sub)) await parts[sub]!()
else {
  if (sub && ['term', 'edit', 'web', 'agent'].includes(sub)) await open(sub, rest)
  else console.log(help)
  process.exit(0)
}
