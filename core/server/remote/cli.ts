// the `osm remote` commands
import { dohAddress, httpsViaIp } from './reach'
import { homedir } from 'node:os'
import { load } from '../../config'
import { ensureServer, openWindow } from '../open'
import { generatePassword, hashPassword, readStore, setPasswordHash, updateStore } from './password'
import { ensureCloudflared } from './tunnel'
import { qrTerminal } from './qr'
import { SITE, claimName, holder, publicKey, sitePassword, validName } from './name'

const usage = 'osm remote [on|off|register|connect]'
const home = homedir()

let iterator: AsyncIterator<any> | undefined
let buffer = ''

async function readPlainLine() {
    for (;;) {
        const at = buffer.indexOf('\n')
        if (at >= 0) { const line = buffer.slice(0, at); buffer = buffer.slice(at + 1); return line.replace(/\r$/, '') }
        const stream = iterator ??= (process.stdin as any)[Symbol.asyncIterator]()
        const { value, done } = await stream.next()
        if (done) { const line = buffer.replace(/\r$/, ''); buffer = ''; return line }
        buffer += typeof value === 'string' ? value : new TextDecoder().decode(value)
    }
}

function readRawLine(): Promise<string> {
    return new Promise(resolve => {
        const stdin = process.stdin as any
        let line = ''
        const finish = (value: string, code?: number) => {
            stdin.off('data', onData)
            try { stdin.setRawMode(false) } catch {}
            try { stdin.pause() } catch {}
            process.stdout.write('\n')
            if (code !== undefined) { process.exit(code); return }
            resolve(value)
        }
        const onData = (chunk: any) => {
            for (const ch of chunk.toString('utf8')) {
                if (ch === '\u0003') { finish('', 130); return }
                if (ch === '\r' || ch === '\n') { finish(line); return }
                if (ch === '\u007f' || ch === '\b') { line = Array.from(line).slice(0, -1).join(''); continue }
                line += ch
            }
        }
        try { stdin.setRawMode(true) } catch {}
        stdin.resume()
        stdin.on('data', onData)
    })
}

async function readSecret(prompt: string) {
    process.stdout.write(prompt)
    const tty = !!process.stdin.isTTY
    const value = tty ? await readRawLine() : await readPlainLine()
    if (!tty) process.stdout.write('\n')
    return value
}

async function callRemote(body: object, timeout: number) {
    const response = await fetch(`http://127.0.0.1:${Number(process.env.OSM_PORT) || 7222}/remote`, {
        method: 'POST', headers: { 'content-type': 'application/json' }, body: JSON.stringify(body), signal: AbortSignal.timeout(timeout),
    })
    const reply = await response.json().catch(() => ({ error: `bad reply (${response.status})` })) as any
    if (!reply.ok) throw new Error(reply.error)
    return reply
}

// while the server runs only it writes remote.json, and it knows what to cut off; the file is for when it is down
async function serverOr(local: () => Promise<unknown>, body: object, timeout = 5000) {
    try { return await callRemote(body, timeout) }
    catch (error) {
        if (!/^(ECONNREFUSED|ConnectionRefused)$/.test((error as { code?: string }).code ?? '')) throw error
        return await local()
    }
}

// one password for everything: it signs in, and with a name it is also what moves the name to another pc
async function register(wanted?: string) {
    const { key, name: mine, password: before } = readStore(home)
    let name = wanted ?? mine
    const held = name && await holder(name)
    let taken = held && !(key && publicKey(key) === held)
    if (taken && !wanted) name = taken = undefined // it has moved to another pc, and is only taken back when asked for
    let password = await readSecret(taken ? `password of ${name}: ` : 'new password (enter gives you a random one): ')
    const random = !password && !taken
    if (random) password = generatePassword()
    if (!password) throw new Error('no password given')
    if (!random && !taken && password !== await readSecret('repeat password: ')) throw new Error('passwords did not match')
    const hash = await hashPassword(password), derived = name ? sitePassword(name, password) : ''
    const reply = await (name ? serverOr(() => claimName(home, name, derived, hash), { cmd: 'register', name, password: derived, hash }, 40_000)
        : serverOr(() => setPasswordHash(home, hash), { cmd: 'register', hash }))
    console.log(random ? `your password is ${password}\nit will not be shown again` : 'password saved')
    if (before) console.log('every device was signed out')
    if (name) {
        console.log(`this pc is now ${name}`)
        await printName()
        if (reply?.siteError) console.log(`the site did not take the address: ${reply.siteError}`)
    }
}

async function waitForTunnel(address: string) {
    const end = Date.now() + 60_000, target = address.replace(/\/+$/, '') + '/', { protocol, hostname } = new URL(target)
    let ip: string | null | undefined
    while (Date.now() < end) {
        let status: number | null = await fetch(target, { redirect: 'manual', signal: AbortSignal.timeout(5000) })
            .then(response => { void response.body?.cancel().catch(() => {}); return response.status }, () => 0)
        if (status !== 200 && status !== 401 && protocol === 'https:') {
            // a fresh quick tunnel name can get an early NXDOMAIN cached by the local resolver; ask DoH and check the real TLS endpoint
            ip ??= await dohAddress(hostname)
            if (ip) status = await httpsViaIp(target, ip, 5000)
        }
        if (status === 200 || status === 401) return
        await Bun.sleep(500)
    }
    throw new Error(`the tunnel address does not answer yet: ${address}\nremote stays on, and osmium asks for another address if this one stays dead. \`osm remote\` shows how it goes`)
}

