import { basicSetup } from "codemirror"
import { EditorState, Compartment } from "@codemirror/state"
import { EditorView, keymap, crosshairCursor } from "@codemirror/view"
import { indentWithTab, isolateHistory } from "@codemirror/commands"
import { LanguageDescription } from "@codemirror/language"
import { languages } from "@codemirror/language-data"
import { oneDark } from "@codemirror/theme-one-dark"
import { LanguageServerClient, languageServerWithTransport, WebSocketTransport } from "codemirror-languageserver"
import { ask, dial } from "../shell/pc"

// injected per request by server/editor.ts, or asked for by the hosted page — only the font, so keys never reach the browser
declare global {
    interface Window {
        FONT: { mono: string; sans: string; size: number }
        osmFont: (size: number) => void
        osmUnsaved: () => boolean
    }
}

window.FONT ??= await ask('/edit.json').then(r => r.json())

const fontComp = new Compartment()
const fontTheme = (size: number) =>
    EditorView.theme({ '&': { fontSize: `${size}px` }, '.cm-scroller': { fontFamily: `${JSON.stringify(window.FONT.mono)}, Consolas, monospace` } })
const backgroundTheme = EditorView.theme({
    '&': { backgroundColor: 'transparent' },
    '.cm-gutters': { backgroundColor: 'transparent' },
})

const path = new URLSearchParams(location.search).get("path")?.replaceAll('\\', '/') ?? "/tmp/untitled.ts"
const ext = path.slice(path.lastIndexOf(".") + 1)
const dir = path.slice(0, path.lastIndexOf("/"))
// windows paths start with a drive letter, and a file uri needs a slash before it
const uri = (p: string) => 'file://' + encodeURI(p.startsWith('/') ? p : '/' + p)

// lsp language ids, not file extensions: this is what `textDocument/didOpen` must carry, and it is
// also what server/editor.ts keys its language servers on — so the mapping lives here only
const ids: Record<string, string> = {
    ts: 'typescript', mts: 'typescript', cts: 'typescript', tsx: 'typescriptreact',
    js: 'javascript', mjs: 'javascript', cjs: 'javascript', jsx: 'javascriptreact',
    py: 'python', pyi: 'python',
    c: 'c', h: 'c',
    cc: 'cpp', cpp: 'cpp', cxx: 'cpp', hh: 'cpp', hpp: 'cpp', hxx: 'cpp',
    yaml: 'yaml', yml: 'yaml',
}
const id = ids[ext]

const language = LanguageDescription.matchFilename(languages, path.slice(path.lastIndexOf('/') + 1))
    // preserve existing aliases absent from the registry, such as .pyi
    ?? (id ? LanguageDescription.matchLanguageName(languages, id, false) : null)
const lang = await language?.load()

// the client shows errors but never says that it can, and typescript's server then sends none
const client = LanguageServerClient.prototype as any, params = client.getInitializeParams
client.getInitializeParams = function () {
    const asked = params.call(this)
    asked.capabilities.textDocument.publishDiagnostics = {}
    return asked
}

// an extension with no server gets no socket at all — opening one only to be closed 1008 leaves a
// half-wired client that then writes didOpen into a dead socket
// the transport is handed its socket, since the one it would open itself carries no token
const ls = id ? languageServerWithTransport({
    transport: Object.assign(Object.create(WebSocketTransport.prototype), { connection: dial('/lsp', { lang: id }) }),
    rootUri: uri(dir), documentUri: uri(path), languageId: id, workspaceFolders: [{ name: dir, uri: uri(dir) }]
}) : []

const file = (params: Record<string, string> = {}, init?: RequestInit) => ask(`/file?${new URLSearchParams({ path, ...params })}`, init)
const versionOf = (response: Response) => response.headers.get('x-osmium-version') ?? ''
const opened = await file(), text = await opened.text()
// the file as this editor last read or wrote it: what differs from it here is not saved yet
let version = versionOf(opened)

// one thing at a time with the file, so a second save knows what the first one wrote
let busy: Promise<unknown> = Promise.resolve()
const alone = (work: () => Promise<void>) => { busy = busy.then(work).catch(error => console.error(error)) }

