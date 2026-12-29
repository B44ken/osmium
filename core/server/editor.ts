// the editor's page, its files and its language servers. part of core/server/server.ts.
import { spawn, ChildProcess } from "node:child_process"
import { StreamMessageReader, StreamMessageWriter } from "vscode-jsonrpc/node"
import { load } from '../config'
import { bun, bundle } from '../paths'
import { program } from './programs'

// keyed by lsp language id, which is what client.ts sends and what it puts in textDocument/didOpen
const tsls = 'typescript-language-server'
const servers: Record<string, string> = {
  typescript: tsls, typescriptreact: tsls, javascript: tsls, javascriptreact: tsls,
  python: 'pyright', c: 'clangd', cpp: 'clangd', yaml: 'yaml-language-server',
}

// what a file holds, in short. an editor says which version it has, to hear of a newer one and not to save over it
const versionOf = (bytes: Uint8Array) => Bun.hash(bytes).toString(36)

// rebuilt per request (~20ms) so a tab never opens a stale bundle
const clientJS = async () => (await bundle('core/client/editor/client.ts')).js

// read per request so a newly opened editor tab picks up the current opt+/opt- size, and send
// only the font — a static yaml import would inline the api keys into the served bundle
// the page has no background of its own, so the shell's shows through
const fonts = () => {
  const { mono, sans, size, sizes } = load().font
  return { mono, sans, size: sizes.edit ?? size }
}
export const editPage = (script: string, inline = '') => `<!doctype html><meta charset=utf8>
<style>html,body{margin:0;height:100%;color-scheme:dark}.cm-editor{height:100vh}.cm-scroller{font-family:ui-monospace,Menlo,monospace}
dialog{box-sizing:border-box;width:300px;max-width:calc(100% - 16px);padding:8px;border:1px solid #ffffff29;border-radius:12px;color:white;background:#292a2d;font:13px/18px -apple-system,BlinkMacSystemFont,"Segoe UI",system-ui,sans-serif}
dialog::backdrop{background:#0006}dialog p{margin:0;padding:8px 10px;overflow-wrap:anywhere}
dialog button{display:block;width:100%;padding:8px 10px;border:0;border-radius:6px;font:inherit;color:inherit;text-align:left;background:none}dialog button:is(:hover,:focus){background:#ffffff26;outline:none}
@media (pointer:coarse){dialog button{min-height:48px;font-size:16px}}</style>
<body>${inline}<script type=module src=${script}></script>`

type Sock = Bun.ServerWebSocket<{ lang: string; closed?: boolean; proc?: ChildProcess; writer?: Promise<StreamMessageWriter | undefined> }>

export const editor = {
  async fetch(req: Request, server: Bun.Server<any>): Promise<Response | 'upgraded'> {
    const { pathname, searchParams } = new URL(req.url)
    if (pathname === "/lsp") {
      const up = server.upgrade(req, { data: { lang: searchParams.get("lang")!, handler: editor.websocket } as any })
      return up ? "upgraded" : new Response(null, { status: 400 })
    }
    if (pathname === "/client.js")
      return new Response(await clientJS(), { headers: { "content-type": "text/javascript", "cache-control": "no-store" } })
    if (pathname === "/file") {
      const path = searchParams.get("path")!, f = Bun.file(path)
      const reply = (status: number, version: string, body?: Uint8Array<ArrayBuffer>) =>
        new Response(body, { status, headers: { "x-osmium-version": version, "content-type": "text/plain;charset=utf-8", "cache-control": "no-store" } })
      const now = await f.exists() ? await f.bytes() : undefined, version = now ? versionOf(now) : "none"
      if (req.method === "POST") {
        const body = await req.bytes(), was = searchParams.get("was"), next = versionOf(body)
        // someone else saved it since this editor read it. one that is gone, or already the same, has nothing to lose
        if (was && now && was !== version && next !== version) return reply(409, version)
        await Bun.write(path, body)
        return reply(200, next)
      }
      if (searchParams.get("not") === version) return reply(204, version)
      // a path that doesn't exist yet opens as an empty buffer and the POST above creates it on save;
      // streaming a missing Bun.file instead makes bun swap in its 66kb error page as the document
      return reply(200, version, now)
    }
    if (pathname === "/edit.json") return Response.json(fonts())
    return new Response(editPage('/client.js', `<script>window.FONT=${JSON.stringify(fonts())}</script>`), { headers: { "content-type": "text/html" } })
  },
  websocket: {
    open(ws: Sock) {
      const name = servers[ws.data.lang]
      if (!name) return ws.close(1008, `no lsp for ${ws.data.lang}`)
      // the page writes at once, and on first use the server is still being downloaded
      ws.data.writer = editor.start(ws, name).catch(error => { console.error(`could not start ${name}:`, error.message); ws.close(1011, 'lsp failed'); return undefined })
    },
    message(ws: Sock, raw: string | Buffer) { const text = raw.toString(); void ws.data.writer?.then(writer => writer?.write(JSON.parse(text))).catch(() => {}) },
    close(ws: Sock) { ws.data.closed = true; ws.data.proc?.kill() },
  },
  async start(ws: Sock, name: string) {
    const { command, env } = name === 'clangd'
      ? { command: [name], env: { CPATH: [process.env.CPATH, '/opt/homebrew/include'].filter(Boolean).join(':') } }
      : bun(await program(name, console.log), '--stdio')
    if (ws.data.closed) return
    const proc = spawn(command[0]!, command.slice(1), { env: { ...process.env, ...env }, windowsHide: true, stdio: ["pipe", "pipe", "inherit"] })
    // terminals live in this process too, so a language server that is missing or dies must not take it down
    proc.on('error', error => { console.error(`could not start ${name}:`, error.message); ws.close(1011, 'lsp failed') })
    proc.on('exit', () => ws.close(1011, 'lsp exited'))
    new StreamMessageReader(proc.stdout!).listen(msg => ws.send(JSON.stringify(msg)))
    ws.data.proc = proc
    return new StreamMessageWriter(proc.stdin!)
  },
}
