import type { ServerWebSocket } from "bun"
import type { msgIn, msgOut, Picture } from "./proto"
import type { Agent, Launch } from "./launch"
import type { KeptAgent } from "./acp"
import { load } from "../../config"
import { Chats, toolLine } from "./chats"
import type { Command, Row, State } from "../../types"
import { primer } from "./peers"

export type Client = ServerWebSocket<{ session: Session; viewing: boolean; drafting?: boolean }>
const slash = ({ from, text }: State['queued'][number]) => !from && text.startsWith('/')
type Sent = { rows?: Row[], head: string, lastSent: number, timer?: ReturnType<typeof setTimeout> }
const sameRow = (a?: Row, b?: Row) => !!a && !!b && a.id === b.id && a.kind === b.kind && a.text === b.text && a.output === b.output && a.status === b.status
    && (a.images === b.images || (!!a.images && !!b.images && a.images.length === b.images.length && a.images.every((image, i) => image === b.images![i])))
const copyRows = (rows: Row[]) => rows.map(row => ({ ...row, ...(row.images ? { images: [...row.images] } : {}) }))
// a running agent as one server leaves it for the next. its rows are in its chat, all but the ids their page and tools know them by
export type KeptSession = { state: Omit<State, 'rows'>; ids: string[]; session: string; spec: string; title: string; messageId?: string; ended: boolean; stopping: boolean; primed: boolean; handover: boolean; agent: KeptAgent }
export class Session {
    state: State
    session = ''
    spec = ''
    effort?: string
    title = ''   // the agent's own name for the chat, when it gives one
    parent?: string
    clients = new Set<Client>()
    agent!: Agent
    private ready = false
    private messageId?: string
    private ended = false   // text after a finished turn starts its own row
    private queue: msgIn[] = []
    stopping = false   // the turn was told to stop but has not ended yet
    private steering = new Map<string, { id: string; from: string; text: string; images?: string[] }>()
    private held?: State['queued'][number]   // shown as sent while the agent starts, but not sent yet
    private closing = false
    private saving = Promise.resolve()
    private url = ''
    private primed = false
    private handover = false   // the session is new to a chat with a history, and has not been told where that is
    private timer?: ReturnType<typeof setTimeout>
    private sent = new Map<Client, Sent>()

    // wait is the minutes of quiet after which a looping agent is woken, 0 for never
    constructor(readonly id: string, readonly cwd: string, readonly chats: Chats, readonly name = 'agent', private wait = load().agent.loop, parent?: string,
        private onSwitch?: (spec: string) => void, effort?: string) {
        this.state = { id, name, title: '', cwd, spec: '', rows: [], buttonState: 'send', ask: null, askq: null, unseen: false, loop: false, models: null, queued: [], plan: [], context: null, commands: [] }
        this.parent = parent
        this.effort = effort
    }

    async start(launch: Launch, url = '', kept?: KeptSession) {
        this.url = url
        const stored = await this.chats.load(this.id, this.cwd)
        if (stored) {
            this.session = stored.session; this.spec = stored.spec; this.state.title = stored.renamed ?? ''; this.title = stored.title
            this.parent = stored.parent ?? this.parent
            this.state.rows = stored.rows.map(row => ({ ...row, id: crypto.randomUUID() }))
            this.state.queued = stored.queued ?? []
            this.state.loop = !!stored.loop && this.wait > 0
            if (stored.effort) this.effort = stored.effort
            this.handover = !!stored.handover
        }
        if (kept) {
            const { state, ids, agent, ...own } = kept, rows = this.state.rows
            Object.assign(this, own)
            // what it was asking comes again, with a new id
            this.state = { ...state, rows: rows.map((row, i) => ({ ...row, id: ids[i] ?? row.id })), ask: null, askq: null }
        }
        this.state.spec = this.spec
        const config = load().agent
        this.agent = launch({ cwd: this.cwd, resume: this.session, spec: this.spec, url: this.url ? `${this.url}/mcp` : undefined, config: { ...config, effort: this.effort ?? config.effort }, kept: kept?.agent }, event => this.handle(event))
        void this.agent.exited.then(reason => {
            const cut = this.ready && this.state.buttonState !== 'send'   // no end comes for a turn cut off like this
            this.state.buttonState = 'send'
            this.state.ask = this.state.askq = null
            this.requeue()
            this.row('error', reason)
            if (cut && !this.closing) this.save()
            this.publish()
        })
        return this
    }

