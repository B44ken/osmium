import { expect, test } from 'bun:test'
import { mkdtempSync, rmSync } from 'node:fs'
import { tmpdir } from 'node:os'
import { join } from 'node:path'
import { makeTunnel, quickUrl } from './tunnel'

test('cloudflare\'s own address is not a tunnel\'s', () => {
    expect(quickUrl('Post "https://api.trycloudflare.com/tunnel": no route')).toBe(null)
    expect(quickUrl('failed https://api.trycloudflare.com then https://some-words.trycloudflare.com |')).toBe('https://some-words.trycloudflare.com')
})

test('a dead address is given up for another, but not while offline', async () => {
    const home = mkdtempSync(join(tmpdir(), 'tunnel-')), answers: Record<string, boolean | undefined> = {}
    let spawned = 0
    const spawn = () => {
        const { promise, resolve } = Promise.withResolvers<number>()
        return { exited: promise, kill: () => resolve(0), stdout: null, stderr: new Response(`https://t-${++spawned}.trycloudflare.com`).body }
    }
    const tunnel = makeTunnel({ kind: 'quick', doorPort: 1, home, cloudflared: 'cloudflared', spawn, timings: { initial: 1, check: 10 }, reachable: async address => answers[address] })
    try {
        await tunnel.start()
        await Bun.sleep(100)
        expect([spawned, tunnel.state.address]).toEqual([1, 'https://t-1.trycloudflare.com'])
        answers['https://t-1.trycloudflare.com'] = false
        answers['https://t-2.trycloudflare.com'] = true
        await Bun.sleep(150)
        expect([spawned, tunnel.state.address, tunnel.state.error]).toEqual([2, 'https://t-2.trycloudflare.com', undefined])
    } finally { await tunnel.stop(); rmSync(home, { recursive: true, force: true }) }
})
