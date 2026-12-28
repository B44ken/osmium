// how a model is named here, PROVIDER/MODEL, against opencode's own ids: claude/opus is its claude-agent/opus
const theirs: Record<string, string> = { claude: 'claude-agent', codex: 'openai' }

export const specFor = (model: string) => model.replace(/^claude-agent\//, 'claude/').replace(/^openai\//, 'codex/')

// the one of opencode's models a spec means. '' is its default, undefined is one it does not offer
export function modelFor(spec: string, models: string[]) {
    const [head = '', ...rest] = spec.split('/'), tail = rest.join('/')
    if (models.includes(spec)) return spec   // opencode's own provider, or a name given in full
    if (head === 'opencode') {   // written before a model of any provider, as in opencode/vercel/... or opencode/deepseek-v4.1-flash
        if (!tail) return ''
        const ends = (model: string) => model.endsWith(`/${tail}`)
        return models.find(model => model === tail) ?? models.find(model => model.startsWith('vercel/') && ends(model)) ?? models.find(ends)
    }
    const provider = theirs[head] ?? head
    const names = !tail ? ['opus'] : [tail]
    // older chats name claude's models in ways opencode does not: claude-opus-5.5, claude-opus-latest, opus-latest
    if (provider === 'claude-agent') names.push(tail.replace(/\./g, '-'), ...tail.match(/opus|sonnet|haiku|fable/) ?? [])
    const found = names.map(name => `${provider}/${name}`).find(model => models.includes(model))
    return found ?? (tail ? undefined : models.find(model => model.startsWith(`${provider}/`)))
}
