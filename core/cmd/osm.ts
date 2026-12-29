#!/usr/bin/env bun
// the one way in: the commands, and the parts of osmium that run as processes of their own
import { always, close, open, restart, start, stop } from '../server/open'

const help = `osmium\n  osm term\n  osm edit PATH...\n  osm web PATH (html, md, pictures, pdf, text, step, stp, stl, glb)\n  osm web URL (in your browser)\n  osm agent\n  osm restart\n  osm quit\n  osm server always [on|off]\n  osm remote [on|off|register|connect]\n  osm opencode ARGS... (the one agents use, such as: osm opencode auth login)`

const [sub, ...rest] = process.argv.slice(2)
const [action, ...options] = rest

if (sub === 'remote') {
  const { runCli } = await import('../server/remote/cli')
  process.exit(await runCli(rest))
}
// not in the help: the app runs these, to bring the server up and when its window closes
if (sub === 'start') await start(), process.exit(0)
if (sub === 'close') await close(), process.exit(0)
if (sub === 'restart') {
  try { await restart(); process.exit(0) }
  catch (error) { console.log(String((error as Error).message ?? error)); process.exit(1) }
}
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

// not in the help either: what osmium starts by itself. each runs until it is done
const parts: Record<string, () => Promise<unknown>> = {
  daemon: () => import('../server/daemon').then(({ daemon }) => daemon()),
  serve: () => import('../server/server'),
}
if (sub && Object.hasOwn(parts, sub)) await parts[sub]!()
else {
  if (sub && ['term', 'edit', 'web', 'agent'].includes(sub)) {
    try { await open(sub, rest) }
    catch (error) { console.log(String((error as Error).message ?? error)); process.exit(1) }
  }
  else console.log(help)
  process.exit(0)
}
