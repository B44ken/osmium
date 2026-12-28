// runs one agent for the server: pairs its questions with answers and reports when it is gone
import { load } from '../../config'
import { log, type Backend, type Io, type msgIn, type msgOut } from './proto'
import { start } from './acp'

export type Agent = { readonly alive: boolean; send(message: msgIn): void; close(): Promise<void>; exited: Promise<string> }
export type Launch = (options: { cwd: string; resume?: string; spec?: string; config?: ReturnType<typeof load>['agent']; url?: string }, emit: (event: msgOut) => void) => Agent

const describe = (error: any) => [String(error?.message ?? error), error?.data && JSON.stringify(error.data)].filter(Boolean).join('\n')

export const launch: Launch = ({ cwd, resume, spec, config = load().agent, url }, emit) => {
    let alive = true, backend: Backend | undefined, askId = 0, tail = ''
    const { promise: exited, resolve: settle } = Promise.withResolvers<string>()
    const pending = new Map<string, (value: any) => void>()
    const cancel = () => { for (const resolve of [...pending.values()]) resolve(undefined) }
    const chat = (event: msgOut) => {
        if (!alive) return
        if (event.t !== 'delta') log('out', event)
        emit(event)
    }
    const ask: Io['ask'] = (question: any, signal: AbortSignal) => {
        const id = String(++askId)
        chat({ ...question, id })
        return new Promise<any>(resolve => {
            const abort = () => finish(undefined)
            const finish = (value: any) => {
                pending.delete(id)
                signal.removeEventListener('abort', abort)
                chat({ t: 'dismiss', id })
                resolve(value)
            }
            pending.set(id, finish)
            signal.addEventListener('abort', abort, { once: true })
            if (signal.aborted) abort()
        })
    }
    const fail = (error: unknown) => {
        log('error', describe(error))
        chat({ t: 'end', error: true, message: String(error) })
    }
    const died = (error: unknown) => {
        if (!alive) return
        cancel()
        alive = false
        settle(['agent exited', describe(error), tail.trim()].filter(Boolean).join('\n\n'))
    }
    // keep recent diagnostics without retaining a whole chat's logs
    const stderr = (text: string) => { process.stderr.write(text); tail = (tail + text).slice(-64 * 1024) }

    const model = spec || config.model   // resumed chats carry the spec they were created with
    log('boot', { spec: model, cwd, resume: resume || null, effort: config.effort, perms: config.permissions })
    const started = start({ cwd, spec: model, resume: resume || undefined, config, stderr, url }, { chat, log, ask })
    started.then(value => {
        backend = value
        value.died.catch(died)
        chat({ t: 'ready' })
    }, died)

    return {
        get alive() { return alive },
        exited,
        send(message) {
            log('in', message)
            if (message.t === 'say') backend?.say(message.text, message.images, message.steer).catch(error => {
                if (error?.steer) chat({ t: 'steerFailed', id: message.id })
                else fail(error)
            })
            if (message.t === 'model') backend?.model(message.value).catch(fail)
            if (message.t === 'effort') backend?.effort(message.value).catch(fail)
            if (message.t === 'perm') pending.get(message.id)?.(message.allow)
            if (message.t === 'answer') pending.get(message.id)?.(message.answers)
            if (message.t === 'stop') { cancel(); backend?.stop().catch(fail) }
        },
        async close() {
            if (!alive) return
            cancel()
            alive = false
            await started.then(value => value.close(), () => {})
            settle('agent closed')
        },
    }
}
