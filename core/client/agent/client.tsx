/** @jsxImportSource preact */
import { render } from "preact"
import { memo } from "preact/compat"
import { useEffect, useLayoutEffect, useRef, useState } from "preact/hooks"
import { marked } from "marked"
import DOMPurify from "dompurify"
import type { Command, Row, Settings, State, Update } from "../../types"
import { ModelPicker } from "./picker"
import { PHOTO, coarse, onBack, touches } from "../gestures"
import { agents, ask, dial, pc, pictures } from "../shell/pc"

declare global {
    interface Window {
        osmActive: (active: boolean) => void
        osmFont: (size: number) => void
        osmModels?: () => void
        osmResume?: () => void
    }
}

void window.parent.location.href // throws, and so stops here, when another site frames this page
const settings: Pick<Settings, 'mono' | 'size'> = await ask('/settings').then(r => r.json())
const params = new URLSearchParams(location.search)
const chat = { id: params.get('id')!, cwd: params.get('cwd')!, spec: params.get('spec') ?? '' }
// the shell around this page is its same-origin parent
const post = (message: object) => window.parent.postMessage({ agent: chat.id, ...message }, location.origin)
document.documentElement.style.setProperty('--mono', JSON.stringify(settings.mono))
const setFont = (size: number) => document.documentElement.style.setProperty('--agent-size', `${size}px`)
setFont(settings.size)
window.osmFont = setFont

const escapeHTML = (text: string) => { const span = document.createElement('span'); span.textContent = text; return span.innerHTML }
marked.use({ renderer: {
    html: ({ text }) => escapeHTML(text),
    // only pictures the server keeps: one from another site would tell that site it was read
    image: ({ text, href }) => /^\/images\/[\w-]+\.(png|jpe?g|gif|webp)$/.test(href) ? `<img src="${href}" alt="${escapeHTML(text).replaceAll('"', '&quot;')}">` : escapeHTML(text),
} })

const inline = (text: string) => DOMPurify.sanitize(marked.parseInline(text, { async: false }))
// parseInline leaves tables as pipes and headings as hashes and joins the lines of a code block, so they are cut out and rendered apart from the text around them
function splitBlocks(text: string) {
    if (!/\||^ {0,3}(#{1,6}[ \t]|```|~~~)/m.test(text)) return
    const source = text.replace(/\r\n?/g, '\n')
    // lists stay as text, so to find tables their markers are read as headings: else a list swallows a table below it
    const flat = source.replace(/^[ \t]*(?:[-*+]|\d{1,9}[.)])(?=[ \t]+(?!```|~~~)[^|\n]*$)/gm, marker => '#'.padEnd(marker.length))
    const parts: { table?: boolean; code?: boolean; level?: number; html: string }[] = []
    let from = 0, at = 0
    const plain = (to: number) => {
        let chunk = source.slice(from, to)
        if (parts.length) chunk = chunk.replace(/^[^\S\n]*\n/, '') // a block already ends its line
        if (chunk && (to < source.length || chunk.trim())) parts.push({ html: inline(chunk) })
    }
    for (const token of marked.lexer(flat)) {
        const start = flat.indexOf(token.raw, at)
        if (start < 0) continue
        at = start + token.raw.length
        const code = token.type === 'code' && token.codeBlockStyle !== 'indented'
        const table = token.type === 'table' && token.raw.includes('|')
        // the list markers above were read as headings too, so the source says which are real
        const level = token.type === 'heading' && /^ {0,3}(#{1,6})[ \t]/.exec(source.slice(start, at))?.[1]!.length || undefined
        if (!table && !level && !code) continue
        plain(start)
        // from the source, since list markers inside were swapped too. the closing fence is missing while a reply streams
        parts.push(code ? { code, html: escapeHTML(source.slice(start, at).replace(/^.*\n?/, '').replace(/(^|\n) {0,3}(`{3,}|~{3,})\s*$/, '')) } : table ? { table, html: DOMPurify.sanitize(marked.parser([token])) } : { level, html: inline((token as { text: string }).text) })
        from = start + token.raw.trimEnd().length
    }
    if (!parts.length) return
    plain(source.length)
    return parts
}