    row(kind: Row['kind'], text: string, id: string = crypto.randomUUID(), images?: string[]) { this.state.rows.push({ id, kind, text, images }) }

    // the first message on a socket is the full state; later ones are the state without rows plus the changed rows, joined while text streams
    publish(piece = false) {
        const now = Date.now()
        for (const client of this.clients) {
            let meta = this.sent.get(client)
            if (!meta) { meta = { head: '', lastSent: 0 }; this.sent.set(client, meta) }
            if (!meta.rows) {
                if (meta.timer) { clearTimeout(meta.timer); meta.timer = undefined }
                this.push(client, meta, true, now)
                continue
            }
            if (piece) {
                if (meta.timer) continue
                const wait = meta.lastSent + (client.data.viewing ? 50 : 1000) - now
                if (wait <= 0) this.push(client, meta, false, now)
                else meta.timer = setTimeout(() => {
                    meta.timer = undefined
                    if (!this.clients.has(client)) { this.sent.delete(client); return }
                    this.push(client, meta, false, Date.now())
                }, wait)
                continue
            }
            // not a text piece: go out at once, together with what was waiting
            if (meta.timer) { clearTimeout(meta.timer); meta.timer = undefined }
            this.push(client, meta, false, now)
        }
    }

    private push(client: Client, meta: Sent, full: boolean, now: number) {
        const { rows, ...rest } = this.state
        const head = JSON.stringify(rest)
        let payload: string
        if (full) payload = JSON.stringify(this.state)
        else {
            const sent = meta.rows!
            let from = 0
            const max = Math.min(sent.length, rows.length)
            while (from < max && sameRow(sent[from], rows[from])) from++
            const tail = rows.slice(from)
            if (from === sent.length && tail.length === 0 && head === meta.head) return
            payload = head.slice(0, -1) + ',"from":' + from + ',"tail":' + JSON.stringify(tail) + '}'
        }
        try { client.send(payload) } catch { return }
        meta.rows = copyRows(rows)
        meta.head = head
        meta.lastSent = now
    }

    detach(client: Client) {
        const meta = this.sent.get(client)
        if (meta?.timer) clearTimeout(meta.timer)
        this.sent.delete(client)
    }

