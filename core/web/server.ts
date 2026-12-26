#!/usr/bin/env bun
import { spawn, ChildProcess } from "node:child_process"
import { StreamMessageReader, StreamMessageWriter } from "vscode-jsonrpc/node"
import { load } from '../config'
import model from './model.html'
import term from './term.html'

const bin = `${import.meta.dir}/../../node_modules/.bin`
// keyed by lsp language id, which is what client.ts sends and what it puts in textDocument/didOpen
const tsls = `${bin}/typescript-language-server`
const servers: Record<string, string[]> = {
  typescript: [tsls, '--stdio'], typescriptreact: [tsls, '--stdio'],
  javascript: [tsls, '--stdio'], javascriptreact: [tsls, '--stdio'],
  python: [`${bin}/pyright-langserver`, '--stdio'],
  c: ['clangd'], cpp: ['clangd'],
  yaml: [`${bin}/yaml-language-server`, '--stdio'],
}

// client.ts is not in this module's import graph, so the `bun --hot` watcher that picks up edits to
// this file can't see it — rebuild per request instead (~20ms) so a tab never opens a stale bundle
const clientJS = async () =>
  (await Bun.build({ entrypoints: [`${import.meta.dir}/client.ts`], target: "browser" })).outputs[0].text()

// read per request so a newly opened editor tab picks up the current opt+/opt- size, and send
// only the font — a static yaml import would inline the api keys into the served bundle
// the mac app shows its glass through the page
const html = (glass: boolean) => {
  const { mono, sans, size, sizes } = load().font
  const font = JSON.stringify({ mono, sans, size: sizes.edit ?? size })
  return `<!doctype html><meta charset=utf8>
<style>html,body{margin:0;height:100%;color-scheme:dark${glass ? '' : ';background:#282c34'}}.cm-editor{height:100vh}.cm-scroller{font-family:ui-monospace,Menlo,monospace}</style>
<body><script>window.FONT=${font}</script><script type=module src=/client.js></script>`
}

type Sock = Bun.ServerWebSocket<{ lang: string; proc?: ChildProcess; writer?: StreamMessageWriter }>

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
      const path = searchParams.get("path")!
      if (req.method === "POST") { await Bun.write(path, await req.text()); return new Response("ok") }
      // a path that doesn't exist yet opens as an empty buffer and the POST above creates it on save;
      // streaming a missing Bun.file instead makes bun swap in its 66kb error page as the document
      const f = Bun.file(path)
      return new Response(await f.exists() ? f : "")
    }
    return new Response(html(pathname === '/'), { headers: { "content-type": "text/html" } })
  },
  websocket: {
    open(ws: Sock) {
      if (!servers[ws.data.lang]) return ws.close(1008, `no lsp for ${ws.data.lang}`)
      const [cmd, ...args] = servers[ws.data.lang]
      const env = { ...process.env }
      if (cmd === 'clangd') env.CPATH = [env.CPATH, '/opt/homebrew/include'].filter(Boolean).join(':')
      const proc = spawn(cmd, args, { env, windowsHide: true, stdio: ["pipe", "pipe", "inherit"] })
      new StreamMessageReader(proc.stdout!).listen(msg => ws.send(JSON.stringify(msg)))
      ws.data.proc = proc
      ws.data.writer = new StreamMessageWriter(proc.stdin!)
    },
    message(ws: Sock, raw: string | Buffer) { ws.data.writer?.write(JSON.parse(raw.toString())) },
    close(ws: Sock) { ws.data.proc?.kill() },
  },
}

type Pty = { kind: 'pty'; id: string; cwd: string; cols: number; rows: number }
type PtySock = Bun.ServerWebSocket<Pty>

