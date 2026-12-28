// makes a release in dist/: bun platform/build.ts [darwin-arm64]
// or linux-x64 or linux-arm64, which need docker, for the window. nobody has tried darwin-x64 and windows-x64 yet
// to release: bun install --frozen-lockfile, run this for darwin-arm64, linux-x64 and linux-arm64, then
// gh release create vN dist/osmium-*. all three each time, as site/install downloads from the latest release
import { chmodSync, cpSync, mkdirSync, rmSync } from 'node:fs'
import { join } from 'node:path'
import { $ } from 'bun'
import { bundle, root } from '../core/paths'

const [target = 'darwin-arm64'] = process.argv.slice(2), [system, arch] = target.split('-')
const dist = join(root, 'dist'), stage = join(dist, target), osm = join(dist, system === 'windows' ? 'osm.exe' : 'osm')
rmSync(stage, { recursive: true, force: true })
mkdirSync(stage, { recursive: true })

// linux's window, and what site/install puts in the app menu. debian 12 is the oldest with webkitgtk-6.0, and what is
// linked there also runs on anything newer. it goes in and out through pipes, as docker may not see this folder
if (system === 'linux') {
    const linux = join(root, 'platform/linux')
    await $`tar -c --no-xattrs --exclude build -C ${linux} . | docker run --rm -i --platform linux/${arch === 'x64' ? 'amd64' : arch} debian:12 sh -ec ${`
        mkdir /linux && tar -x -C /linux && exec 3>&1 >&2 && export DEBIAN_FRONTEND=noninteractive
        apt-get update -qq
        apt-get install -qq --no-install-recommends gcc libc6-dev pkg-config libgtk-4-dev libwebkitgtk-6.0-dev >/dev/null
        sh /linux/build.sh /osmium && cat /osmium >&3`} > ${join(stage, 'osmium')}`
    chmodSync(join(stage, 'osmium'), 0o755)
    cpSync(join(linux, 'com.brad.osmium.desktop'), join(stage, 'com.brad.osmium.desktop'))
    cpSync(join(root, 'core/client/shell/icons/icon-512.png'), join(stage, 'com.brad.osmium.png'))
}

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
    // an x64 linux gets bun's baseline build, which also runs without avx2
    compile: { target: `bun-${target}${target === 'linux-x64' ? '-baseline' : ''}` as Bun.Build.CompileTarget, outfile: osm, autoloadDotenv: false, autoloadBunfig: false,
        assets: [inside, ...['osm.yaml', 'package.json', 'bun.lock'].map(file => join(root, file))] },
})

if (system === 'darwin') await $`ARCH=${arch === 'x64' ? 'x86_64' : arch} sh ${root}/platform/mac/mkapp ${stage}/Osmium.app ${osm}`
else cpSync(osm, join(stage, system === 'windows' ? 'osm.exe' : 'osm'))
const file = `osmium-${target}.tar.gz`
// on linux what a mac adds would be ._ files, and a warning from tar about each
const plain = system === 'linux'
await $`tar --numeric-owner ${plain ? ['--no-xattrs'] : []} -czf ${file} -C ${stage} .`.cwd(dist).env({ ...process.env, ...(plain && { COPYFILE_DISABLE: '1' }) })
await Bun.write(join(dist, `${file}.sha256`), `${new Bun.CryptoHasher('sha256').update(await Bun.file(join(dist, file)).bytes()).digest('hex')}  ${file}\n`)
rmSync(inside, { recursive: true }); rmSync(osm); rmSync(stage, { recursive: true })
console.log(`dist/${file}`)
