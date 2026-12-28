// makes a release in dist/: bun platform/build.ts [darwin-arm64]
// the names of the other targets are darwin-x64, linux-x64, linux-arm64 and windows-x64. nobody has tried those yet
// to release: bun install --frozen-lockfile, run this, then gh release create vN dist/osmium-*
// the first time, after that: git mv -f platform/mac/install site/install, update the readme's install part, deploy the site
import { cpSync, mkdirSync, rmSync } from 'node:fs'
import { join } from 'node:path'
import { $ } from 'bun'
import { bundle, root } from '../core/paths'

const [target = 'darwin-arm64'] = process.argv.slice(2), [system, arch] = target.split('-')
const dist = join(root, 'dist'), stage = join(dist, target), osm = join(dist, system === 'windows' ? 'osm.exe' : 'osm')
rmSync(stage, { recursive: true, force: true })
mkdirSync(stage, { recursive: true })

// what core/paths.ts finds at `root` inside the executable
const inside = join(dist, 'core'), shell = 'core/client/shell'
rmSync(inside, { recursive: true, force: true })
for (const entry of [`${shell}/client`, 'core/client/editor/client']) {
    const { js, css } = await bundle(`${entry}.ts`)
    await Bun.write(join(dist, `${entry}.js`), js)
    await Bun.write(join(dist, `${entry}.css`), css)
}
for (const file of ['icons', 'sw.js', 'manifest.webmanifest']) cpSync(join(root, shell, file), join(dist, shell, file), { recursive: true })

await Bun.build({
    entrypoints: [join(root, 'core/cmd/osm.ts')], minify: true, format: 'esm', bytecode: true,
    compile: { target: `bun-${target}` as Bun.Build.CompileTarget, outfile: osm, autoloadDotenv: false, autoloadBunfig: false,
        assets: [inside, ...['osm.yaml', 'package.json', 'bun.lock'].map(file => join(root, file))] },
})

if (system === 'darwin') await $`ARCH=${arch === 'x64' ? 'x86_64' : arch} sh ${root}/platform/mac/mkapp ${stage}/Osmium.app ${osm}`
else cpSync(osm, join(stage, system === 'windows' ? 'osm.exe' : 'osm'))
const file = `osmium-${target}.tar.gz`
await $`tar --numeric-owner -czf ${file} -C ${stage} .`.cwd(dist)
await Bun.write(join(dist, `${file}.sha256`), `${new Bun.CryptoHasher('sha256').update(await Bun.file(join(dist, file)).bytes()).digest('hex')}  ${file}\n`)
rmSync(inside, { recursive: true }); rmSync(osm); rmSync(stage, { recursive: true })
console.log(`dist/${file}`)