// a named pc has one address that stays, whatever the tunnel's is. it leads nowhere once the site has the name as someone else's, or nobody's
async function printName() {
    const { name, key } = readStore(home)
    if (!name) return false
    const mine = key && publicKey(key)
    if (await holder(name).catch(() => mine) !== mine) {
        console.log(`the site no longer has this pc as ${name}. to get it back: osm remote register ${name}`)
        return false
    }
    const address = `${SITE}/remote/${name}`
    console.log(address)
    console.log(qrTerminal(address))
    return true
}

async function status() {
    const { tunnel } = load().remote
    const local = async () => console.log(`remote is ${readStore(home).enabled ? 'on (server not running)' : 'off'} (${tunnel})`)
    const state = (await serverOr(local, { cmd: 'status' }))?.state
    if (!state) return
    console.log(`remote is ${state.on ? 'on' : 'off'} (${state.on ? state.kind : tunnel})`)
    if (state.address) console.log(`address: ${state.address}`)
    if (state.on) console.log(`door: http://127.0.0.1:${state.doorPort}`)
    if (state.error) console.log(`last error: ${state.error}`)
    if (state.on && state.kind === 'quick') await printName()
    if (state.siteError) console.log(`the site did not take the address: ${state.siteError}`)
}

async function on() {
    const { tunnel, host } = load().remote
    if (!['quick', 'cloudflare', 'tailscale', 'none'].includes(tunnel)) throw new Error(`unknown tunnel kind: ${tunnel}`)
    if (tunnel === 'cloudflare' && !host?.trim()) throw new Error('no cloudflare host set in osm.yaml under remote.host')
    if (!readStore(home).password) await register()
    if (tunnel === 'cloudflare' && !readStore(home).token) {
        const token = (await readSecret('cloudflare tunnel token: ')).trim()
        if (!token) throw new Error('no token given')
        await serverOr(() => updateStore(home, store => { store.token = token }), { cmd: 'token', token })
    }
    if (tunnel === 'quick' || tunnel === 'cloudflare') await ensureCloudflared({ home, log: console.log })
    let { state } = await serverOr(async () => { await ensureServer(); return callRemote({ cmd: 'on' }, 180_000) }, { cmd: 'on' }, 180_000)
    if (tunnel === 'none' && !state.address) return console.log(`remote is on; the door is on http://127.0.0.1:${state.doorPort} (no tunnel)`)
    for (const end = Date.now() + 120_000; !state.address;) {
        if (!state.on) throw new Error(state.error ?? 'remote turned off')
        if (Date.now() >= end) throw new Error('timed out waiting for the tunnel address')
        await Bun.sleep(250)
        state = await callRemote({ cmd: 'status' }, 5000).then(reply => reply.state, () => state)
    }
    await waitForTunnel(state.address)
    console.log(state.address)
    if (tunnel !== 'quick' || !await printName()) console.log(qrTerminal(state.address))
}

async function off() {
    await serverOr(async () => {
        // clear the remembered setting, and undo a persistent tailscale serve
        await updateStore(home, store => { store.enabled = false })
        const bin = load().remote.tunnel === 'tailscale' && Bun.which('tailscale')
        if (bin) await Promise.race([Bun.spawn([bin, 'serve', '--bg', '--https=443', 'off'], { stdin: 'ignore', stdout: 'ignore', stderr: 'ignore', windowsHide: true }).exited, Bun.sleep(5000)])
    }, { cmd: 'off' }, 30_000)
    console.log('remote is off')
}

// a registered name, or the address of an osmium that has remote on
async function connect(target = '') {
    if (validName(target)) {
        if (!await holder(target)) throw new Error(`nobody has the name ${target}`)
        return openWindow(`${SITE}/remote/${target}`)
    }
    const url = URL.parse(target)
    if (url?.protocol !== 'https:' && !(url?.protocol === 'http:' && ['localhost', '127.0.0.1'].includes(url.hostname))) throw new Error('osm remote connect NAME|https://ADDRESS')
    openWindow(url.href)
}

export async function runCli([sub, arg]: string[]) {
    try {
        if (sub === undefined) await status()
        else if (sub === 'on') await on()
        else if (sub === 'off') await off()
        else if (sub === 'register' && (arg === undefined || validName(arg))) await register(arg)
        else if (sub === 'connect') await connect(arg)
        else throw new Error(sub === 'register' ? 'osm remote register [NAME], which is 1 to 30 of a-z and 0-9' : usage)
        return 0
    } catch (error) {
        console.error(String((error as Error)?.message ?? error))
        return 1
    }
}
