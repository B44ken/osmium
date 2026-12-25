// the bridge fixture, but a message about waiting puts it in a turn that does not end until stopped
import type { Launch } from '../agent/launch'
import { fixture as bridge } from '../agent/web/tests/fixture'

export const fixture: Launch = (options, emit) => {
    const agent = bridge(options, emit)
    return {
        get alive() { return agent.alive },
        exited: agent.exited,
        send: message => agent.send(message.t === 'say' && message.text.includes('wait') ? { ...message, text: 'wait' } : message),
        close: () => agent.close(),
    }
}
