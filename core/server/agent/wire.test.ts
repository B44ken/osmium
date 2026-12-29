import { expect, test } from 'bun:test'
import { tmpdir } from 'node:os'
import { join } from 'node:path'
import { openWire } from './wire'

// a stand-in for opencode, which reads its input the same way and says how long each line was
const echo = `let rest = '', d = new TextDecoder()
for await (const c of Bun.stdin.stream()) { const lines = (rest + d.decode(c, { stream: true })).split('\\n'); rest = lines.pop()
    for (const l of lines) console.log(JSON.stringify({ method: 'got', params: JSON.parse(l).params.length })) }`

test('a message longer than the pipe holds gets through, and so does the next', async () => {
    const wire = openWire([process.execPath, '-e', echo], process.env, join(tmpdir(), `osm-wire-${crypto.randomUUID()}`))
    wire.begin()
    const writer = wire.stream.writable.getWriter(), reader = wire.stream.readable.getReader()
    try {
        // each waits for the last, so that opencode is already waiting to read when the long one comes
        for (const size of [1, 12_000, 1_000_000, 1]) {
            void writer.write({ method: 'say', params: 'x'.repeat(size) } as any)
            expect((await reader.read()).value).toEqual({ method: 'got', params: size } as any)
        }
    } finally { await wire.end() }
}, 5000)
