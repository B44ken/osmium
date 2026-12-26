// a real child process replaying the provider protocol, without model calls or credentials.
import type { msgIn, msgOut } from "../../proto"
const emit = (event: msgOut) => process.send!(event)
const session = process.argv[3] || 'backend-session'
const models = (current: string) => emit({ t: 'models', models: { current, list: [{ value: 'small', name: 'Small' }, { value: 'large', name: 'Large' }] } })
const end = () => emit({ t: 'end', error: false })
const delta = (response: string) => emit({ t: 'delta', response })
// each allow streams the next piece, so a test can look at a reply that has only partly arrived
const pieces: string[] = []
const stream = () => { delta(pieces.shift()!); if (pieces.length) emit({ t: 'ask', id: 'table', name: 'Read', input: {} }); else end() }

process.on('message', async (message: msgIn) => {
    if (message.t === 'stop') { delta('stopped'); end(); return }
    if (message.t === 'perm') {
        if (message.id === 'table') { stream(); return }
        if (message.id === 'tools') {
            const long = { t: 'tool', id: 'one', name: 'PowerShell', input: { command: `echo start\necho ${'long '.repeat(200)}` } } as const
            emit({ t: 'tool', id: 'two', name: 'Grep', input: { pattern: 'needle', path: '/tmp' } }); emit(long)
            end(); emit(long); return
        }
        delta(message.allow ? 'allowed' : 'denied'); end(); return
    }
    if (message.t === 'answer') { delta(JSON.stringify(message.answers)); end(); return }
    if (message.t === 'model') { emit({ t: 'session', id: session, spec: `fixture/${message.value}` }); models(message.value); delta('model notice'); return }
    if (message.t !== 'say') return
    if (message.steer) {
        if (message.text.includes('steer fails')) emit({ t: 'steerFailed', id: message.id })
        return
    }
    // with images, answer with the blocks the agent would be given, the primer aside
    if (message.images) {
        const { promptContent } = await import('../../acp')
        const blocks = promptContent(message.text, message.images).map(block => block.type === 'text' ? block.text.replace(/^<osmium>.*?<\/osmium>\n\n/s, '')
            : block.type === 'image' ? `${block.mimeType} ${block.data}` : block.type)
        delta(JSON.stringify(blocks.filter(Boolean))); end(); return
    }
    const text = message.text.replace(/^<osmium>.*?<\/osmium>\n\n/s, '')
    if (/^stream(\s|$)/.test(text)) {
        // normal streaming speed: one small piece every ~40ms (25/s), e.g. "stream 500 40" for 20 seconds
        const [, count = '500', gap = '40'] = text.split(/\s+/)
        for (let i = 0; i < Number(count); i++) {
            delta(i % 25 === 0 ? `\n**part ${i}** ` : `token${i} `)
            await Bun.sleep(Number(gap))
        }
        end(); return
    }
    switch (text) {
        case 'show me how the agent works':
            delta('the agent streams **responses** and `tool calls`.\nhere is a [link](https://example.com).\n\n# heading\n- first item\n- second item')
            emit({ t: 'tool', name: 'Read', input: { path: '/Users/brad/git/osmium/core/agent/index.ts' } })
            delta('ready to continue.')
            emit({ t: 'end', error: true })
            emit({ t: 'ask', id: 'permission', name: 'Read', input: {} })
            emit({ t: 'askq', id: 'question', questions: [{ question: 'which approach?', header: 'approach', options: [{ label: 'small', description: 'keep the change focused' }, { label: 'broad', description: 'update every caller' }] }] })
            end(); return
        case 'permissions': emit({ t: 'ask', id: 'permission', name: 'Read', input: {} }); return
        case 'questions': emit({ t: 'askq', id: 'question', questions: [
            { question: 'which approach?', header: 'approach', options: [{ label: 'small', description: 'focused' }, { label: 'broad' }] },
            { question: 'which checks?', multiSelect: true, options: [{ label: 'unit' }, { label: 'browser' }] },
        ] }); return
        case 'form': emit({ t: 'askq', id: 'form', title: 'details', questions: [
            { id: 'name', question: 'your name', required: true, options: [] },
            { id: 'mode', question: 'mode', required: false, options: [{ label: 'simple', value: 'simple_value' }] },
        ] }); return
        case 'dismiss':
            emit({ t: 'ask', id: 'dismissed', name: 'Read', input: {} })
            await Bun.sleep(200)
            emit({ t: 'dismiss', id: 'dismissed' }); end(); return
        case 'ask later':   // codex can ask and end its turn, leaving the question open
            emit({ t: 'askq', id: 'later', questions: [{ question: 'which one?', options: [{ label: 'this' }] }] }); end(); return
        case 'wait': delta('working'); return
        case 'exit': process.exit(7)
        case 'stderr exit': {
            const adapter = Bun.spawn([process.execPath, '-e', 'console.error("provider authentication failed: sign in again"); process.exit(1)'], { stderr: 'inherit' })
            await adapter.exited
            throw new Error('adapter exited')
        }
        case 'resume': delta(`${process.argv[3]}|${process.argv[4]}`); end(); return
        case 'cwd': delta(process.cwd()); end(); return
        case 'unsafe': delta('<img src=x onerror=alert(1)> [click](javascript:alert(1)) **safe**'); end(); return
        case 'table':
            pieces.push('intro\n| name | note |\n|:--', `|--:|\n| **a** | ${'w'.repeat(200)}`, ' |\n| b', ' | 2 |\n\nafter the table')
            stream(); return
        case 'tools':   // calls made at once, whose arguments are yet to arrive
            for (const [id, name] of [['one', 'PowerShell'], ['two', 'Grep'], ['three', 'EnterPlanMode']] as const) emit({ t: 'tool', id, name, input: {} })
            emit({ t: 'ask', id: 'tools', name: 'Read', input: {} }); return
        case 'long':
            for (let i = 0; i < 70; i++) { delta(`line ${i}\n`); emit({ t: 'tool', name: 'Read', input: { path: `/tmp/${i}.txt` } }) }
            return
        case 'extras':
            emit({ t: 'commands', commands: [{ name: 'review', description: 'review the diff' }, { name: 'compact', description: 'compact' }] })
            emit({ t: 'context', used: 25, size: 100 })
            emit({ t: 'title', text: 'a better title' })
            emit({ t: 'plan', entries: [{ content: 'look', status: 'completed' }, { content: 'fix', status: 'in_progress' }] })
            emit({ t: 'note', id: 'compaction', text: 'compacting context…' }); emit({ t: 'note', id: 'compaction', text: 'context compacted' })
            emit({ t: 'tool', id: 'call', name: 'Bash', input: { command: 'ls' } })
            emit({ t: 'toolResult', id: 'call', status: 'failed', output: 'no such file' })
            end(); return
        case 'finish later':
            delta('waiting')
            await Bun.sleep(400)
            delta(' done'); end(); return
        default:
            emit({ t: 'delta', think: 'thinking ', response: 'ignored' })
            await Bun.sleep(40)
            delta('hello **world**')
            emit({ t: 'tool', name: 'Read', input: { path: '/tmp/example.ts' } })
            delta('finished'); end()
    }
})
await Bun.sleep(100)
emit({ t: 'session', id: process.argv[3] || 'backend-session', spec: process.argv[4] || 'fixture/model' })
models('small')
emit({ t: 'ready' })
