import type { Models, Question, msgIn } from "../proto"

// images are names under /images/: the whole state goes to every page on every streamed piece, so no data in it
export type Row = { id: string; kind: "user" | "peer" | "assistant" | "tool" | "error"; text: string; images?: string[] }
export type PastChat = { id: string; title: string; cwd: string; updated: string; name?: string }
export type State = {
    id: string; name: string; title: string; cwd: string; spec?: string; rows: Row[]
    buttonState: "send" | "pending" | "thinking"
    ask: { id: string; name: string } | null
    askq: { id: string; title?: string; questions: Question[] } | null
    unseen: boolean
    loop: boolean   // osmium wakes it to continue once it has been quiet a while
    models: Models | null
    queued: { id: string; from: string; text: string; images?: string[] }[]   // waiting for the turn to end; from is '' for the person at the page
}
// the page sends images as data urls
export type Command = Exclude<msgIn, { t: "say" }> | { t: "say"; text: string; images?: string[]; queue?: boolean } | { t: "viewing"; active: boolean } | { t: "cancel" } | { t: "draft"; on: boolean } | { t: "unqueue"; id: string } | { t: "switch"; spec: string }
export type Settings = {
    home: string; cwd: string; mono: string; size: number
    sidebar: { width: number; slidedelay: number; slideduration: number }
}
