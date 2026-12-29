// the shell on a phone: a bar across the top, and fingers in place of the alt key. client.ts starts this only where the pointer is coarse
import type { Terminal } from '@xterm/xterm'
import type { Tab } from './client'
import { COAST, FLICK, GONE, HOLD, NOTCH, REPEAT, SIZES, SWIPE, onBack, scrolls, touches, type Drag } from '../gestures'
import './touch.css'
import { agents, ask, pc } from './pc'

// every agent alive on the pc, whichever window it belongs to
export type Running = { id: string; name: string; title: string; cwd: string; model: string; busy: boolean; status: string; parentId?: string }
type Sized = keyof typeof SIZES
type Shell = {
    aside: HTMLElement; sizes: Record<string, number>
    tabs(): Tab[]; current(): Tab | undefined; shown(): boolean; renaming(): boolean
    titled(tab: Tab): string; mark(tabs: Tab[]): HTMLElement | undefined
    sidebar(on: boolean): void; menu(): void; step(offset: number): void; rename(tab: Tab): void; remove(tab: Tab): void
    resize(type: Tab['type'], size: number): number; draw(): void
}

const make = <K extends keyof HTMLElementTagNameMap>(tag: K, className = '', ...inside: (string | Node)[]) => {
    const el = document.createElement(tag)
    el.className = className; el.append(...inside)
    return el
}
const button = (className: string, label: string, click: (event: MouseEvent) => void, ...inside: (string | Node)[]) => {
    const el = make('button', className, ...inside)
    el.type = 'button'; el.onclick = click
    if (label) el.setAttribute('aria-label', label)
    el.onmousedown = event => event.preventDefault() // the keyboard stays as it is, up or down
    return el
}
const svg = (path: string) => { const span = make('span', 'icon'); span.innerHTML = `<svg viewBox="0 0 16 16"><path d="${path}"/></svg>`; return span }

