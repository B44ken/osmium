/** @jsxImportSource preact */
import { useEffect, useLayoutEffect, useRef, useState } from "preact/hooks"
import type { Command, State } from "./state"
import type { UsageValues } from "../../shell/usage"
import { usageView, type UsageView } from "../../shell/usage-bars"
import "./picker.css"

export type Group = { name: string, models: { spec: string, name: string }[] }

const fallback: Group[] = [{ name: "claude", models: [
    { spec: "claude/opus", name: "Opus" }, { spec: "claude/sonnet", name: "Sonnet" }, { spec: "claude/haiku", name: "Haiku" },
] }]

let cachedGroups: Group[] = fallback
let pendingModels: Promise<Group[] | undefined> | undefined
async function fetchModels(): Promise<Group[] | undefined> {
    try {
        const body = await fetch("/models").then(r => r.json())
        if (Array.isArray(body?.groups) && body.groups.length) {
            cachedGroups = body.groups
            return body.groups
        }
    } catch {}
}
const loadModels = (fresh = false) => {
    if (!pendingModels || fresh) pendingModels = fetchModels()
    return pendingModels
}

let cachedUsage: UsageValues | undefined
async function fetchUsage(): Promise<UsageValues | undefined> {
    try {
        const body = await fetch("/usage").then(r => r.json())
        if (body && typeof body === "object") cachedUsage = body
        return cachedUsage
    } catch { return undefined }
}
// the picker opens instantly with what was prefetched, then fills in names and bars when they arrive
void loadModels()
void fetchUsage()

const human = (spec: string) => {
    const words = (spec.split("/").at(-1) ?? spec).split(/[-_]+/).filter(Boolean)
    return words.map((word, i) => i ? word : word.charAt(0).toUpperCase() + word.slice(1)).join(" ") || spec
}
const levelName = (level: { value: string, name: string }) => level.value === "none" ? "off" : (level.name || level.value).toLowerCase()

export type ModelPickerProps = {
    models: State["models"]
    spec: string
    busy: boolean
    hasMessages: boolean
    canNew: boolean
    send: (command: Command) => void
    open?: (spec: string) => void
    close: () => void
}