// the first message on a socket is the full state; each later one keeps the rows before `from` and replaces the rest
function applyUpdate(state: State, message: State | Update): State {
    if ('rows' in message) return message
    const { from, tail, ...rest } = message
    return { ...state, ...rest, rows: [...state.rows.slice(0, from), ...tail] }
}

function RowViewInner({ row }: { row: Row }) {
    const [open, setOpen] = useState(false)
    if (row.kind === 'assistant') {
        const parts = splitBlocks(row.text)
        // separate elements, so a table keeps its sideways scroll while the reply streams
        return <div class="row assistant" onClick={event => {
            const link = (event.target as Element).closest('a')
            if (!link) return
            // in the default browser: most sites refuse to be shown in a tab here
            if (/^https?:/i.test(link.getAttribute('href') ?? '')) { link.target = '_blank'; link.rel = 'noopener noreferrer' }
            else event.preventDefault()
        }} dangerouslySetInnerHTML={parts ? undefined : { __html: inline(row.text) }}>
            {parts?.map(part => {
                const Tag = (part.level ? `h${part.level}` : part.code ? 'pre' : 'div') as 'div'
                return <Tag class={part.table ? 'table' : undefined} dangerouslySetInnerHTML={{ __html: part.html }} />
            })}
        </div>
    }
    if (row.kind === 'tool') return <div class={`row tool-call ${row.status ?? ''}`}>
        <div class={`tool ${row.output ? 'has-output' : ''}`} onClick={() => setOpen(!open)}>{row.text}</div>
        {open && row.output && <pre class="tool-output">{row.output}</pre>}
    </div>
    if (row.kind === 'think') return <div class={`row think ${open ? 'open' : ''}`} onClick={() => setOpen(!open)}>{row.text.trim()}</div>
    return <div class={`row ${row.kind}`}>{row.text}<Pictures images={row.images} /></div>
}
const RowView = memo(RowViewInner)

// a sent row holds the names the server kept them under; one just sent from here still holds the data
function Pictures({ images }: { images?: string[] }) {
    return images ? <div class="pictures">{images.map(image => <img src={image.startsWith('data:') ? image : `/images/${image}`} alt="attached image" />)}</div> : null
}

// the four kinds agents take, told apart by how their base64 starts, since a file's name can lie about it
const kinds: [string, string][] = [['iVBOR', 'png'], ['/9j/', 'jpeg'], ['R0lG', 'gif'], ['UklG', 'webp']]
async function picture(file: File) {
    const url = await new Promise<string>((resolve, reject) => {
        const reader = new FileReader()
        reader.onload = () => resolve(reader.result as string)
        reader.onerror = () => reject(reader.error)
        reader.readAsDataURL(file)
    })
    const image = new Image()
    image.src = url
    await image.decode()   // throws for a file that is not really a picture
    const data = url.slice(url.indexOf(',') + 1), kind = kinds.find(([start]) => data.startsWith(start))?.[1]
    const scale = coarse ? Math.min(1, PHOTO / Math.max(image.naturalWidth, image.naturalHeight)) : 1
    if (kind && scale === 1) return `data:image/${kind};base64,${data}`
    // anything else the browser can show, such as a bmp, goes as a png
    const canvas = document.createElement('canvas')
    canvas.width = Math.round(image.naturalWidth * scale); canvas.height = Math.round(image.naturalHeight * scale)
    canvas.getContext('2d')!.drawImage(image, 0, 0, canvas.width, canvas.height)
    return canvas.toDataURL(`image/${kind ?? 'png'}`)
}

