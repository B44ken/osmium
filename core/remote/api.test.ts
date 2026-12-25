import { expect, test } from 'bun:test'
import { mkdtempSync, rmSync } from 'node:fs'
import { tmpdir } from 'node:os'
import { join } from 'node:path'
import { serveAgent } from '../agent/web/server'
import { fixture } from '../agent/web/tests/fixture'
import { openDoor } from './door'
import { createDevice, setPassword } from './password'

const home = () => mkdtempSync(join(tmpdir(), 'osmium-api-'))
const cleanup = (dir: string) => rmSync(dir, { recursive: true, force: true })
const REMOTE = 'osmium.example.com'

test('the JSON /agents endpoint and the /mcp tool work through the door', async () => {
    const dir = home()
    await setPassword(dir, 'correct horse battery')
    const app = serveAgent({ port: 0, home: dir, launch: fixture })
    const door = openDoor({ port: 0, target: app.server.url.href, home: dir })
    try {
        const { token } = await createDevice(dir, 'api test')
        const headers = { Host: REMOTE, Origin: `https://${REMOTE}`, Cookie: `__Host-osmium=${token}`, 'content-type': 'application/json' }
        const call = async (path: string, body: object) => {
            const response = await fetch(`${door.url}${path}`, { method: 'POST', headers, body: JSON.stringify(body) })
            return { status: response.status, json: await response.json() as any }
        }
        const list = await call('/agents', { action: 'list' })
        expect(list.status).toBe(200)
        expect(Array.isArray(list.json.agents)).toBe(true)
        expect(list.json.agents).toEqual([])

        const missing = await call('/agents', { action: 'read', name: 'nobody' })
        expect(missing.status).toBe(404)
        expect(missing.json.error).toContain('no agent named nobody')

        const tools = await call('/mcp/caller', { jsonrpc: '2.0', id: 1, method: 'tools/list' })
        expect(tools.status).toBe(200)
        expect(tools.json.result.tools.map((tool: any) => tool.name)).toContain('agent')

        const ran = await call('/mcp/caller', { jsonrpc: '2.0', id: 2, method: 'tools/call', params: { name: 'agent', arguments: { action: 'list' } } })
        expect(ran.status).toBe(200)
        expect(JSON.parse(ran.json.result.content[0].text).agents).toEqual([])
    } finally {
        await door.close()
        await app.stop()
        cleanup(dir)
    }
})
