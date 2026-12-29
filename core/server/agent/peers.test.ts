import { expect, test } from 'bun:test'
import { actions } from './peers'

const session = (id: string, name: string, parent?: string) => ({ id, name, parent, cwd: '/', spec: '', status: 'idle', state: { title: '', rows: [], queued: [], loop: false } })

test('an agent stops by name or id, but not itself', async () => {
    const sessions = new Map<string, any>([session('1', 'luna'), session('2', 'nova', '1'), session('3', 'iris')].map(s => [s.id, Promise.resolve(s)]))
    const old = { id: '4', name: 'milo', title: 'old', cwd: '/', spec: '', rows: [] }
    const stop = async (id: string) => { const found = await sessions.get(id); sessions.delete(id); return found }
    const act = actions({ sessions, stop, create: null!, chats: { agents: async () => [old], stored: async () => undefined } as any })
    const luna = { id: '1' }

    const { agents } = (await act({ action: 'list' })).body
    expect(agents[1]).toMatchObject({ id: '2', busy: false, parent: 'luna', parentId: '1' })
    expect(agents[3]).toMatchObject({ id: '4', status: 'stopped', busy: false })

    for (const name of ['1', 'luna']) expect((await act({ action: 'stop', name }, luna)).status).toBe(400)
    expect((await act({ action: 'stop' }, luna)).status).toBe(400)
    expect((await act({ action: 'stop', name: 'nobody' })).status).toBe(404)
    expect([...sessions.keys()]).toEqual(['1', '2', '3'])

    expect((await act({ action: 'message', name: 'nova', text: 'hi', when: 'later' })).status).toBe(400)
    expect((await act({ action: 'stop', name: 'nova' }, luna)).body).toEqual({ name: 'nova', status: 'stopped' })
    expect((await act({ action: 'stop', name: '3' })).body).toEqual({ name: 'iris', status: 'stopped' })
    expect((await act({ action: 'stop', name: 'milo' })).body).toEqual({ name: 'milo', status: 'stopped' })
    expect([...sessions.keys()]).toEqual(['1'])
})
