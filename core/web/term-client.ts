import { Terminal } from '@xterm/xterm'
import { FitAddon } from '@xterm/addon-fit'

declare global {
    interface Window {
        osmFont: (size: number) => void
    }
}

// one dark, the same palette platform/mac/util/theme.swift gives swiftterm
const ansi = ['#1e2127', '#e06c75', '#98c379', '#d19a66', '#61afef', '#c678dd', '#56b6c2', '#abb2bf',
    '#5c6370', '#e06c75', '#98c379', '#d19a66', '#61afef', '#c678dd', '#56b6c2', '#ffffff']
const [black, red, green, yellow, blue, magenta, cyan, white] = ansi
const [brightBlack, brightRed, brightGreen, brightYellow, brightBlue, brightMagenta, brightCyan, brightWhite] = ansi.slice(8)

const q = new URLSearchParams(location.search)
// outside the app (a plain browser tab) there is no native side to report to
const post = (m: unknown) => (window as any).webkit?.messageHandlers.term.postMessage(m)

const term = new Terminal({
    fontFamily: q.get('font')!, fontSize: Number(q.get('size')),
    cursorStyle: 'block', cursorBlink: false, scrollback: 10_000,
    macOptionIsMeta: true,   // swiftterm's optionAsMetaKey default
    allowTransparency: true,
    theme: {
        background: '#00000000', foreground: '#abb2bf', cursor: '#528bff', selectionBackground: '#3e4451',
        scrollbarSliderBackground: '#00000000', scrollbarSliderHoverBackground: '#00000000', scrollbarSliderActiveBackground: '#00000000',
        black, red, green, yellow, blue, magenta, cyan, white,
        brightBlack, brightRed, brightGreen, brightYellow, brightBlue, brightMagenta, brightCyan, brightWhite,
    },
})
const fit = new FitAddon()
term.loadAddon(fit)
term.open(document.getElementById('term')!)
fit.fit()
term.focus()

const ws = new WebSocket(`ws://${location.host}/pty?id=${q.get('id')}&cwd=${encodeURIComponent(q.get('cwd')!)}&cols=${term.cols}&rows=${term.rows}`)
ws.binaryType = 'arraybuffer'
let first = true
ws.onmessage = e => {
    if (typeof e.data === 'string') return post(JSON.parse(e.data))   // {pid}
    // the write callback fires once xterm has parsed the bytes; the next frame is when they're on screen
    term.write(new Uint8Array(e.data), first ? () => requestAnimationFrame(() => post({ painted: true })) : undefined)
    first = false
}
ws.onclose = () => post({ exit: true })

const enc = new TextEncoder()
term.onData(d => ws.send(enc.encode(d)))
term.onBinary(d => ws.send(Uint8Array.from(d, c => c.charCodeAt(0))))
term.onResize(({ cols, rows }) => ws.send(JSON.stringify({ cols, rows })))
new ResizeObserver(() => fit.fit()).observe(document.getElementById('term')!)

window.osmFont = size => { term.options.fontSize = size; fit.fit() }
