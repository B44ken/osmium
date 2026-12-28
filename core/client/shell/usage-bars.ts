// the sidebar's usage bars: claude's five-hour window and vercel's monthly pass
import type { UsageValues } from '../../server/usage'

const order = ['claude', 'vercel'] as const
const labels: Record<keyof UsageValues, string> = { claude: 'claude 5h', vercel: 'vercel monthly' }
const DAY = 24 * 60 * 60 * 1000

export const percentText = (percent: number) => percent > 0 && percent < 1 ? '<1%' : `${Math.round(Math.max(0, percent))}%`
export const resetText = (resets: number, now = Date.now()) => `resets ${resets - now > DAY
    ? new Date(resets).toLocaleDateString('en-US', { month: 'short', day: 'numeric' })
    : new Date(resets).toLocaleTimeString('en-US', { hour: 'numeric', minute: '2-digit' }).replace(/\u202f/g, ' ')}`
export const tone = (percent: number) => percent >= 95 ? 'hot' : percent >= 80 ? 'warn' : ''

const css = `.usage { display: flex; flex-direction: column; gap: 8px; flex-shrink: 0; padding: 0 12px 12px; }
.usage .usage-row { display: flex; flex-direction: column; gap: 4px; font-size: 11px; line-height: 1.25; color: #ffffffb3; }
.usage .usage-row > div { display: flex; justify-content: space-between; gap: 8px; }
.usage .usage-row span { white-space: nowrap; }
.usage .usage-row span:last-child { color: #ffffff80; }
.usage .track { height: 4px; border-radius: 2px; background: #ffffff1a; overflow: hidden; }
.usage .fill { height: 100%; border-radius: inherit; background: #61afef; }
.usage .fill.warn { background: #d19a66; }
.usage .fill.hot { background: #e06c75; }`

let styled = false
function style() {
    if (styled || typeof document === 'undefined') return
    styled = true
    const tag = document.createElement('style')
    tag.textContent = css
    document.head.append(tag)
}

export type UsageView = { el: HTMLElement, show(next: UsageValues): void, dispose(): void }
// one set of bars, wherever they are shown: the sidebar and the model picker
export function usageView(): UsageView {
    style()
    const box = document.createElement('div')
    box.className = 'usage'
    let values: UsageValues = {}, timer: ReturnType<typeof setTimeout> | undefined
    const draw = () => {
        const now = Date.now()
        clearTimeout(timer)
        let next = Infinity
        const rows: HTMLElement[] = []
        for (const provider of order) {
            const value = values[provider]
            if (!value || !Number.isFinite(value.percent) || !Number.isFinite(value.resets) || value.resets <= now) continue
            next = Math.min(next, value.resets)
            const row = document.createElement('div'), line = document.createElement('div'), track = document.createElement('div')
            row.className = 'usage-row'; row.dataset.provider = provider
            const name = document.createElement('span'), detail = document.createElement('span')
            name.textContent = labels[provider]
            detail.textContent = `${percentText(value.percent)} · ${resetText(value.resets, now)}`
            line.append(name, detail)
            const fill = document.createElement('div')
            fill.className = `fill ${tone(value.percent)}`.trim()
            fill.style.width = `${Math.min(100, Math.max(0, value.percent))}%`
            track.className = 'track'; track.append(fill)
            row.append(line, track)
            rows.push(row)
        }
        box.replaceChildren(...rows)
        // a bar leaves on its own when its reset time comes, even if the server says nothing new
        if (next !== Infinity) timer = setTimeout(draw, Math.min(2_147_000_000, Math.max(0, next - now) + 50))
    }
    draw()
    return { el: box, show(next: UsageValues) { values = next ?? {}; draw() }, dispose() { clearTimeout(timer); timer = undefined } }
}

export function usageBars(aside: HTMLElement) {
    const view = usageView()
    aside.append(view.el)
    return { show: view.show }
}
