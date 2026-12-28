// touch, told apart into gestures. the shell and the agent page share this; what each gesture does is in touch.ts and client.tsx
// distances are in css pixels, times in ms, speeds in pixels per ms
export const SLOP = 6           // a finger that moved less than this is still a tap
export const SLANT = 1.2        // how much more sideways than up and down a drag must be
export const HOLD = 450         // a long press. under android's own 500, so it always comes first
export const REPEAT = 60        // between repeats of an arrow key held down
export const FLICK = .4         // a drag let go faster than this goes on by itself
export const RECENT = 80        // speed is measured over this last stretch
export const SWIPE = 70         // how far a slow swipe on the top bar must go to change tab
export const COAST = .996       // of its speed a flung terminal keeps, each ms
export const NOTCH = 3          // lines a program that takes the mouse is expected to scroll for one turn of the wheel
export const BUZZ = 10          // the tick felt when a long press is taken
export const GONE = 3000        // a pc that quits has done so by then
export const PHOTO = 2048       // longest side of a picture sent from a phone, whose camera makes far larger ones
export const SIZES = { term: 12, agent: 15, edit: 13 } // text on a phone until it is pinched. each phone keeps its own

export const coarse = matchMedia('(pointer: coarse)').matches

export type Drag = { move(by: number): void; end(by: number, speed: number): void }
// each is asked as its gesture starts, and answers undefined to leave the touch to the browser
type Gestures = {
    x?(toward: number, at: Element): Drag | undefined
    y?(toward: number, at: Element): Drag | undefined
    pinch?(): { move(ratio: number): void; end(): void } | undefined
    hold?(at: Element): (() => void) | undefined
}

const apart = ({ touches: [a, b] }: TouchEvent) => a && b ? Math.hypot(a.clientX - b.clientX, a.clientY - b.clientY) : 0

export function touches(target: Window, on: Gestures) {
    let finish = (_speed?: number) => {}
    target.addEventListener('touchstart', event => {
        finish() // a second finger ends what the first was doing
        const at = event.target as Element, begun = event.timeStamp, { clientX: x, clientY: y } = event.touches[0]!
        const one = event.touches.length === 1, wide = event.touches.length === 2 ? apart(event) : 0
        const pinch = wide ? on.pinch?.() : undefined, press = one ? on.hold?.(at) : undefined
        let drag: Drag | undefined, sideways = false, held = false, by = 0, path = [{ by, time: begun }]
        const timer = press && setTimeout(() => { held = true; navigator.vibrate?.(BUZZ); press() }, HOLD)

        const move = (event: TouchEvent) => {
            const claim = () => { if (event.cancelable) event.preventDefault() }
            if (pinch) { claim(); if (event.touches.length === 2) pinch.move(apart(event) / wide); return }
            if (held) return claim()
            const now = event.touches[0]!, dx = now.clientX - x, dy = now.clientY - y
            if (!drag) {
                if (Math.max(Math.abs(dx), Math.abs(dy)) < SLOP) return
                clearTimeout(timer)
                sideways = Math.abs(dx) > Math.abs(dy) * SLANT
                // a scroll the browser has begun cannot be taken back, and a finger that rested first is selecting text
                if (one && event.cancelable && event.timeStamp - begun < HOLD) drag = sideways ? on.x?.(dx, at) : on.y?.(dy, at)
                if (!drag) return finish()
            }
            claim()
            by = sideways ? dx : dy
            path = [...path.filter(({ time }) => event.timeStamp - time < RECENT), { by, time: event.timeStamp }]
            drag.move(by)
        }
        const end = (event: TouchEvent) => {
            if (held && event.cancelable) event.preventDefault() // the press was the whole of it: no click after
            const from = path[0]!, last = path.at(-1)!, time = event.timeStamp - from.time
            // a finger that stopped before it was lifted throws nothing
            finish(event.type === 'touchend' && time > 0 && event.timeStamp - last.time < RECENT ? (last.by - from.by) / time : 0)
        }
        // on the elements themselves, because a list redrawn under the finger would take its events with it
        const under = [...new Set([...event.touches].map(touch => touch.target))]
        for (const el of under) {
            el.addEventListener('touchmove', move as EventListener, { passive: false })
            el.addEventListener('touchend', end as EventListener); el.addEventListener('touchcancel', end as EventListener)
        }
        finish = (speed = 0) => {
            finish = () => {}
            clearTimeout(timer)
            for (const el of under) for (const [name, listener] of [['touchmove', move], ['touchend', end], ['touchcancel', end]] as const) el.removeEventListener(name, listener as EventListener)
            pinch?.end(); drag?.end(by, speed)
        }
    }, { passive: false, capture: true }) // not passive, or the browser would start to scroll without asking
    // android opens its own menu on a long press, on top of ours
    target.addEventListener('contextmenu', event => { if (on.hold?.(event.target as Element)) event.preventDefault() })
}

// something under the finger that can still scroll that way, such as a wide table, comes before any gesture of ours
export function scrolls(at: Element | null, toward: number) {
    for (let el = at; el; el = el.parentElement) {
        const room = el.scrollWidth - el.clientWidth
        if (room > 1 && (el.tagName === 'INPUT' || /auto|scroll/.test(getComputedStyle(el).overflowX)) && (toward > 0 ? el.scrollLeft > 0 : el.scrollLeft < room - 1)) return true
    }
    return false
}

type Watcher = { onclose: (() => void) | null; destroy(): void }
// android gives back only to the frame that has focus, so every window that may have it listens. escape does the same on a pc
export function onBack(close: () => void, windows: Window[]) {
    const watchers = windows.flatMap(window => {
        const Kind = (window as unknown as { CloseWatcher?: new () => Watcher }).CloseWatcher
        return Kind ? [new Kind()] : []
    })
    for (const watcher of watchers) watcher.onclose = close
    const free = () => { removeEventListener('pagehide', free); for (const watcher of watchers) watcher.destroy() }
    addEventListener('pagehide', free) // a closed tab takes its page away, but not what that left in the shell's window
    return free
}