export function ModelPicker({ models, spec, busy, hasMessages, canNew, send, open, close }: ModelPickerProps) {
    const [groups, setGroups] = useState<Group[]>(cachedGroups)
    const [usage, setUsage] = useState<UsageValues | undefined>(cachedUsage)
    const [localEffort, setLocalEffort] = useState<string | undefined>()
    const [active, setActive] = useState(0)
    const buttons = useRef<(HTMLButtonElement | null)[]>([])
    const usageBox = useRef<HTMLDivElement>(null)
    const view = useRef<UsageView>()
    const touched = useRef(false)
    const typeahead = useRef({ text: "", at: 0 })

    useEffect(() => {
        let live = true
        const load = () => { void loadModels(true).then(next => { if (live && next) setGroups(next) }) }
        load()
        const timer = setTimeout(load, 1500)
        return () => { live = false; clearTimeout(timer) }
    }, [])
    useEffect(() => {
        let live = true
        void fetchUsage().then(next => { if (live && next) setUsage(next) })
        return () => { live = false }
    }, [])
    useEffect(() => {
        const bars = usageView()
        view.current = bars
        usageBox.current?.replaceChildren(bars.el)
        if (usage) bars.show(usage)
        return () => { bars.dispose(); view.current = undefined }
    }, [])
    useEffect(() => { if (usage) view.current?.show(usage) }, [usage])

    const currentSpec = spec || ""
    const provider = currentSpec.split("/")[0]
    const currentKnown = groups.some(group => group.models.some(model => model.spec === currentSpec))
    const currentName = (models?.list.find(model => model.value === models.current)?.name ?? human(currentSpec)) || "current"
    const shownGroups = currentSpec && !currentKnown
        ? [{ name: "current", models: [{ spec: currentSpec, name: currentName }] }, ...groups]
        : groups
    const sections = shownGroups.flatMap((group, gi) => {
        const rows = group.models.flatMap(model => {
            const rowProvider = model.spec.split("/")[0]
            const other = provider !== "" && rowProvider !== provider
            const newChat = other && hasMessages
            if (newChat && !canNew) return []
            return [{ ...model, provider: rowProvider, current: model.spec === currentSpec, newChat, disabled: busy && !newChat, index: 0, group: gi }]
        })
        return rows.length ? [{ name: group.name, rows }] : []
    })
    const rows = sections.flatMap(section => section.rows)
    rows.forEach((row, i) => { row.index = i })
    const rowsKey = rows.map(row => row.spec).join("|")

    useEffect(() => {
        if (!rows.length) return
        if (!touched.current) {
            const at = rows.findIndex(row => row.current)
            setActive(at >= 0 ? at : 0)
        } else if (active >= rows.length) setActive(rows.length - 1)
    }, [rowsKey])
    useLayoutEffect(() => { buttons.current[active]?.focus() }, [active, rowsKey])

    const serverEffort = models?.effort?.current
    useEffect(() => { setLocalEffort(undefined) }, [serverEffort])
    const levels = (models?.effort?.list ?? []).filter(level => level.value !== "default")
    const shownEffort = localEffort ?? serverEffort
    const changeEffort = (value: string) => {
        if (!models?.effort || value === shownEffort) return
        setLocalEffort(value)
        send({ t: "effort", value })
    }
    const stepEffort = (offset: number) => {
        if (!levels.length) return
        const at = levels.findIndex(level => level.value === shownEffort)
        const next = at < 0 ? levels[offset > 0 ? 0 : levels.length - 1] : levels[Math.min(levels.length - 1, Math.max(0, at + offset))]
        if (next) changeEffort(next.value)
    }
    const pick = (row: (typeof rows)[number]) => {
        if (row.disabled) return
        touched.current = true
        if (row.current) { close(); return }
        if (row.newChat) { open?.(row.spec); close(); return }
        if (row.provider !== provider) { send({ t: "switch", spec: row.spec }); close(); return }
        send({ t: "model", value: row.spec.slice(provider.length + 1) })
        close()
    }
    const jump = (plain: string) => {
        if (!rows.length) return false
        const now = Date.now(), last = typeahead.current
        const repeated = last.text.length > 0 && [...last.text].every(char => char === plain)
        const fresh = !last.text || now - last.at > 900 || repeated
        const text = fresh ? plain : last.text + plain
        const find = (match: string, start: number) => {
            for (let i = 0; i < rows.length; i++) {
                const at = (start + i) % rows.length
                if (rows[at]!.name.toLowerCase().startsWith(match)) return at
            }
            return -1
        }
        let found = find(text, fresh ? (active + 1) % rows.length : active), used = text
        if (found < 0 && text.length > 1) { found = find(plain, (active + 1) % rows.length); used = plain }
        if (found >= 0) { typeahead.current = { text: used, at: now }; setActive(found); return true }
        return false
    }
    const down = (event: KeyboardEvent) => {
        if (event.key === "Escape") { event.preventDefault(); close(); return }
        if (event.altKey || event.ctrlKey || event.metaKey) return
        if (event.key === "ArrowDown" || event.key === "ArrowUp") {
            event.preventDefault()
            touched.current = true
            if (!rows.length) return
            const offset = event.key === "ArrowDown" ? 1 : -1
            setActive(old => (Math.min(old, rows.length - 1) + offset + rows.length) % rows.length)
            return
        }
        if (event.key === "ArrowRight" || event.key === "ArrowLeft") {
            event.preventDefault()
            if (levels.length) { touched.current = true; stepEffort(event.key === "ArrowRight" ? 1 : -1) }
            return
        }
        if (event.key === "Enter") {
            event.preventDefault()
            const row = rows[active]
            if (row) pick(row)
            return
        }
        if (event.key.length === 1 && event.key !== " ") {
            event.preventDefault()
            touched.current = true
            jump(event.key.toLowerCase())
        }
    }

    return <div class="picker" role="dialog" aria-label="model" onKeyDown={down}>
        {busy && <div class="picker-note">the model can be changed once this reply finishes</div>}
        <div class="picker-models" role="listbox" aria-label="model">
            {sections.map((section, gi) => <div class="picker-group" key={`${section.name}-${gi}`}>
                <div class="picker-heading">{section.name}</div>
                {section.rows.map(row => <button type="button" role="option" key={`${row.spec}-${row.index}`}
                    ref={(el: HTMLButtonElement | null) => { buttons.current[row.index] = el }}
                    class={`picker-model${row.current ? " selected" : ""}${row.disabled ? " disabled" : ""}`}
                    aria-selected={row.current} aria-disabled={row.disabled}
                    onFocus={() => setActive(row.index)} onClick={() => pick(row)}>
                    <span class="picker-name">{row.name}</span>
                    {row.current && <span class="picker-check" aria-hidden="true">✓</span>}
                    {row.newChat && <span class="picker-new">new chat</span>}
                </button>)}
            </div>)}
        </div>
        {levels.length > 0 && <div class="picker-thinking">
            <span class="picker-thinking-label">thinking</span>
            <div class="picker-levels" role="group" aria-label="thinking">
                {levels.map(level => <button type="button" key={level.value}
                    class={`picker-level${level.value === shownEffort ? " selected" : ""}`}
                    aria-pressed={level.value === shownEffort}
                    onClick={() => changeEffort(level.value)}>{levelName(level)}</button>)}
            </div>
        </div>}
        <div class="picker-usage" ref={usageBox} />
    </div>
}
