import type { Models, Question, msgIn } from "../proto"

// images are names under /images/: rows carry no data, so a page can receive one row at a time
export type Row = { id: string; kind: "user" | "peer" | "assistant" | "think" | "tool" | "note" | "error"; text: string; images?: string[]; output?: string; status?: string }
// the first message on a socket is the full State; after that the same state without rows plus the changed rows from `from` on
export type Update = Omit<State, "rows"> & { from: number; tail: Row[] }
export const sameRow = (a?: Row, b?: Row) => !!a && !!b && a.id === b.id && a.kind === b.kind && a.text === b.text && a.output === b.output && a.status === b.status
    && (a.images === b.images || (!!a.images && !!b.images && a.images.length === b.images.length && a.images.every((image, i) => image === b.images![i])))
// put the tail in, reusing old row objects whose content did not change (even when an earlier row was removed and rows shifted)
export function mergeRows(old: Row[], from: number, tail: Row[]) {
    const start = Math.max(0, Math.min(from, old.length))
    const known = new Map<string, Row>()
    for (let i = start; i < old.length; i++) known.set(old[i]!.id, old[i]!)
    const rows = old.slice(0, start)
    for (let i = 0; i < tail.length; i++) {
        const row = tail[i]!, at = old[start + i]
        const previous = at && sameRow(at, row) ? at : known.get(row.id)
        rows.push(previous && sameRow(previous, row) ? previous : row)
    }
    return rows
}
// one helper applies both the full first message and every later update
export function applyUpdate(state: State, message: any): State {
    if (Array.isArray(message?.rows)) return message as State
    const { from, tail, ...rest } = message ?? {}
    if (typeof from !== "number" || !Array.isArray(tail)) return state
    return { ...state, ...rest, rows: mergeRows(state.rows, from, tail) }
}
export type PastChat = { id: string; title: string; cwd: string; updated: string; name?: string }
export type State = {
    id: string; name: string; title: string; cwd: string; spec?: string; rows: Row[]
    buttonState: "send" | "pending" | "thinking"
    ask: { id: string; name: string } | null
    askq: { id: string; title?: string; questions: Question[] } | null
    unseen: boolean
    loop: boolean   // osmium wakes it to continue once it has been quiet a while
    models: Models | null
    plan: { content: string; status: string }[]
    context: { used: number; size: number } | null   // how full the agent's context is
    commands: { name: string; description: string }[]
    queued: { id: string; from: string; text: string; images?: string[] }[]   // waiting for the turn to end; from is '' for the person at the page
}
// the page sends images as data urls
export type Command = Exclude<msgIn, { t: "say" }> | { t: "say"; text: string; images?: string[]; queue?: boolean } | { t: "viewing"; active: boolean } | { t: "cancel" } | { t: "draft"; on: boolean } | { t: "unqueue"; id: string } | { t: "switch"; spec: string }
export type Settings = {
    home: string; cwd: string; mono: string; size: number
    sidebar: { width: number; slidedelay: number; slideduration: number }
}
