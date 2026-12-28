// makes public/, what wrangler uploads, out of the clients in core/. `bun site/build.ts`
import { cpSync, existsSync, rmSync } from 'node:fs'
import { resolve } from 'node:path'
import { editPage } from '../core/server/editor'
import { shellPage } from '../core/server/page'

const core = resolve(import.meta.dir, '../core')
const out = `${import.meta.dir}/public`
rmSync(out, { recursive: true, force: true })

for (const [name, entry] of Object.entries({ app: `${import.meta.dir}/pc.ts`, demo: `${import.meta.dir}/demo.ts`, shell: `${core}/client/shell/client.ts`, agent: `${import.meta.dir}/agent.ts`, edit: `${import.meta.dir}/edit.ts` })) {
    const built = await Bun.build({ entrypoints: [entry], target: 'browser', minify: true })
    for (const file of built.outputs) await Bun.write(`${out}/app/${name}.${file.path.endsWith('.css') ? 'css' : 'js'}`, file)
}

// the demo's shell (demo-shell.ts). just-bash names node's zlib for gzip, which the demo leaves out
const zlib: import('bun').BunPlugin = { name: 'zlib', setup(build) {
    build.onResolve({ filter: /^node:zlib$/ }, () => ({ path: 'zlib', namespace: 'none' }))
    build.onLoad({ filter: /./, namespace: 'none' }, () => ({ contents: 'export const constants = {}, gunzipSync = () => {}, gzipSync = () => {}', loader: 'js' }))
} }
const bash = await Bun.build({ entrypoints: [`${import.meta.dir}/demo-bash.ts`], target: 'browser', minify: true, plugins: [zlib] })
await Bun.write(`${out}/app/bash.js`, bash.outputs[0]!)
// its `bun`: the whole page is one script, since a frame with no origin of its own may fetch none
const runner = await Bun.build({ entrypoints: [`${import.meta.dir}/demo-bun.ts`], target: 'browser', minify: true })
await Bun.write(`${out}/sandbox/index.html`, `<!doctype html><meta charset=utf-8>
<meta http-equiv=Content-Security-Policy content="default-src 'none'; script-src 'unsafe-inline' 'unsafe-eval'; worker-src blob:">
<script>
const code = ${JSON.stringify(await runner.outputs[0]!.text()).replaceAll('<', '\\u003c')}
addEventListener('message', ({ source, data }) => {
    // only ever with an origin that is nobody's
    if (source !== parent || self.origin !== 'null') return
    const worker = new Worker(URL.createObjectURL(new Blob([code], { type: 'text/javascript' })))
    worker.onmessage = event => parent.postMessage(event.data, '*')
    worker.onerror = event => parent.postMessage({ err: event.message + '\\n', code: 1 }, '*')
    worker.postMessage(data)
})
parent.postMessage('ready', '*')
</script>`)

const agent = await Bun.file(`${core}/client/agent/index.html`).text()
// the demo has the same pages under its own path, where _headers lets them reach nothing
for (const at of ['app', 'demo']) {
    await Bun.write(`${out}/${at}/agent.html`, agent.replace('./style.css', '/app/agent.css').replace('./client.tsx', '/app/agent.js'))
    await Bun.write(`${out}/${at}/edit.html`, editPage('/app/edit.js'))
}
await Bun.write(`${out}/demo/index.html`, shellPage('<link rel=stylesheet href=/app/shell.css>', '/app/demo.js').replace('<html lang=en>', '<html lang=en class=glass>'))

// the page at /remote/NAME/, the same for every name. worker.js serves it, and finishes the manifest with the name
await Bun.write(`${out}/remote/_page.html`, shellPage('<link rel=manifest href=manifest.webmanifest crossorigin=use-credentials><link rel=stylesheet href=/app/shell.css><link rel=stylesheet href=/app/app.css>', '/app/app.js'))
const manifest = await Bun.file(`${core}/client/shell/manifest.webmanifest`).json()
await Bun.write(`${out}/app/manifest.webmanifest`, JSON.stringify({ ...manifest, icons: manifest.icons.map((icon: { src: string }) => ({ ...icon, src: `/app${icon.src}` })) }))

cpSync(`${core}/client/shell/icons`, `${out}/app`, { recursive: true })
cpSync(`${core}/client/shell/icons/icon-192.png`, `${out}/icon.png`)
const homepage = ['install', 'install.ps1', 'osmium.webp', 'osmium-phone.webp'].filter(file => existsSync(`${import.meta.dir}/${file}`))
for (const file of ['about.html', '_headers', ...homepage]) cpSync(`${import.meta.dir}/${file}`, `${out}/${file}`)
const [, about] = (await Bun.file(`${import.meta.dir}/about.html`).text()).split(/<!--.*-->\n/)
await Bun.write(`${out}/index.html`, (await Bun.file(`${import.meta.dir}/index.html`).text()).replace('<!-- about.html -->', () => about!))