function Questions({ ask, send }: { ask: NonNullable<State['askq']>; send: (command: Command) => void }) {
    const [picks, setPicks] = useState<Record<string, string[]>>({})
    const complete = ask.questions.every(q => q.required === false || picks[q.id ?? q.question]?.length)
    const toggle = (question: string, label: string, multi = false) => setPicks(old => {
        const selected = old[question] ?? []
        return { ...old, [question]: !multi ? [label] : selected.includes(label) ? selected.filter(v => v !== label) : [...selected, label] }
    })
    return <form class="questions bar" onSubmit={event => {
        event.preventDefault()
        if (complete) send({ t: 'answer', id: ask.id, answers: picks })
    }}>
        {ask.title && <div>{ask.title}</div>}
        {ask.questions.map(q => <div class="question" key={q.id ?? q.question}>
            {q.header && <div class="question-header">{q.header}</div>}
            <div>{q.question}</div>
            <div class="options">{q.options.map(option => <button type="button" class={`option ${picks[q.id ?? q.question]?.includes(option.value ?? option.label) ? 'selected' : ''}`}
                aria-pressed={picks[q.id ?? q.question]?.includes(option.value ?? option.label) ?? false} onClick={() => toggle(q.id ?? q.question, option.value ?? option.label, q.multiSelect)}>
                <span>{option.label}</span>{option.description && <small>{option.description}</small>}
            </button>)}</div>
            {(!q.options.length || q.freeform) && <input aria-label={q.question} placeholder={q.options.length ? 'or type an answer' : ''}
                value={q.options.some(o => (o.value ?? o.label) === picks[q.id ?? q.question]?.[0]) ? '' : picks[q.id ?? q.question]?.[0] ?? ''}
                onInput={event => { const value = event.currentTarget.value; setPicks(old => ({ ...old, [q.id ?? q.question]: value ? [value] : [] })) }} />}
        </div>)}
        <div class="actions"><button type="button" onClick={() => send({ t: 'cancel' })}>cancel</button><button type="button" onClick={() => send({ t: 'answer', id: ask.id, answers: null })}>skip</button><button class="default-action" disabled={!complete}>submit</button></div>
    </form>
}

