// the bars of the limits in osm.yaml, for the sidebar and the model picker
import type { UsageValues } from '../../types'
import './usage-bars.css'

const DAY = 24 * 60 * 60 * 1000
const resetText = (resets: number) => ` · resets ${resets - Date.now() > DAY
    ? new Date(resets).toLocaleDateString('en-US', { month: 'short', day: 'numeric' })
    : new Date(resets).toLocaleTimeString('en-US', { hour: 'numeric', minute: '2-digit' }).replace(/\u202f/g, ' ')}`

const make = (tag: string, className = '', ...inside: (Node | string)[]) => {
    const el = document.createElement(tag)
    el.className = className
    el.append(...inside)
    return el
}

export function usageBars() {
    const el = make('div', 'usage')
    return { el, show(values: UsageValues) {
        el.replaceChildren(...Object.entries(values).map(([label, { percent, resets }]) => {
            const fill = make('div', percent >= 95 ? 'hot' : percent >= 80 ? 'warn' : '')
            fill.style.width = `${percent}%`
            const used = percent > 0 && percent < 1 ? '<1%' : `${Math.round(percent)}%`
            return make('div', '', make('div', 'usage-text', make('span', '', label), make('span', '', used + (resets ? resetText(resets) : ''))),
                make('div', 'usage-track', fill))
        }))
    } }
}