// asks about something, and gives the number of the button picked. escape is the last one, which is safe and has the focus
const choose = (question: string, ...labels: string[]) => new Promise<number>(resolve => {
    const dialog = document.createElement('dialog'), p = document.createElement('p')
    p.textContent = question
    const buttons = labels.map((label, i) => {
        const button = document.createElement('button')
        button.textContent = label; button.onclick = () => dialog.close(String(i))
        return button
    })
    buttons.at(-1)!.autofocus = true
    dialog.append(p, ...buttons)
    dialog.onclose = () => { dialog.remove(); resolve(Number(dialog.returnValue || labels.length - 1)) }
    document.body.append(dialog)
    dialog.showModal()
})

const name = path.slice(path.lastIndexOf('/') + 1)
let waiting = false   // a save that has not begun takes the text as it is by then, so one is enough
const save = () => {
    if (waiting) return true
    waiting = true
    alone(async () => {
        waiting = false
        for (;;) {
            const doc = view.state.doc
            const response = await file({ was: version }, { method: 'POST', body: doc.toString() }).catch(() => undefined)
            if (response?.ok) { version = versionOf(response); clean = doc; return }
            if (response?.status !== 409) { await choose(`${name} could not be saved.`, 'ok'); return }
            const pick = await choose(`warning: ${name} was modified by another program`, 'overwrite (use mine)', 'overwrite (use theirs)', 'cancel')
            if (pick === 0) version = versionOf(response)   // changed yet again, it asks again
            else { if (pick === 1) (await take(await file()))(); return }
        }
    })
    return true
}

const view: EditorView = new EditorView({
    parent: document.body, state: EditorState.create({
        doc: text, extensions: [
            basicSetup, backgroundTheme, oneDark, EditorView.lineWrapping, crosshairCursor(),
            fontComp.of(fontTheme(window.FONT.size)),
            keymap.of([{ key: "Mod-s", run: save }, {}, indentWithTab]),
        ].concat(lang ? [lang] : [], ls)
    })
})
let clean = view.state.doc

// puts the file's text in, touching only what changed so the cursor and the scroll stay where they are
const take = async (response: Response) => {
    const text = await response.text()
    return () => {
        const doc = view.state.toText(text), old = view.state.doc.toString(), next = doc.toString()
        let from = 0, end = 0
        const least = Math.min(old.length, next.length)
        while (from < least && old[from] === next[from]) from++
        while (end < least - from && old.at(-1 - end) === next.at(-1 - end)) end++
        if (old !== next) view.dispatch({ changes: { from, to: old.length - end, insert: view.state.toText(next.slice(from, next.length - end)) }, annotations: isolateHistory.of('full') })
        version = versionOf(response); clean = view.state.doc
    }
}
// a file saved elsewhere shows here too, unless there is something unsaved to lose
const changed = () => !view.state.doc.eq(clean)
window.osmUnsaved = changed
const shown = () => !document.hidden && !window.frameElement?.closest('[inert]')
const follow = async () => {
    if (!shown() || changed()) return
    const response = await file({ not: version }, { signal: AbortSignal.timeout(5000) })
    // one that was deleted keeps its text here, so it can be saved again
    if (response.status !== 200 || versionOf(response) === 'none') return
    const show = await take(response)
    if (!changed()) show()   // something may have been typed meanwhile
}
let following = false
setInterval(() => {
    if (following) return
    following = true
    alone(() => follow().catch(() => {}).finally(() => { following = false }))   // out of reach for now, it is asked again
}, 1000)

// a tab restored behind another must not take its keys, so it waits until it is shown
const focus = () => { if (!window.frameElement?.closest('[inert]') && document.activeElement === document.body) view.focus() }
if (!matchMedia('(pointer: coarse)').matches) { focus(); window.addEventListener('focus', focus) } // on a phone that would open the keyboard

// called by the app on opt+/opt-
window.osmFont = size => view.dispatch({ effects: fontComp.reconfigure(fontTheme(size)) })
