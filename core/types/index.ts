// what the browser and the server say to each other. types only: nothing here runs, and both sides use `import type`

// images are names under /images/: rows carry no data, so a page can receive one row at a time
export type Row = { id: string; kind: "user" | "peer" | "assistant" | "think" | "tool" | "note" | "error"; text: string; images?: string[]; output?: string; status?: string }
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
// the first message on a socket is the full State; after that the same state without rows plus the changed rows from `from` on
export type Update = Omit<State, "rows"> & { from: number; tail: Row[] }
// the page sends images as data urls
export type Command =
    | { t: "say"; text: string; images?: string[]; queue?: boolean }
    | { t: "stop" }
    | { t: "model"; value: string }
    | { t: "effort"; value: string }
    | { t: "perm"; id: string; allow: boolean }
    | { t: "answer"; id: string; answers: Answers }
    | { t: "viewing"; active: boolean }
    | { t: "cancel" }
    | { t: "draft"; on: boolean }
    | { t: "unqueue"; id: string }
    | { t: "switch"; spec: string }
export type Question = { id?: string; question: string; header?: string; options: { label: string; value?: string; description?: string }[]; multiSelect?: boolean; required?: boolean; freeform?: boolean }
export type Answers = Record<string, string | string[]> | null | undefined // decline / cancel
export type PastChat = { id: string; title: string; cwd: string; updated: string; name?: string }

export type Effort = { current: string; list: { value: string; name: string }[] }
export type Models = { current: string; list: { value: string; name: string }[]; effort?: Effort }
export type ModelGroup = { name: string; models: { spec: string; name: string }[] }
// how much of each limit in osm.yaml is used, by its label and in that order. resets is in epoch ms
export type UsageValues = Record<string, { percent: number; resets?: number }>

export type Saved = { id: string; type: "term" | "edit" | "web" | "agent"; path: string; at: number; parent?: string; label?: string; name?: string; spec?: string }
export type Layout = { current?: string; folded: string[]; tabs: Saved[] }
// where each agent's tab sits, remembered after it is closed
export type Places = Record<string, { at: number; parent?: string }>

export type Settings = { home: string; mono: string; size: number; sizes: Record<string, number>; sidebar: { width: number; slidedelay: number; slideduration: number } }
// a file or folder in the sidebar
export type Entry = { name: string; path: string; isDir: boolean }

// the /events socket, from the page
export type ShellRequest =
    | { save: Layout; family?: never }
    | { family: string; save?: never }
// and to it
export type ShellMessage =
    | { window: string; layout: Layout; places: Places; running: string[] }
    | { quit: true }
    | { restart: true }
    | { usage: UsageValues }   // always all of them
    | { family: Saved[]; above: Saved[]; parent?: string; id: string }
    // a tab to open
    | { type: Saved["type"]; path: string; id?: string; parent?: string; name?: string; spec?: string; background?: boolean }

// what the page sends a terminal's socket. what comes back is the terminal's raw bytes
export type TermMessage =
    | { input: string; size?: never }
    | { size: [cols: number, rows: number]; input?: never }
