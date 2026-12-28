/** @jsxImportSource preact */
import { useEffect, useLayoutEffect, useRef, useState } from "preact/hooks"
import type { Command, ModelGroup, State } from "../../types"
import "./picker.css"
import { ask } from "../shell/pc"
import { usageBars } from "../shell/usage-bars"

const fallback: ModelGroup[] = [{ name: "claude", models: [
    { spec: "claude/opus", name: "Opus" }, { spec: "claude/sonnet", name: "Sonnet" }, { spec: "claude/haiku", name: "Haiku" },
] }]

let cachedGroups: ModelGroup[] = fallback
let pendingModels: Promise<ModelGroup[] | undefined> | undefined
async function fetchModels(): Promise<ModelGroup[] | undefined> {
    try {
        const body = await ask("/models").then(r => r.json())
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

const usage = usageBars()
const loadUsage = () => ask("/usage").then(r => r.json()).then(usage.show).catch(() => {})
// the picker opens instantly with what was prefetched, then fills in names and bars when they arrive
void loadModels()
void loadUsage()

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
    send: (command: Command) => void
    close: () => void
}

export function ModelPicker({ models, spec, busy, hasMessages, send, close }: ModelPickerProps) {
    const [groups, setGroups] = useState<ModelGroup[]>(cachedGroups)
    const [localEffort, setLocalEffort] = useState<string | undefined>()
    const [active, setActive] = useState(0)
    const buttons = useRef<(HTMLButtonElement | null)[]>([])
    const usageBox = useRef<HTMLDivElement>(null)
    const touched = useRef(false)
    const typeahead = useRef({ text: "", at: 0 })

    useEffect(() => {
        let live = true
        const load = () => { void loadModels(true).then(next => { if (live && next) setGroups(next) }) }
        load()
        const timer = setTimeout(load, 1500)
        return () => { live = false; clearTimeout(timer) }
    }, [])

    useEffect(() => { usageBox.current!.append(usage.el); void loadUsage() }, [])

    const currentSpec = spec || ""
    const currentKnown = groups.some(group => group.models.some(model => model.spec === currentSpec))
    const currentName = (models?.list.find(model => model.value === models.current)?.name ?? human(currentSpec)) || "current"
    const shownGroups = currentSpec && !currentKnown
        ? [{ name: "current", models: [{ spec: currentSpec, name: currentName }] }, ...groups]
        : groups
    const sections = shownGroups.flatMap((group, gi) => {
        const rows = group.models.map(model => ({ ...model, current: model.spec === currentSpec, disabled: busy, index: 0, group: gi }))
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
        // an empty chat starts over with the model, which also revives one that failed to start
        send(hasMessages ? { t: "model", value: row.spec } : { t: "switch", spec: row.spec })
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
