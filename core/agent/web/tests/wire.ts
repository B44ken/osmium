// tests read the agent socket through this: the first message is the full state, later ones are applied with applyUpdate
import { applyUpdate, type State } from "../state"

export type WireMessage = { raw: string, parsed: any, state: State, bytes: number, at: number }

export async function wireSocket(url: string) {
    const ws = new WebSocket(url)
    const messages: WireMessage[] = []
    let state: State | undefined
    const opened = new Promise<void>((resolve, reject) => { ws.onopen = () => resolve(); ws.onerror = () => reject(new Error('socket error')) })
    ws.onmessage = event => {
        const raw = typeof event.data === 'string' ? event.data : String(event.data)
        const parsed = JSON.parse(raw)
        state = state ? applyUpdate(state, parsed) : parsed as State
        messages.push({ raw, parsed, state, bytes: Buffer.byteLength(raw), at: Date.now() })
    }
    await opened
    ws.send(JSON.stringify({ t: 'viewing', active: true }))   // act like a visible page unless the test sends its own viewing state
    const until = async <T>(check: (state: State, last: WireMessage) => T | undefined | false, ms = 5000): Promise<T> => {
        const end = Date.now() + ms
        for (;;) {
            const last = messages.at(-1)
            if (last && state) {
                const value = check(state, last)
                if (value) return value
            }
            if (Date.now() > end) throw new Error('timed out waiting for the socket state')
            await Bun.sleep(5)
        }
    }
    return {
        ws, messages,
        get state() { return state },
        until,
        send: (command: object) => ws.send(JSON.stringify(command)),
        close: () => ws.close(),
    }
}
