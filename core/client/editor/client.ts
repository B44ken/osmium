import { basicSetup } from "codemirror"
import { EditorState, Compartment } from "@codemirror/state"
import { EditorView, keymap, crosshairCursor } from "@codemirror/view"
import { indentWithTab } from "@codemirror/commands"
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

const save = (view: EditorView) =>
    Boolean(ask(`/file?path=${encodeURIComponent(path)}`, { method: "POST", body: view.state.doc.toString() }))

const text = await (await ask(`/file?path=${encodeURIComponent(path)}`)).text()

const view = new EditorView({
    parent: document.body, state: EditorState.create({
        doc: text, extensions: [
            basicSetup, backgroundTheme, oneDark, EditorView.lineWrapping, crosshairCursor(),
            fontComp.of(fontTheme(window.FONT.size)),
            keymap.of([{ key: "Mod-s", run: save }, {}, indentWithTab]),
        ].concat(lang ? [lang] : [], ls)
    })
})
// a tab restored behind another must not take its keys, so it waits until it is shown
const focus = () => { if (!window.frameElement?.closest('[inert]') && document.activeElement === document.body) view.focus() }
if (!matchMedia('(pointer: coarse)').matches) { focus(); window.addEventListener('focus', focus) } // on a phone that would open the keyboard

// called by the app on opt+/opt-
window.osmFont = size => view.dispatch({ effects: fontComp.reconfigure(fontTheme(size)) })