    command(command: Command, client: Client) {
        if (command.t === 'draft') {   // only the wait cares, so no page is told
            if (!!client.data.drafting !== command.on) { client.data.drafting = command.on; this.rest() }
            return
        }
        if (command.t === 'unqueue') {
            const at = this.state.queued.findIndex(message => message.id === command.id)
            if (at >= 0) { this.state.queued.splice(at, 1); this.save(); this.publish() }
            return
        }
        if (command.t === 'switch') {
            if (!this.state.rows.length && !this.state.queued.length) this.onSwitch?.(command.spec)
            return
        }
        if (command.t === 'effort') {
            this.effort = command.value
            if (this.state.models?.effort) this.state.models = { ...this.state.models, effort: { ...this.state.models.effort, current: command.value } }
            this.save()
        }
        let images: string[] | undefined
        if (command.t === 'say' && command.images?.length) {
            try { images = command.images.map(url => this.chats.keep(url)) }
            catch (error) {
                this.row('user', command.text)
                this.row('error', `not sent, an image could not be saved: ${error}`)
                return this.publish()
            }
        }
        // what the person says turns the loop on, and stopping them means stop
        if (command.t === 'say') this.state.loop = this.wait > 0
        if (command.t === 'stop' || command.t === 'cancel') { this.stopping = this.ready && this.status === 'working'; this.state.loop = false; this.save() }
        if (command.t === 'viewing') {
            client.data.viewing = command.active
            if (command.active) this.state.unseen = false
        } else if (command.t === 'say' && this.ready && this.status === 'working' && !command.queue && !command.text.startsWith('/')) {
            this.interrupt('', command.text, images)
        } else if (command.t === 'say' && (command.queue || command.text.startsWith('/') || this.status !== 'idle' || this.state.queued.some(message => !message.from))) {
            // behind a running reply or an earlier message of theirs. one for an agent that has exited is kept for reopening
            this.enqueue('', command.text, images)
            if (!this.agent.alive) this.row('error', 'agent not running')
            this.deliver()
        } else {
            if (command.t === 'say') {
                this.row('user', command.text, undefined, images)
                this.state.buttonState = 'pending'
            }
            if (command.t === 'perm') this.state.ask = null
            if (command.t === 'answer' || command.t === 'cancel') this.state.askq = null
            const message: msgIn = command.t === 'cancel' ? { t: 'stop' } : command.t === 'say' ? this.say(command.text, this.pictures(images, command.text.length)) : command
            if (!this.agent.alive) {
                this.state.buttonState = 'send'
                this.row('error', 'agent not running')
            } else if (this.ready) this.send(message)
            else {
                this.queue.push(message)
                if (command.t === 'say') this.held = { id: this.state.rows.at(-1)!.id, from: '', text: command.text, images }
            }
        }
        if (command.t !== 'viewing') this.rest()
        this.publish()
    }

    private handle(event: msgOut) {
        const streaming = event.t === 'toolResult' || event.t === 'delta' && !!(event.think || event.response)
        switch (event.t) {
            case 'ready':
                this.ready = true
                this.held = undefined
                for (const command of this.queue.splice(0)) this.send(command)
                this.deliver()
                break
            case 'session': {
                const switched = this.session === event.id && this.spec !== event.spec
                this.session = event.id; this.spec = event.spec; this.state.spec = event.spec
                if (switched) this.save()   // a resumed chat keeps the model it was switched to
                if (event.fresh) {
                    if (!this.handover) this.row('note', 'the old session of this chat can not be resumed, so opencode starts a new one that can read the transcript')
                    this.handover = true
                    this.save()
                }
                break
            }
            case 'models': this.state.models = event.models; break
            case 'reply': this.row('user', event.text); this.state.buttonState = 'pending'; this.state.loop = this.wait > 0; break
            case 'delta': {
                // a notice outside a turn has no end event, so it must not look like a running reply
                if (this.state.buttonState !== 'send') this.state.buttonState = 'thinking'
                const text = event.think || event.response || '', kind = event.think ? 'think' : 'assistant'
                if (!text) break
                const last = this.state.rows.at(-1)
                if (last?.kind === kind && !this.ended && (!event.id || this.messageId === event.id)) last.text += text
                else this.row(kind, text)
                this.messageId = event.id
                this.ended = false
                break
            }
            case 'tool': {
                const text = toolLine(event.name, event.input), row = this.state.rows.findLast(r => r.id === event.id)
                // arguments can follow their call's row, even after the turn has ended
                if (row) row.text = text
                else { this.state.buttonState = 'thinking'; this.row('tool', text, event.id) }
                break
            }
            case 'toolResult': {
                const row = this.state.rows.findLast(r => r.id === event.id)
                if (row && event.status) row.status = event.status
                if (row && event.output !== undefined) row.output = event.output
                break
            }
            case 'note': {
                const row = event.id && this.state.rows.findLast(r => r.id === event.id)
                if (row) row.text = event.text
                else this.row('note', event.text, event.id)
                break
            }
            case 'plan': this.state.plan = event.entries; break
            case 'context': this.state.context = { used: event.used, size: event.size }; break
            case 'title': this.title = event.text; break
            case 'commands': this.state.commands = event.commands; break
            case 'ask': this.state.ask = { id: event.id, name: event.name }; break
            case 'askq':
                // a question that arrives after the turn ended leaves the tab idle; only a running turn is busy
                if (this.state.buttonState !== 'send') this.state.buttonState = 'thinking'
                this.state.askq = { id: event.id, title: event.title, questions: event.questions }
                break
            case 'dismiss':
                if (this.state.ask?.id === event.id) this.state.ask = null
                if (this.state.askq?.id === event.id) this.state.askq = null
                break
            case 'steerFailed': {
                const key = event.id ?? [...this.steering.keys()].at(-1)
                const pending = key === undefined ? undefined : this.steering.get(key)
                if (!pending) break
                this.steering.delete(key!)
                this.state.rows = this.state.rows.filter(row => row.id !== pending.id)
                this.enqueue(pending.from, pending.text, pending.images, true)
                this.deliver()
                break
            }
            case 'end': {
                this.ended = true
                this.stopping = false
                this.state.buttonState = 'send'
                if (![...this.clients].some(c => c.data.viewing)) this.state.unseen = true
                if (event.error) this.row('error', event.message ?? 'turn failed')
                this.save()
                this.deliver()
                break
            }
        }
        this.rest()
        this.publish(streaming)
    }

