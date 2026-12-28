// makes public/, what wrangler uploads, out of the clients in core/. `bun site/build.ts [wrangler config]`
import { cpSync, rmSync } from 'node:fs'
import { dirname, resolve } from 'node:path'
import { editPage } from '../core/server/editor'
import { shellPage } from '../core/server/page'

const core = resolve(import.meta.dir, '../core')
const config = resolve(Bun.argv[2] ?? `${import.meta.dir}/wrangler.jsonc`), out = `${dirname(config)}/public`
const { vars: { KEYS } } = Bun.JSONC.parse(await Bun.file(config).text()) as { vars: { KEYS: Record<string, string> } }
rmSync(out, { recursive: true, force: true })

for (const [name, entry] of Object.entries({ app: `${import.meta.dir}/pc.ts`, shell: `${core}/client/shell/client.ts`, agent: `${import.meta.dir}/agent.ts`, edit: `${import.meta.dir}/edit.ts` })) {
    const built = await Bun.build({ entrypoints: [entry], target: 'browser', minify: true })
    for (const file of built.outputs) await Bun.write(`${out}/app/${name}.${file.path.endsWith('.css') ? 'css' : 'js'}`, file)
}

const agent = await Bun.file(`${core}/client/agent/index.html`).text()
await Bun.write(`${out}/app/agent.html`, agent.replace('./style.css', '/app/agent.css').replace('./client.tsx', '/app/agent.js'))
await Bun.write(`${out}/app/edit.html`, editPage('/app/edit.js'))

const manifest = await Bun.file(`${core}/client/shell/manifest.webmanifest`).json()
for (const [name, key] of Object.entries(KEYS)) {
    const at = `/remote/${name}/`
    await Bun.write(`${out}${at}index.html`, shellPage(`<link rel=manifest href=${at}manifest.webmanifest crossorigin=use-credentials><link rel=stylesheet href=/app/shell.css><link rel=stylesheet href=/app/app.css><meta name=pc content="${key}">`, '/app/app.js'))
    await Bun.write(`${out}${at}manifest.webmanifest`, JSON.stringify({ ...manifest, id: at, start_url: at, scope: at, short_name: name,
        icons: manifest.icons.map((icon: { src: string }) => ({ ...icon, src: `/app${icon.src}` })) }))
}

cpSync(`${core}/client/shell/icons`, `${out}/app`, { recursive: true })
cpSync(`${core}/client/shell/icons/icon-192.png`, `${out}/icon.png`)
for (const file of ['index.html', '_headers']) cpSync(`${import.meta.dir}/${file}`, `${out}/${file}`)
