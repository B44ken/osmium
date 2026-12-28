import { writeSync } from "node:fs"
import type { load } from "../../config"

export type Effort = { current: string, list: { value: string, name: string }[] }
export type Models = { current: string, list: { value: string, name: string }[], effort?: Effort }
export type msgOut =
    | { t: "models", models: Models }
    | { t: "ready" }
    | { t: "dismiss", id: string }
    | { t: "reply", text: string }
    | { t: "delta", id?: string, think?: string, response?: string }
    | { t: "tool", id?: string, name: string, input: any }   // the same id again replaces that call's row
    | { t: "toolResult", id: string, status?: string, output?: string }   // fills in the row of the tool call with this id
    | { t: "plan", entries: { content: string, status: string }[] }
    | { t: "context", used: number, size: number }
    | { t: "note", id?: string, text: string }   // notices and compaction; a repeated id replaces the earlier text
    | { t: "title", text: string }
    | { t: "commands", commands: { name: string, description: string }[] }
    | { t: "end", error: boolean, message?: string }
    | { t: "ask", id: string, name: string, title?: string, input: any }
    | { t: "askq", id: string, title?: string, questions: Question[] }
    | { t: "steerFailed", id?: string }
    | { t: "session", id: string, spec: string }   // native session id, so the app can resume this chat later
    | { t: "usage", provider: "claude", percent: number, resets: number }

export type Usage = Extract<msgOut, { t: "usage" }>

export const log = (...a: any[]) => { writeSync(2, `[agent ${new Date().toISOString()}] ${a.map(x => typeof x === "string" ? x : JSON.stringify(x)).join(" ")}\n`) }

export type Picture = { at: number, path: string, mimeType: string }   // at: how far into the text it belongs
export type msgIn =
    | { t: "say", text: string, images?: Picture[], steer?: boolean, id?: string }
    | { t: "stop" }
    | { t: "model", value: string }
    | { t: "effort", value: string }
    | { t: "perm", id: string, allow: boolean }
    | { t: "answer", id: string, answers: Answers }

export type Question = { id?: string, question: string, header?: string, options: { label: string, value?: string, description?: string }[], multiSelect?: boolean, required?: boolean, freeform?: boolean }
export type Answers = Record<string, string | string[]> | null | undefined // decline / cancel
export type Ask = {
    (o: { t: "ask", name: string, title?: string, input: any }, signal: AbortSignal): Promise<boolean | undefined>
    (o: { t: "askq", title?: string, questions: Question[] }, signal: AbortSignal): Promise<Answers>
}

export type Io = { chat: (o: msgOut) => void, log: typeof log, ask: Ask }
export type Backend = { say: (text: string, images?: Picture[], steer?: boolean) => Promise<void>, stop: () => Promise<void>, model: (value: string) => Promise<void>, effort: (value: string) => Promise<void>, close: () => Promise<void>, died: Promise<never> }   // died rejects if the agent goes away by itself
export type Start = (opts: { cwd: string, spec: string, resume?: string, config: ReturnType<typeof load>["agent"], stderr: (text: string) => void, url?: string }, io: Io) => Promise<Backend>
