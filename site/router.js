// the demo agent on the homepage: a real model on the owner's AI Gateway key, with a weekly allowance for each address
import { DurableObject } from 'cloudflare:workers'

const GATEWAY = 'https://ai-gateway.vercel.sh/v1/chat/completions'
const MODEL = 'deepseek/deepseek-v4.1-flash'
const INPUT = 0.3e-6, OUTPUT = 1.2e-6, MAX_TOKENS = 4096 // dollars a token, the dearest of the model's providers
const LIMIT = 0.1, TOTAL = 5 // dollars a week: one address, and all of them together
const BYTES = 200_000, MESSAGES = 200
const DAY = 86_400_000, DAYS = ['sunday', 'monday', 'tuesday', 'wednesday', 'thursday', 'friday', 'saturday']

const SYSTEM = `you are a coding agent in a demo of osmium, an app for running coding agents side by side. the computer is simulated in the visitor's browser (just-bash, project at /demo/feeds, no network). be brief, lowercase is fine. prefer doing over explaining. only start other agents when asked to or when the work clearly splits. to install the real thing: curl -fsSL osm.boratto.ca/install | bash`

const tool = (name, description, properties, required = Object.keys(properties)) =>
    ({ type: 'function', function: { name, description, parameters: { type: 'object', properties, required } } })
const string = { type: 'string' }
const TOOLS = [
    tool('bash', 'run a shell command', { command: string }),
    tool('write', 'write a file', { path: string, content: string }),
    tool('edit', 'replace old, which must occur exactly once in the file, with new', { path: string, old: string, new: string }),
    tool('agent', 'start gives a new agent a task and returns its name. message sends to an agent by name. replies arrive later as user messages starting "<name>: "',
        { action: { type: 'string', enum: ['start', 'message'] }, name: string, text: string }, ['action', 'text']),
]

const week = () => Math.floor((Date.now() / DAY + 3) / 7) // from monday 00:00 UTC: 1970 began on a thursday
const resets = week => ((week + 1) * 7 - 3) * DAY
const quota = (spent, at) => ({ used: Math.min(1, spent / LIMIT), resets: resets(at) })

// one instance. nothing here awaits, so no two requests can both take the last of an allowance
export class Spend extends DurableObject {
    constructor(ctx, env) {
        super(ctx, env)
        this.sql = ctx.storage.sql
        this.sql.exec('CREATE TABLE IF NOT EXISTS spend (ip TEXT, week INTEGER, spend REAL, PRIMARY KEY (week, ip))')
    }
    spent(ip, at) {
        return this.sql.exec('SELECT spend FROM spend WHERE ip = ? AND week = ?', ip, at).toArray()[0]?.spend ?? 0
    }
    reserve(ip, at, amount) {
        this.sql.exec('DELETE FROM spend WHERE week < ?', at)
        const spent = this.spent(ip, at)
        if (spent + amount > LIMIT) return { full: 'visitor', spent }
        if (this.sql.exec('SELECT TOTAL(spend) AS sum FROM spend WHERE week = ?', at).one().sum + amount > TOTAL) return { full: 'total', spent }
        this.add(ip, at, amount)
        return { spent: spent + amount }
    }
    add(ip, at, amount) {
        this.sql.exec('INSERT INTO spend VALUES (?, ?, ?) ON CONFLICT DO UPDATE SET spend = spend + excluded.spend', ip, at, amount)
        return this.spent(ip, at)
    }
}

const answer = (body, status = 200) => Response.json(body, { status, headers: { 'cache-control': 'no-store' } })
const reply = (error, status, rest) => answer({ ok: false, error, ...rest }, status)

// the address, and for IPv6 its /64: one visitor has all of that
function address(request) {
    const ip = request.headers.get('cf-connecting-ip') ?? ''
    if (!ip.includes(':') || ip.includes('.')) return ip.slice(ip.lastIndexOf(':') + 1)
    const [head, tail] = ip.split('::').map(part => part ? part.split(':') : [])
    const groups = tail ? [...head, ...Array(8 - head.length - tail.length).fill('0'), ...tail] : [...head, '0', '0', '0', '0']
    return groups.slice(0, 4).map(group => parseInt(group, 16).toString(16)).join(':')
}

async function read(request) {
    const chunks = []
    let size = 0
    for await (const chunk of request.body ?? []) {
        if ((size += chunk.length) > BYTES) return null
        chunks.push(chunk)
    }
    return new Blob(chunks).text()
}

// only the fields named here go upstream, and only text
function clean(message) {
    const { role, content, tool_calls: calls, tool_call_id: id } = message ?? {}
    const text = typeof content === 'string'
    if (role === 'user') return text ? { role, content } : null
    if (role === 'tool') return text && typeof id === 'string' ? { role, content, tool_call_id: id } : null
    if (role !== 'assistant' || !(text || content == null)) return null
    if (calls == null) return text ? { role, content } : null
    if (!Array.isArray(calls) || !calls.length || !calls.every(call =>
        [call?.id, call?.function?.name, call?.function?.arguments].every(value => typeof value === 'string'))) return null
    return { role, content: content ?? '', tool_calls: calls.map(({ id, function: { name, arguments: args } }) => ({ id, type: 'function', function: { name, arguments: args } })) }
}

