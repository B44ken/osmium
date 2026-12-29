// the `agent` tool: stateless MCP over HTTP. all agents share one opencode, which mixes up servers of one folder,
// so they have one address, and each call says which of its sessions made it
import { ACTIONS, type Act } from './peers'

const description = `Control the other osmium agents.
- list: list running agents and the 20 latest stopped ones (id, name, title, status, busy, model, cwd, loop, parent).
- read (name, last? default 20): read an agent's status and its last transcript rows.
- message (name, text, when?): send text to an agent. It joins the receiver's running turn after its current tool call, cancelling nothing. With when queue it waits for that turn to end instead; with when interrupt it cancels the turn, tool call included, and starts a new one. Messaging a stopped agent reopens it. Replies arrive as new messages, so end your turn instead of polling.
- start (text, model?, cwd?): start a new agent with the prompt text and get its name. model is PROVIDER/MODEL such as claude/sonnet, codex/MODEL or vercel/deepseek/deepseek-v4.1-flash; omit it for the default. cwd is relative to yours.
- rename (name, text): retitle an agent; empty text goes back to the default title. name defaults to you.
- end_loop (name): end an agent's loop; name defaults to you. A looping agent should call end_loop once nothing is left to do, or osmium wakes it to continue after a quiet wait.
- stop (name): stop another agent, cutting off its turn. Its chat is kept, and a message reopens it.`

const inputSchema = {
    type: 'object',
    properties: {
        action: { type: 'string', enum: [...ACTIONS], description: 'what to do' },
        name: { type: 'string', description: 'the agent to act on: a name, id or title. defaults to you for rename and end_loop' },
        text: { type: 'string', description: 'message text, start prompt, or new title for rename (empty restores the default)' },
        last: { type: 'integer', minimum: 0, description: 'read: how many of the latest rows to return, default 20' },
        when: { type: 'string', enum: ['queue', 'interrupt'], description: 'message: queue waits until the receiver\'s current turn ends, interrupt cancels that turn. leave it out to join the turn' },
        model: { type: 'string', description: 'start: provider/model, or a provider for its default model' },
        cwd: { type: 'string', description: 'start: working directory, relative to yours' },
    },
    required: ['action'],
}

const ok = (id: any, result: any) => Response.json({ jsonrpc: '2.0', id, result })
const fail = (id: any, code: number, message: string) => Response.json({ jsonrpc: '2.0', id, error: { code, message } })

export async function tool(request: Request, act: Act, find: (session: string) => Promise<{ id: string } | undefined>): Promise<Response> {
    if (request.method !== 'POST') return Response.json({ error: 'POST JSON-RPC to /mcp' }, { status: 405 })
    let message: any
    try { message = await request.json() } catch { return Response.json({ jsonrpc: '2.0', id: null, error: { code: -32700, message: 'Parse error' } }, { status: 400 }) }
    if (!message || typeof message !== 'object' || Array.isArray(message)) return fail(null, -32600, 'Invalid Request')
    if (!('id' in message)) return new Response(null, { status: 202 })
    const { id: rid, method, params } = message
    if (method === 'initialize') return ok(rid, { protocolVersion: params?.protocolVersion, capabilities: { tools: {} }, serverInfo: { name: 'osmium', version: '0.1' } })
    if (method === 'ping') return ok(rid, {})
    if (method === 'tools/list') return ok(rid, { tools: [{ name: 'agent', description, inputSchema, _meta: { 'anthropic/alwaysLoad': true } }] })
    if (method === 'tools/call') {
        if (params?.name !== 'agent') return fail(rid, -32602, `unknown tool: ${params?.name}`)
        // a subagent of opencode's own is a session nobody here knows. it may do what a script may, but as no one else
        const session = params._meta?.['ai.opencode/sessionID'], caller = typeof session === 'string' ? await find(session) : undefined
        const { status, body } = await act(params.arguments ?? {}, caller && { id: caller.id })
        return ok(rid, { content: [{ type: 'text', text: JSON.stringify(body) }], ...(status >= 400 ? { isError: true } : {}) })
    }
    return fail(rid, -32601, 'Method not found')
}