    get status() { return !this.agent.alive ? 'exited' : this.state.buttonState === 'send' ? 'idle' : 'working' }

    // a message from another agent joins the running turn, where the person's own ends it. queue waits for that turn to end, and interrupt ends it now
    receive(from: string, text: string, when?: 'queue' | 'interrupt') {
        const working = this.ready && this.status === 'working'   // checked first: delivering starts a turn
        this.state.loop = this.wait > 0
        // a turn that is stopping would take the message down with it
        if (working && !when && !this.stopping) {
            const id = crypto.randomUUID()
            this.row('peer', `${from}: ${text}`, id)
            this.steering.set(id, { id, from, text })
            this.send(this.say(`[message from ${from}]\n${text}`, [], true, id))
            this.save()
            this.rest()
            this.publish()
            return 'delivered'
        }
        const message = working && when === 'interrupt' ? this.interrupt(from, text) : this.enqueue(from, text, undefined, when === 'interrupt')
        this.deliver()
        this.rest()
        this.publish()
        return this.state.queued.includes(message) ? 'queued until it is ready' : 'delivered'
    }

    // ends the running turn, whatever it is waiting on, and starts the next with this
    private interrupt(from: string, text: string, images?: string[]) {
        const message = this.enqueue(from, text, images, !this.stopping)   // a second one goes behind the first
        if (!this.stopping) this.send({ t: 'stop' })
        this.stopping = true
        this.state.ask = this.state.askq = null
        return message
    }

    private enqueue(from: string, text: string, images?: string[], first = false) {
        const message = { id: crypto.randomUUID(), from, text, images }
        if (first) this.state.queued.unshift(message); else this.state.queued.push(message)
        this.save()   // the agent or the app may be gone before any turn ends
        return message
    }

    // what never reached the agent goes back to waiting
    private requeue() {
        const held = this.held
        if (!held) return
        this.held = undefined
        this.state.rows = this.state.rows.filter(row => row.id !== held.id)
        this.state.queued.unshift(held)
        this.save()
    }

    // one prompt takes as many as read clearly together: a slash command goes alone, and the person's bare text never follows an agent's
    private deliver() {
        const { queued } = this.state
        if (!queued.length || !this.ready || this.status !== 'idle') return
        let count = 1
        while (count < queued.length && !slash(queued[0]!) && !slash(queued[count]!) && (queued[count]!.from || !queued[count - 1]!.from)) count++
        const batch = queued.splice(0, count)
        for (const { from, text, images } of batch) this.row(from ? 'peer' : 'user', from ? `${from}: ${text}` : text, undefined, images)
        this.state.buttonState = 'pending'
        const parts = batch.map(({ from, text }) => from ? `[message from ${from}]\n${text}` : text)
        // each message's images go right after its own text
        this.send(this.say(parts.join('\n\n'), batch.flatMap((message, i) => this.pictures(message.images, parts.slice(0, i + 1).join('\n\n').length))))
        this.state.loop = this.wait > 0   // the agent may have ended it while these were waiting
        this.save()   // or reopening the chat would send these again
    }