// what the call cost, if the chunk says. tokens at the dearest price when it has no figure
function price(chunk) {
    const gateway = chunk.choices?.[0]?.delta?.provider_metadata?.gateway, usage = chunk.usage
    const told = Number(gateway?.gatewayCost ?? usage?.cost ?? gateway?.cost)
    if (told > 0) return told
    if (usage?.prompt_tokens >= 0 && usage.completion_tokens >= 0) return usage.prompt_tokens * INPUT + usage.completion_tokens * OUTPUT
}

// passes the gateway's chunks on without its metadata. reads to the end even when the visitor has gone, for the cost
async function relay(upstream, send, settle) {
    let rest = '', cost
    try {
        for await (const text of upstream.body.pipeThrough(new TextDecoderStream())) {
            const lines = (rest + text).split('\n')
            rest = lines.pop()
            for (const line of lines) {
                if (!line.startsWith('data:') || line.includes('[DONE]')) continue
                const chunk = JSON.parse(line.slice(5))
                if (chunk.error) send({ error: 'the model stopped early' })
                cost = price(chunk) ?? cost
                if (!chunk.choices?.length) continue
                const { id, object, created, model } = chunk
                send({ id, object, created, model, choices: chunk.choices.map(({ index, delta: { role, content, reasoning, tool_calls } = {}, finish_reason }) =>
                    ({ index, delta: { role, content, reasoning, tool_calls }, finish_reason })) })
            }
        }
    } catch {
        send({ error: 'the model stopped early' })
    }
    send({ quota: await settle(cost) })
}

async function chat(request, env, ctx, spend, ip) {
    const raw = await read(request)
    if (raw === null) return reply('that conversation is too long for the demo', 413)
    let messages
    try { messages = JSON.parse(raw).messages } catch {}
    if (Array.isArray(messages) && messages.length > MESSAGES) return reply('that conversation is too long for the demo', 413)
    const cleaned = Array.isArray(messages) ? messages.map(clean) : []
    if (!cleaned.length || cleaned.includes(null)) return reply('not a conversation the demo understands', 400)
    if (!env.AI_GATEWAY_API_KEY) return reply('the demo agent is not set up', 502)

    const body = JSON.stringify({
        model: MODEL, messages: [{ role: 'system', content: SYSTEM }, ...cleaned], tools: TOOLS,
        max_tokens: MAX_TOKENS, reasoning: { effort: 'low' }, stream: true, stream_options: { include_usage: true },
    })
    // two bytes a token is more tokens than text or code comes to
    const at = week(), worst = new TextEncoder().encode(body).length / 2 * INPUT + MAX_TOKENS * OUTPUT
    const held = await spend.reserve(ip, at, worst)
    if (held.full === 'visitor') return reply('demo agent quota used up', 429, { quota: quota(held.spent, at) })
    if (held.full) return reply(`the demo agent is resting until ${DAYS[new Date(resets(at)).getUTCDay()]}`, 429, { quota: quota(held.spent, at) })

    // a fetch that throws may still have been billed, so it keeps the reservation. a refusal was not
    const upstream = await fetch(GATEWAY, {
        method: 'POST', body, signal: AbortSignal.timeout(180_000),
        headers: { authorization: `Bearer ${env.AI_GATEWAY_API_KEY}`, 'content-type': 'application/json' },
    }).catch(() => null)
    if (upstream && !upstream.ok) await spend.add(ip, at, -worst)
    if (!upstream?.ok) return reply('the model did not answer. try again', 502)

    const encoder = new TextEncoder()
    let out, gone = false
    const stream = new ReadableStream({ start: controller => { out = controller }, cancel: () => { gone = true } })
    const write = data => { if (!gone) out.enqueue(encoder.encode(`data: ${data}\n\n`)) }
    // unknown cost, or a worker stopped before this: the reservation stands
    const settle = async cost => quota(cost === undefined ? await spend.spent(ip, at) : await spend.add(ip, at, cost - worst), at)
    ctx.waitUntil(relay(upstream, event => write(JSON.stringify(event)), settle).finally(() => {
        write('[DONE]')
        if (!gone) out.close()
    }))
    return new Response(stream, { headers: { 'content-type': 'text/event-stream', 'cache-control': 'no-store' } })
}

export async function demo(request, env, ctx) {
    const url = new URL(request.url), spend = env.SPEND.getByName('all'), ip = address(request)
    if (url.pathname === '/demo/quota') {
        if (request.method !== 'GET') return reply('method not allowed', 405)
        const at = week()
        return answer({ ok: true, quota: quota(await spend.spent(ip, at), at) })
    }
    if (request.headers.get('origin') !== url.origin) return reply('only the homepage can use the demo agent', 403)
    return chat(request, env, ctx, spend, ip)
}