// the same environment swiftterm's Terminal.getEnvironmentVariables hands the native shell:
// zsh -l builds PATH itself, so nothing from whatever launched this server leaks into the terminal
const ptyEnv = () => ({
  TERM: 'xterm-256color', COLORTERM: 'truecolor', LANG: 'en_US.UTF-8', OSM: '1',
  ...Object.fromEntries(['LOGNAME', 'USER', 'DISPLAY', 'LC_TYPE', 'HOME'].filter(k => process.env[k]).map(k => [k, process.env[k]!])),
})

// the app asks for the shell (POST /pty) while its webview is still loading, so zsh's slow startup overlaps the page's;
// output before the page's socket attaches waits in buf. whichever of the two arrives first spawns it
type Shell = { proc: Bun.Subprocess; buf: Uint8Array[]; ws?: PtySock }
const shells = new Map<string, Shell>()
const shell = ({ id, cwd, cols, rows }: Omit<Pty, 'kind'>) => {
  let s = shells.get(id)
  if (s) return s
  const buf: Uint8Array[] = []
  const proc = Bun.spawn(['/bin/zsh', '-l'], { cwd, env: ptyEnv(), terminal: { cols, rows, data: (_, d) => s!.ws ? s!.ws.sendBinary(d) : buf.push(d.slice()) } })
  shells.set(id, s = { proc, buf })
  proc.exited.then(() => s!.ws?.close())
  return s
}
const ptyArgs = (q: URLSearchParams) => ({ id: q.get('id')!, cwd: q.get('cwd')!, cols: Number(q.get('cols')), rows: Number(q.get('rows')) })

const pty = {
  open(ws: PtySock) {
    const s = shell(ws.data)
    ws.send(JSON.stringify({ pid: s.proc.pid }))   // the app reads the shell's cwd off this pid for the sidebar
    s.ws = ws
    for (const d of s.buf.splice(0)) ws.sendBinary(d)
    s.proc.terminal!.resize(ws.data.cols, ws.data.rows)   // the app's spawn guessed the size
    if (s.proc.exitCode !== null) ws.close()
  },
  // text frames are resizes, binary frames are keystrokes
  message(ws: PtySock, raw: string | Buffer) {
    const t = shells.get(ws.data.id)!.proc.terminal!
    if (typeof raw === 'string') { const { cols, rows } = JSON.parse(raw); t.resize(cols, rows) }
    else t.write(raw)
  },
  close(ws: PtySock) {
    shells.get(ws.data.id)!.proc.kill('SIGHUP')
    shells.delete(ws.data.id)
  },
}
const socket = (ws: any) => ws.data.kind === 'pty' ? pty : editor.websocket

// the mac app's server: the editor, plus its terminals and the model viewer.
// this endpoint reads and writes any file and runs shells, so only this machine's own pages may talk to it
export const serveEditor = (port = 7223) => Bun.serve<any>({
  hostname: '127.0.0.1', port,
  routes: { '/model': model, '/term': term },
  async fetch(req, server) {
    const url = new URL(req.url), origin = req.headers.get('origin')
    if (![`127.0.0.1:${server.port}`, `localhost:${server.port}`].includes(url.host) || (origin && origin !== url.origin)) return new Response('forbidden', { status: 403 })
    if (url.pathname === '/pty') {
      const args = ptyArgs(url.searchParams)
      if (req.method === 'POST') { shell(args); return new Response('ok') }
      return server.upgrade(req, { data: { kind: 'pty', ...args } as any }) ? undefined : new Response(null, { status: 400 })
    }
    if (url.pathname.startsWith('/model-file/')) {
      const file = Bun.file(url.searchParams.get('path')!)
      return await file.exists() ? new Response(file) : new Response('not found', { status: 404 })
    }
    const response = await editor.fetch(req, server)
    return response === 'upgraded' ? undefined : response
  },
  websocket: {
    open: ws => socket(ws).open(ws),
    message: (ws, raw) => socket(ws).message(ws, raw),
    close: ws => socket(ws).close(ws),
  },
})

if (import.meta.main) serveEditor()