    // anything that happens starts the wait over
    private rest() {
        clearTimeout(this.timer)
        if (this.state.loop && !this.closing) this.timer = setTimeout(() => this.wake(), this.wait * 60_000)
    }

    private wake() {
        if ([...this.clients].some(client => client.data.drafting)) return this.rest()
        // busy, or waiting on an answer: whatever ends that starts the wait over
        if (!this.ready || this.status !== 'idle' || this.state.ask || this.state.askq) return
        const text = `Continue any unfinished work that does not need an answer from the user. If nothing is left, end your loop: osmium's agent tool (osmium_agent), action end_loop.`
        this.state.queued.push({ id: crypto.randomUUID(), from: 'osmium', text })
        this.deliver()
        this.publish()
    }

    endLoop() { this.state.loop = false; this.rest(); this.save(); this.publish() }

    private pictures(names: string[] = [], at: number): Picture[] {
        return names.map(name => ({ at, path: this.chats.image(name), mimeType: `image/${name.split('.')[1]}` }))
    }

    private say(text: string, images: Picture[], steer = false, id?: string): msgIn {
        const primed = this.prime(text), shift = primed.length - text.length   // the primer goes in front, so the images move along
        return { t: 'say', text: primed, images: images.length ? images.map(image => ({ ...image, at: image.at + shift })) : undefined,
            ...(steer ? { steer: true } : {}), ...(id ? { id } : {}) }
    }

    // a session that began again is told, with the first words it gets, where the chat so far is kept
    private send(message: msgIn) {
        if (this.handover && message.t === 'say' && !message.text.startsWith('/')) {
            this.handover = false
            message = { ...message, text: `${message.text}\n\n<osmium>\nThis chat began in a session that can not be resumed, so you have none of it. Its transcript is ${this.chats.file(this.id).name} (JSON; rows holds each kind and text). Read what you need of it before answering.\n</osmium>` }
            this.save()
        }
        this.agent.send(message)
    }

    private prime(text: string) {
        if (this.primed || text.startsWith('/')) return text   // a slash command only works at the very start
        this.primed = true
        return primer(this.name, this.url, this.wait > 0) + text
    }

    // an empty title goes back to the default
    rename(title: string) { this.state.title = title; this.save(); this.publish() }

    private save() {
        const saved = { id: this.id, cwd: this.cwd, name: this.name, parent: this.parent, session: this.session, spec: this.spec, effort: this.effort, title: this.title, renamed: this.state.title, loop: this.state.loop, rows: structuredClone(this.state.rows), queued: structuredClone(this.state.queued), handover: this.handover || undefined }
        // one failed save must not stop the later ones
        this.saving = this.saving.then(() => this.chats.save(saved)).catch(error => console.error('could not save chat', this.id, error))
    }

    // saves the chat and leaves the agent running. undefined when it is not far enough to be left
    async keep(): Promise<KeptSession | undefined> {
        const agent = this.ready ? this.agent.keep?.() : undefined
        this.closing = true
        clearTimeout(this.timer)
        this.requeue()
        this.save()
        await this.saving
        if (!agent) return
        const { rows, ...state } = this.state, { session, spec, title, messageId, ended, stopping, primed, handover } = this
        return { state, ids: rows.map(row => row.id), session, spec, title, messageId, ended, stopping, primed, handover, agent }
    }

    async close() {
        this.closing = true
        for (const meta of this.sent.values()) if (meta.timer) clearTimeout(meta.timer)
        this.sent.clear()
        clearTimeout(this.timer)   // a stopped agent is not woken
        this.requeue()
        this.save()   // mid-turn rows, the session id and the queue are kept as they are now
        try { await this.agent.close() } finally { await this.saving }
    }
}
