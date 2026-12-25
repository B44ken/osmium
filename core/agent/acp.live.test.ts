import { expect, test } from 'bun:test'
import { EventEmitter, once } from 'node:events'
import { mkdtemp, rm } from 'node:fs/promises'
import { join } from 'node:path'
import type { msgIn, msgOut } from './proto'
import { load } from '../config'
import { launch } from './launch'

// uses the real adapter and existing codex login. opt in to subscription usage.
test.skipIf(!process.env.OSMIUM_LIVE_TESTS)('codex bridge: tools, resume, cancellation, and another turn', async () => {
    const cwd = await mkdtemp('/tmp/osmium-acp-test-')
    const config = { ...load().agent, effort: 'low', permissions: 'ask' }
    const boot = (resume = '') => {
        const events: msgOut[] = [], changed = new EventEmitter()
        const agent = launch({ cwd, resume, spec: 'codex/gpt-6-luna', config }, event => { events.push(event); changed.emit('message') })
        return { events,
            send: (message: msgIn) => agent.send(message),
            wait: async <T extends msgOut['t']>(t: T, after = 0): Promise<Extract<msgOut, { t: T }>> => {
                for (;;) {
                    const found = events.slice(after).find(e => e.t === t)
                    if (found) return found as Extract<msgOut, { t: T }>
                    await Promise.race([once(changed, 'message'), agent.exited.then(reason => {
                        throw new Error(reason)
                    })])
                }
            },
            close: () => agent.close(),
        }
    }
    let bridge = boot()
    try {
        await bridge.wait('ready')
        const session = await bridge.wait('session')
        const token = crypto.randomUUID()
        await Bun.write(join(cwd, 'input.txt'), token)
        let after = bridge.events.length
        bridge.send({ t: 'say', text: 'Read input.txt using a tool and write its exact contents to output.txt. Remember its contents as the test token. Reply with the token.' })
        expect(await bridge.wait('end', after)).toMatchObject({ error: false })
        expect(await Bun.file(join(cwd, 'output.txt')).text()).toBe(token)
        expect(bridge.events.slice(after).some(e => e.t === 'tool')).toBe(true)
        expect(bridge.events.slice(after).filter(e => e.t === 'delta').map(e => e.response ?? '').join('')).toContain(token)

        await bridge.close()
        bridge = boot(session.id)
        await bridge.wait('ready')
        expect(await bridge.wait('session')).toMatchObject({ id: session.id })
        expect(bridge.events.some(e => e.t === 'delta' || e.t === 'tool')).toBe(false)
        after = bridge.events.length
        bridge.send({ t: 'say', text: 'What was the test token? Reply from conversation memory; do not use tools.' })
        expect(await bridge.wait('end', after)).toMatchObject({ error: false })
        expect(bridge.events.slice(after).filter(e => e.t === 'delta').map(e => e.response ?? '').join('')).toContain(token)

        after = bridge.events.length
        bridge.send({ t: 'say', text: 'Run sleep 30 in the shell, then reply done.' })
        await bridge.wait('tool', after)
        bridge.send({ t: 'stop' })
        expect(await bridge.wait('end', after)).toMatchObject({ error: false, message: 'cancelled' })
        after = bridge.events.length
        bridge.send({ t: 'say', text: 'Reply with exactly: still running. Do not run tools.' })
        expect(await bridge.wait('end', after)).toMatchObject({ error: false })
        expect(bridge.events.slice(after).filter(e => e.t === 'delta').map(e => e.response ?? '').join('')).toContain('still running')
    } finally {
        await bridge.close()
        await rm(cwd, { recursive: true })
    }
}, 180_000)

// uses the existing claude login
test.skipIf(!process.env.OSMIUM_LIVE_TESTS)('a turn claude starts by itself reports its end', async () => {
    const cwd = await mkdtemp('/tmp/osmium-acp-test-'), events: msgOut[] = []
    const agent = launch({ cwd, spec: 'claude/haiku', config: { ...load().agent, effort: 'low', permissions: 'bypass' } }, event => { events.push(event) })
    const wait = async (t: msgOut['t'], after = 0) => {
        while (!events.slice(after).some(e => e.t === t)) await Bun.sleep(50)
        return events.findIndex((e, i) => i >= after && e.t === t) + 1
    }
    try {
        await wait('ready')
        agent.send({ t: 'say', text: 'Run "sleep 5" in the shell as a background command, then end your turn right away. When you are notified that it finished, use a tool to list the files here, then say "all finished".' })
        const prompted = await wait('end')
        await wait('end', await wait('tool', prompted))
    } finally {
        await agent.close()
        await rm(cwd, { recursive: true })
    }
}, 60_000)