export function touch(shell: Shell) {
    const { aside } = shell
    aside.onmouseleave = document.documentElement.onmouseleave = null // a tap elsewhere is not a mouse leaving
    Object.assign(shell.sizes, SIZES, JSON.parse(localStorage.sizes ?? '{}'))
    if (!pc.name) void navigator.serviceWorker?.register('/sw.js', { updateViaCache: 'none' }).catch(() => {}) // only https and localhost have one

    // the frame of the tab on screen, unless it is shut in an origin of its own
    const page = () => { try { const frame = shell.current()?.el.querySelector('iframe')?.contentWindow; return frame?.document ? frame : undefined } catch { return undefined } }
    // nothing holds the keyboard up, or gets it back when what is about to open closes
    const rest = () => {
        for (const held of [page()?.document, document]) (held?.activeElement as HTMLElement | null)?.blur?.()
        window.focus()
    }

    // the top bar
    const name = make('span'), title = button('title', '', () => { const tab = shell.current(); if (tab) sheet(tab) }, name, svg('m4 6 4 4 4-4'))
    const tabs = button('tabs', 'tabs', () => shell.sidebar(true), svg('M2 4h12M2 8h12M2 12h12'))
    // the editor has no other way to save without a ctrl key
    const save = button('save', '', () => page()?.document.querySelector('.cm-content')?.dispatchEvent(
        new KeyboardEvent('keydown', { key: 's', code: 'KeyS', keyCode: 83, ctrlKey: true, bubbles: true, cancelable: true })), 'save')
    const bar = make('header', '', tabs, title, save, button('add', 'new tab', shell.menu, svg('M8 2v12M2 8h12'))), scrim = make('div')
    bar.id = 'bar'; scrim.id = 'scrim'; scrim.onclick = () => shell.sidebar(false)
    document.body.prepend(bar); aside.before(scrim)

    const swipe = (): Drag => ({
        move(by) { title.style.transition = 'none'; title.style.transform = `translateX(${by * .6}px)`; title.style.opacity = String(1 - Math.min(.7, Math.abs(by) / 200)) },
        end(by, speed) {
            const go = shell.tabs().length > 1 && (Math.abs(by) > SWIPE || Math.abs(speed) > FLICK && speed * by > 0)
            if (go) { shell.step(by < 0 ? 1 : -1); title.style.transform = `translateX(${Math.sign(by) * -60}px)`; title.style.opacity = '0'; void title.offsetWidth }
            title.style.transition = title.style.transform = title.style.opacity = ''
        },
    })

    // the sidebar under a finger. where it is let go, or thrown, decides whether it stays
    const pull = (): Drag => {
        const from = shell.shown() ? aside.offsetWidth : 0, wide = aside.offsetWidth
        const place = (by: number) => Math.min(wide, Math.max(0, from + by))
        document.body.classList.add('pulling')
        return {
            move(by) { aside.style.transform = `translateX(${place(by) - wide}px)`; scrim.style.opacity = String(place(by) / wide) },
            end(by, speed) {
                const open = speed > FLICK || speed > -FLICK && place(by) > wide / 2
                document.body.classList.remove('pulling')
                aside.style.transform = scrim.style.opacity = ''
                shell.sidebar(open)
            },
        }
    }

    // a terminal keeps no scroll position the browser could move, so a drag turns its lines
    let coasting = 0
    const terms = new WeakMap<Element, Terminal>()
    const turn = (term: Terminal, box: Element): Drag => {
        const mouse = term.modes.mouseTrackingMode !== 'none', line = term.element!.clientHeight / term.rows * (mouse ? NOTCH : 1)
        const { left, top, width, height } = box.getBoundingClientRect()
        let turned = 0
        const to = (by: number) => {
            const lines = Math.trunc(by / line) - turned
            turned += lines
            if (!lines) return
            if (!mouse && term.buffer.active.type === 'normal') return term.scrollLines(-lines)
            // a full screen program scrolls itself, by the wheel
            for (let i = 0; i < Math.abs(lines); i++) term.element!.dispatchEvent(new WheelEvent('wheel', { deltaY: -Math.sign(lines), deltaMode: 1, clientX: left + width / 2, clientY: top + height / 2, bubbles: true, cancelable: true }))
        }
        return { move: to, end(by, speed) {
            let last = performance.now()
            const coast = (now: number) => {
                by += speed * (now - last); speed *= COAST ** (now - last); last = now
                to(by)
                if (Math.abs(speed) > .03) coasting = requestAnimationFrame(coast)
            }
            if (Math.abs(speed) > FLICK / 4) coasting = requestAnimationFrame(coast)
        } }
    }

    const blocked = () => shell.renaming() || !!document.querySelector('dialog[open]')
    // our own pages get the same gestures as the shell; a finger's distances are the same in either
    function watch(target: Window) {
        if (target !== window) target.document.head.append(make('style', '', 'html { overscroll-behavior: none; touch-action: pan-y }'))
        target.addEventListener('touchstart', () => cancelAnimationFrame(coasting), { passive: true, capture: true })
        touches(target, {
            x(toward, at) {
                if (blocked()) return
                if (at.closest('#bar')) return swipe()
                if (toward > 0 !== shell.shown() && !scrolls(at, toward)) return pull()
            },
            y(_, at) {
                const box = at.closest('.term'), term = box && terms.get(box)
                if (term) return turn(term, box)
            },
            pinch() {
                const type = shell.current()?.type
                if (blocked() || shell.shown() || !type || type === 'web') return
                const from = shell.sizes[type]!
                return { move: ratio => { const next = Math.round(from * ratio); if (next !== shell.sizes[type]) shell.resize(type, next) }, end: keep }
            },
            hold(at) {
                const id = at.closest<HTMLElement>('aside [data-tab]')?.dataset.tab, tab = at.closest('#bar .title') ? shell.current() : shell.tabs().find(tab => tab.id === id)
                if (tab && !shell.renaming()) return () => sheet(tab)
            },
        })
    }
    const keep = () => { localStorage.sizes = JSON.stringify(Object.fromEntries(Object.keys(SIZES).map(type => [type, shell.sizes[type]]))) }

    // everything about one tab, and a button for each gesture that has no other
    const dialog = make('dialog', 'tab')
    dialog.onclick = event => { if (event.target === dialog) dialog.close() }
    document.body.append(dialog)
    function sheet(tab: Tab) {
        rest()
        const item = (text: string, click: () => void, hint = '') => button('', '', () => { dialog.close(); click() }, make('span', '', text), make('kbd', '', hint))
        const rows: HTMLElement[] = [make('p', '', shell.titled(tab))]
        if (tab === shell.current() && !shell.shown()) {
            if (shell.tabs().length > 1) rows.push(make('div', '', item('previous', () => shell.step(-1)), item('next', () => shell.step(1))))
            if (tab.type !== 'web') {
                const type = tab.type as Sized, size = make('output', '', String(shell.sizes[type]))
                const bump = (by: number) => () => { size.textContent = String(shell.resize(type, shell.sizes[type]! + by)); keep() }
                rows.push(make('div', '', button('', 'smaller text', bump(-1), 'a−'), size, button('', 'larger text', bump(1), 'a+')))
            }
        }
        rows.push(item('rename', () => shell.rename(tab)), item('close', () => shell.remove(tab), tab.type === 'agent' ? 'stops the agent' : tab.type === 'term' ? 'ends the shell' : ''))
        dialog.replaceChildren(...rows)
        dialog.showModal()
        rest() // rather than on its first button
    }

    // agents of other windows. listed only while they have no tab here
    let running: Running[] = []
    const look = async () => {
        running = await agents({ action: 'list' }).then(r => r.json()).then(r => (r.agents as Running[]).filter(agent => agent.status !== 'stopped')).catch(() => [])
        shell.draw()
    }

    // the keys a phone's keyboard lacks, for one terminal
    const typing = new WeakMap<Terminal, (input: string) => string>()
    let tall = 0, across = 0
    const keyboard = () => {
        if (across !== innerWidth) { across = innerWidth; tall = 0 }
        tall = Math.max(tall, innerHeight)
        return innerHeight < tall - 120
    }
    addEventListener('resize', keyboard); keyboard()
    function term(tab: Tab, term: Terminal) {
        const box = tab.el.querySelector('.term')!, field = term.textarea!, sticky = { ctrl: false, alt: false }
        let composing = ''
        field.autocomplete = 'off' // with it android's keyboard makes no suggestions
        terms.set(box, term)
        const arm = (which: 'ctrl' | 'alt', on: boolean) => { sticky[which] = on; held[which].setAttribute('aria-pressed', String(on)) }
        const release = () => { arm('ctrl', false); arm('alt', false) }
        // android's keyboards hold a word back until it is finished. a key from this row comes after what was typed before it
        const flush = () => {
            const word = composing
            if (!word) return
            composing = ''
            field.blur(); field.value = ''; field.focus()
            term.input(word)
        }
        const arrow = (letter: string) => () => {
            const with_ = 1 + (sticky.alt ? 2 : 0) + (sticky.ctrl ? 4 : 0)
            term.input(with_ > 1 ? `\x1b[1;${with_}${letter}` : `\x1b${term.modes.applicationCursorKeysMode ? 'O' : '['}${letter}`)
        }
        const key = (label: string, press: () => void, text: string | Node = label, repeats = false) => {
            const el = button('', label, () => { flush(); press(); if (repeats) release() }, text)
            let timer: ReturnType<typeof setTimeout> | undefined, repeated = false
            const again = () => { repeated = true; press(); timer = setTimeout(again, REPEAT) }
            if (repeats) {
                el.ontouchstart = () => { repeated = false; timer = setTimeout(again, HOLD) }
                el.ontouchend = el.ontouchcancel = event => {
                    clearTimeout(timer)
                    if (!repeated) return
                    release() // ctrl and alt last as long as the finger does
                    if (event.cancelable) event.preventDefault() // or a click would add one more
                }
            }
            return el
        }
        const plain = (input: string) => () => { const prefix = sticky.alt ? '\x1b' : ''; release(); term.input(prefix + input) }
        const held = { ctrl: key('ctrl', () => arm('ctrl', !sticky.ctrl)), alt: key('alt', () => arm('alt', !sticky.alt)) }
        const paste = key('paste', () => {
            release()
            navigator.clipboard.readText().then(text => term.paste(text)).catch(() => {
                paste.textContent = 'blocked'
                setTimeout(() => { paste.textContent = 'paste' }, 1500)
            })
        })
        const keys = make('div', 'keys', key('esc', plain('\x1b')), key('tab', plain('\t')), held.ctrl, held.alt,
            key('left', arrow('D'), svg('M13 8H3m4-4L3 8l4 4'), true), key('down', arrow('B'), svg('M8 3v10m-4-4 4 4 4-4'), true),
            key('up', arrow('A'), svg('M8 13V3M4 7l4-4 4 4'), true), key('right', arrow('C'), svg('M3 8h10M9 4l4 4-4 4'), true), paste)
        release()
        keys.oncontextmenu = event => event.preventDefault()
        tab.el.append(keys)

        typing.set(term, input => {
            const reply = input.length > 1 && input[0] === '\x1b' && !input.startsWith('\x1b[200~') // the terminal answering a program, not a key or a paste
            if (reply || !sticky.ctrl && !sticky.alt) return input
            const code = input.toUpperCase().charCodeAt(0), { ctrl, alt } = sticky
            release()
            if (input.length > 1) return input // pasted, or a whole word by voice or a suggestion
            return (alt ? '\x1b' : '') + (!ctrl ? input : code >= 64 && code < 96 ? String.fromCharCode(code & 31) : input === ' ' ? '\0' : input)
        })
        field.addEventListener('compositionupdate', event => {
            composing = event.data
            if (composing && (sticky.ctrl || sticky.alt)) flush() // ctrl c is meant now, not when the word is done
        })
        field.addEventListener('compositionend', () => { composing = '' })
        // with the keyboard put away the field keeps its focus, and focusing it again would not bring the keyboard back
        box.addEventListener('touchend', () => { if (!keyboard()) field.blur() })
    }

    let free = () => {}
    return {
        watch, term, rest, page,
        typed: (term: Terminal, input: string) => typing.get(term)?.(input) ?? input,
        elsewhere: () => running.filter(agent => !shell.tabs().some(tab => tab.id === agent.id)),
        loaded(tab: Tab, frame: Window) {
            const size = shell.sizes[tab.type]!, font = (frame as unknown as { FONT?: { size: number } }).FONT
            if (font) font.size = size // the editor reads this as it starts, which may still be ahead
            tab.font(size)
        },
        sidebar(on: boolean) {
            scrim.classList.toggle('visible', on)
            free(); free = () => {}
            if (!on) return
            rest()
            free = onBack(() => { (document.activeElement as HTMLElement | null)?.blur(); shell.sidebar(false) }, [window, page()].filter(w => !!w) as Window[])
            void look()
        },
        // an installed app has no button to load it again, so it does that itself: once signed out, for the password page
        lost() { void ask('/health').then(r => { if (r.status === 401) location.reload() }, () => {}) },
        // and where chrome did not let it close, for the page that waits for the pc
        quit() { setTimeout(() => location.reload(), GONE) },
        draw() {
            const tab = shell.current(), mark = tab && shell.mark([tab])
            name.textContent = tab ? shell.titled(tab) : 'osmium'
            title.querySelector('b, i')?.remove()
            if (mark) name.after(mark)
            title.disabled = !tab; save.hidden = tab?.type !== 'edit'
            tabs.classList.toggle('news', shell.tabs().some(other => other !== tab && other.unseen))
        },
    }
}