function Surface({ id, cwd, spec = '', active, status }: { id: string; cwd: string; spec?: string; active: boolean; status: (state: State) => void }) {
    const [state, setState] = useState<State>({ id, name: '', title: '', cwd, rows: [], queued: [], buttonState: 'send', ask: null, askq: null, unseen: false, loop: false, models: null, plan: [], context: null, commands: [] })
    const stateRef = useRef(state)
    const writeState = (next: State) => { stateRef.current = next; setState(next) }
    const changeState = (change: (old: State) => State) => writeState(change(stateRef.current))
    const [optimisticRows, setOptimisticRows] = useState<Row[]>([])
    const [picking, setPicking] = useState(false), [attaching, setAttaching] = useState(false)
    const [input, setInput] = useState('')
    const [images, setImages] = useState<string[]>([])   // data urls, waiting to be sent
    const [problem, setProblem] = useState('')
    const reading = useRef(0), lost = useRef(false), drafted = useRef(false), optimistic = useRef(new Set<string>()), clickSent = useRef(0)
    const scroller = useRef<HTMLDivElement>(null), field = useRef<HTMLTextAreaElement>(null)
    const composer = useRef<HTMLFormElement>(null), gallery = useRef<HTMLInputElement>(null), camera = useRef<HTMLInputElement>(null)
    // on a phone focus brings the keyboard up over half the page, so there only a tap on the field does it
    const refocus = () => { if (!coarse) field.current?.focus() }
    const atBottom = useRef(true), first = useRef(true), visible = useRef(active)
    const transport = useRef<(command: Command) => void>(() => {})
    visible.current = active

    useEffect(() => {
        let gone = false, socket: WebSocket, retry: ReturnType<typeof setTimeout>, wait = 250
        const pending: Command[] = []
        transport.current = command => socket.readyState === WebSocket.CONNECTING ? void pending.push(command) : socket.send(JSON.stringify(command))
        const connect = () => {
            if (gone) return
            socket = dial('/session', { id, cwd, ...(spec ? { spec } : {}) })
            socket.onopen = () => {
                transport.current({ t: 'viewing', active: visible.current })
                if (lost.current) { lost.current = false; setProblem(''); if (drafted.current) transport.current({ t: 'draft', on: true }) }
                wait = 250
                pending.splice(0).forEach(transport.current)
            }
            // the full state arrives on connecting, then only changed rows; optimistic rows wait apart until the server answers
            socket.onmessage = event => {
                const next = applyUpdate(stateRef.current, JSON.parse(event.data))
                optimistic.current.clear()
                setOptimisticRows([])
                writeState(next)
                status(next)
            }
            // the server has gone: keep trying, and a new one resumes the chat. 4000 means it stopped this agent on purpose, and the shell says when it runs again
            socket.onclose = event => {
                if (!lost.current) {
                    lost.current = true
                    changeState(old => ({ ...old, buttonState: 'send' }))
                    setOptimisticRows(old => [...old, { id: crypto.randomUUID(), kind: 'error', text: 'agent disconnected' }])
                }
                if (event.code === 4000) window.osmResume = () => { window.osmResume = undefined; connect() }
                else retry = setTimeout(() => void pc.ready().then(connect), wait = Math.min(wait * 2, 5000))
            }
        }
        connect()
        return () => { gone = true; clearTimeout(retry); socket.onclose = null; socket.close() }
    }, [id])

    useLayoutEffect(() => {
        transport.current({ t: 'viewing', active })
        if (active) refocus()
    }, [active])
    // a message still being written holds the loop's next wake-up off
    const drafting = !!input || images.length > 0
    drafted.current = drafting
    useEffect(() => { transport.current({ t: 'draft', on: drafting }) }, [drafting])

    // before paint, like the focus above: a key pressed right after the page appears must not be lost
    useLayoutEffect(() => {
        if (!active) { setPicking(false); setAttaching(false); return }
        const toggle = () => setPicking(old => { if (old) refocus(); return !old })
        const down = (event: KeyboardEvent) => {
            if (!event.altKey || event.ctrlKey || event.code !== 'KeyM') return
            event.preventDefault()
            if (!event.repeat) toggle()
        }
        window.osmModels = toggle
        window.addEventListener('keydown', down)
        return () => { window.osmModels = undefined; window.removeEventListener('keydown', down) }
    }, [active])
    const closePicker = () => { setPicking(false); refocus() }
    useLayoutEffect(() => {
        if (coarse && (picking || attaching)) return onBack(() => { setPicking(false); setAttaching(false) }, [...new Set([window, window.parent])])
    }, [picking, attaching])

    const rows = optimisticRows.length ? [...state.rows, ...optimisticRows] : state.rows
    const lastText = rows.at(-1)?.text
    useLayoutEffect(() => {
        if (first.current || atBottom.current) scroller.current!.scrollTop = scroller.current!.scrollHeight
        if (rows.length) first.current = false
    }, [lastText, rows.length, state.queued.length])
    // coming back from the sidebar, as in the editor
    useEffect(() => {
        const focused = () => { if (document.activeElement === document.body) refocus() }
        window.addEventListener('focus', focused)
        return () => window.removeEventListener('focus', focused)
    }, [])
    // a growing composer or a new bar shrinks the transcript, and images grow it as they load: neither may hide its end
    useEffect(() => {
        const resize = new ResizeObserver(() => { if (atBottom.current) scroller.current!.scrollTop = scroller.current!.scrollHeight })
        resize.observe(scroller.current!)
        resize.observe(scroller.current!.firstElementChild!)
        return () => resize.disconnect()
    }, [])

    // enter interrupts a running turn; ctrl/cmd+enter queues for its end
    function say(queue = false) {
        const text = input.trim(), id = crypto.randomUUID(), attached = images.length ? images : undefined
        if (reading.current || (!text && !attached)) return false
        if (lost.current) { setProblem('not sent: the agent is disconnected'); return false }
        transport.current({ t: 'say', text, images: attached, ...(queue ? { queue: true } : {}) })
        optimistic.current.add(id)
        const held = queue && stateRef.current.buttonState !== 'send'
        changeState(old => held
            ? { ...old, queued: [...old.queued, { id, from: '', text, images: attached }] }
            : { ...old, buttonState: old.buttonState === 'send' ? 'pending' : old.buttonState })
        if (!held) setOptimisticRows(old => [...old, { id, kind: 'user', text, images: attached }])
        setInput(''); setImages([]); setProblem('')
        return true
    }
    function unqueue(message: State['queued'][number]) {
        transport.current({ t: 'unqueue', id: message.id })
        if (!input) { setInput(message.text); refocus() }
    }
    function paste(event: ClipboardEvent) {
        const files = [...event.clipboardData!.files].filter(file => file.type.startsWith('image/'))
        // copied cells and documents carry a picture of themselves beside their text, and it is the text that is meant
        if (!files.length || event.clipboardData!.getData('text/plain')) return
        event.preventDefault()
        attach(files)
    }
    function attach(files: File[]) {
        setProblem('')
        reading.current++   // sending waits, so a quick enter cannot leave these behind
        void Promise.allSettled(files.map(picture)).then(read => {
            reading.current--
            setImages(old => [...old, ...read.flatMap(r => r.status === 'fulfilled' ? [r.value] : [])])
            if (read.some(r => r.status === 'rejected')) setProblem('could not read that image')
        })
    }
    function sendOrStop(event: Event) {
        event.preventDefault()
        const now = Date.now()
        if (now - clickSent.current < 400) return refocus()
        if (state.buttonState !== 'send' && !input.trim() && !images.length) transport.current({ t: 'stop' })
        else if (say()) { clickSent.current = now; if (coarse) field.current?.blur() }   // the reply gets the whole screen
        refocus()   // left on the button, which turns into stop, a space would press it
    }
    const model = (state.models?.list.find(model => model.value === state.models!.current)?.name ?? state.spec ?? '').split('/').at(-1)
    const about = [model, state.models?.effort?.current, state.context?.size && `${Math.round(state.context.used / state.context.size * 100)}%`, /Mac/.test(navigator.platform) ? '⌥M' : 'alt+M']
    const slash = /^\/\S*$/.test(input) ? state.commands.filter(c => c.name.startsWith(input.slice(1))).slice(0, 8) : []
    const complete = (name: string) => { setInput(`/${name} `); field.current?.focus() }
    // a long press on send queues, as ctrl+enter does
    const hold = useRef(() => {})
    hold.current = () => { if (drafting && say(true)) field.current?.blur() }
    useEffect(() => {
        if (coarse) touches(window, { hold: at => composer.current?.contains(at) && at.closest('.send') ? () => hold.current() : undefined })
    }, [])
    const chosen = (event: Event & { currentTarget: HTMLInputElement }) => {
        const files = [...event.currentTarget.files!]
        event.currentTarget.value = ''   // so the same picture can be chosen again
        if (files.length) attach(files)
    }
    return <section class={`surface ${active ? 'active' : ''}`} aria-hidden={!active} inert={!active}>
        <div class="transcript" ref={scroller} onScroll={() => {
            const view = scroller.current!
            atBottom.current = view.scrollTop >= view.scrollHeight - view.clientHeight - 24
        }}><div class="rows">
            {rows.map(row => <RowView key={row.id} row={row} />)}
            {state.queued.map(message => <div key={message.id} class="row queued">{message.from && `${message.from}: `}{message.text}
                {!message.from && !optimistic.current.has(message.id) && <button type="button" class="unqueue" aria-label="×" onClick={() => unqueue(message)} />}
                <Pictures images={message.images} /></div>)}
        </div></div>
        {state.ask && <div class="permission bar"><span>allow {state.ask.name}?</span><div class="actions">
            <button onClick={() => transport.current({ t: 'perm', id: state.ask!.id, allow: false })}>deny</button>
            <button class="default-action" onClick={() => transport.current({ t: 'perm', id: state.ask!.id, allow: true })}>allow</button>
        </div></div>}
        {state.askq && <Questions key={state.askq.id} ask={state.askq} send={command => transport.current(command)} />}
        {picking && <div class="shade" onClick={closePicker} />}
        {picking && <ModelPicker models={state.models} spec={state.spec || spec} busy={state.buttonState !== 'send'} hasMessages={rows.length > 0}
            send={command => transport.current(command)} close={closePicker} />}
        {state.plan.some(e => e.status !== 'completed') && <ol class="plan bar">{state.plan.map(e => <li class={e.status}>{e.content}</li>)}</ol>}
        {!!slash.length && <div class="commands bar">{slash.map(c => <button type="button" onClick={() => complete(c.name)}><span>/{c.name}</span><small>{c.description}</small></button>)}</div>}
        {/* outside the form, so enter on a remove button presses it instead of sending */}
        {(images.length > 0 || problem) && <div class="attached">
            {images.map((image, i) => <div key={i}>
                <img src={image} alt="pasted image" />
                <button type="button" aria-label="remove image" onClick={() => { setImages(old => old.filter((_, at) => at !== i)); refocus() }}>×</button>
            </div>)}
            {problem && <span class="error">{problem}</span>}
        </div>}
        {/* enter sends, interrupting a running turn; ctrl/cmd+enter queues; shift+enter is a new line. stopping takes a click on an empty box */}
        <form class="composer" ref={composer} onSubmit={sendOrStop} onMouseDown={event => {
            if (coarse && event.target !== field.current) event.preventDefault()   // a button leaves the keyboard as it is
        }} onKeyDown={event => {
            if (event.key === 'Tab' && !event.shiftKey && slash[0] && event.target === field.current) { event.preventDefault(); complete(slash[0].name); return }
            // safari reports the enter that ends an ime composition only as key code 229
            if (event.key !== 'Enter' || event.isComposing || event.keyCode === 229 || (event.shiftKey && event.target === field.current)) return
            if (coarse && !event.ctrlKey && !event.metaKey) return   // a phone has no shift+enter, and has a send button
            event.preventDefault()
            say(event.ctrlKey || event.metaKey)
        }}>
            <div class="field" data-value={input}><textarea ref={field} rows={1} placeholder={model && !coarse ? about.filter(Boolean).join(' · ') : 'message'} aria-label="message" value={input} onInput={event => setInput(event.currentTarget.value)} onPaste={paste} autoComplete={coarse ? 'on' : 'off'} spellcheck={coarse} /></div>
            {/* android offers no camera for a plain picture input, so each has its own */}
            {coarse && <>
                <input ref={gallery} type="file" accept="image/*" multiple hidden onChange={chosen} />
                <input ref={camera} type="file" accept="image/*" capture="environment" hidden onChange={chosen} />
                <button type="button" class="attach" aria-label="attach a picture" aria-expanded={attaching} onClick={() => setAttaching(old => !old)}>+</button>
                {attaching ? [['camera', camera], ['gallery', gallery]].map(([name, from]) =>
                    <button key={name} type="button" onClick={() => { setAttaching(false); (from as typeof camera).current!.click() }}>{name as string}</button>)
                    : <button type="button" class="model" aria-label="model" onClick={() => setPicking(old => !old)}>{model || 'model'}</button>}
            </>}
            {state.loop && <button type="button" class="loop" aria-label="end loop" title="end loop"
                onClick={() => { void agents({ action: 'end_loop', name: id }); refocus() }}>loop ×</button>}
            {coarse && drafting && state.buttonState !== 'send' && <button type="button" class="queue" title="send when this turn ends" onClick={() => hold.current()}>queue</button>}
            <button class="send">{state.buttonState}</button>
        </form>
    </section>
}

function App() {
    const [active, setActive] = useState(false)
    const status = (state: State) => post({ busy: state.buttonState !== 'send', unseen: state.unseen, name: state.name, title: state.title, model: state.models?.current })
    useEffect(() => { window.osmActive = setActive; post({ ready: true }) }, [])
    return <main class="viewer"><Surface {...chat} active={active} status={status} /></main>
}
pictures()
render(<App />, document.getElementById('app')!)
