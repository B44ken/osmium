import { expect, test } from 'bun:test'
import { Session } from './session'

// a session whose agent only notes what it is sent
async function working() {
    const sent: any[] = [], chats: any = { load: async () => undefined, save: async () => {} }
    let emit = (_: any) => {}
    const session = await new Session('1', '/', chats, 'luna', 0).start(((_: any, on: any) => {
        emit = on
        return { alive: true, send: (message: any) => sent.push(message), close: async () => {}, exited: new Promise(() => {}) }
    }) as any)
    emit({ t: 'ready' })
    session.receive('nova', 'begin')
    return { session, sent, emit: (event: any) => emit(event), last: () => sent.at(-1) }
}

test('a message joins the running turn', async () => {
    const { session, sent, emit, last } = await working()
    expect(sent[0].steer).toBeFalsy()
    expect(session.receive('nova', 'also this')).toBe('delivered')
    expect(last()).toMatchObject({ t: 'say', steer: true, text: '[message from nova]\nalso this' })
    expect(session.state.rows.at(-1)).toMatchObject({ kind: 'peer', text: 'nova: also this' })

    // the turn ended just before it came: it starts the next one, once
    emit({ t: 'end', error: false })
    emit({ t: 'steerFailed', id: last().id })
    expect(last().steer).toBeFalsy()
    expect(last().text).toContain('also this')
    expect(session.state.rows.filter(row => row.text === 'nova: also this').length).toBe(1)
})

test('queue waits for the turn to end', async () => {
    const { session, sent, emit, last } = await working()
    expect(session.receive('nova', 'later', 'queue')).toStartWith('queued')
    expect(sent.length).toBe(1)
    emit({ t: 'end', error: false })
    expect(last()).toMatchObject({ t: 'say', text: '[message from nova]\nlater' })
})

test('interrupt cancels the turn, and what follows does not join it', async () => {
    const { session, sent, emit, last } = await working()
    expect(session.receive('nova', 'stop', 'interrupt')).toStartWith('queued')
    expect(last()).toEqual({ t: 'stop' })
    expect(session.receive('nova', 'and then')).toStartWith('queued')
    expect(sent.length).toBe(2)
    emit({ t: 'end', error: false })
    expect(last().text).toBe('[message from nova]\nstop\n\n[message from nova]\nand then')
    session.receive('nova', 'more')
    expect(last().steer).toBe(true)
})

test('what the person types interrupts, in the order it was typed', async () => {
    const { session, sent, emit, last } = await working(), client: any = { data: {} }
    session.command({ t: 'say', text: 'later', queue: true }, client)
    expect(sent.length).toBe(1)
    session.command({ t: 'say', text: 'one' }, client)
    session.command({ t: 'say', text: 'two' }, client)
    expect(sent.slice(1)).toEqual([{ t: 'stop' }])
    emit({ t: 'end', error: false })
    expect(last()).toMatchObject({ t: 'say', text: 'one\n\nlater\n\ntwo' })
    expect(session.state.rows.filter(row => row.kind === 'user').map(row => row.text)).toEqual(['one', 'later', 'two'])
})
