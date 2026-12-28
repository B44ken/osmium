#!/usr/bin/env bun
import { always, connect, open, start, stop } from '../server/open'

const help = `osmium\n  osm term\n  osm edit PATH...\n  osm web URL|PATH (including step, stp, glb)\n  osm agent\n  osm quit\n  osm server always [on|off]\n  osm remote [on|off|token]\n  osm remote password\n  osm remote name NAME\n  osm remote devices [rm N]\n  osm connect TARGET [--port PORT]`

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
if (!sub || !['term', 'edit', 'web', 'agent'].includes(sub)) console.log(help), process.exit(0)

await open(sub, rest)
process.exit(0)
