// the demo's `bun`, a small stand-in: runs a file or its tests in a worker, inside the sealed frame at /sandbox/ (build.ts, demo-shell.ts)
import { transform } from 'sucrase'

type Job = { args: string[]; cwd: string; color: boolean; files: Record<string, string> }
const scope = globalThis as any
const send = scope.postMessage.bind(scope) as (message: object) => void
const later = setTimeout.bind(scope)
let printed = 0
const print = (to: 'out' | 'err', text: string) => { if (printed < 100_000) { printed += text.length; send({ [to]: text }) } }

const show = (value: unknown, seen = new Set<object>()): string => {
    if (typeof value === 'string') return JSON.stringify(value)
    if (typeof value === 'function') return `[Function: ${value.name || 'anonymous'}]`
    if (typeof value === 'bigint') return `${value}n`
    if (value instanceof Error) return `${value.name}: ${value.message}`
    if (value instanceof RegExp || !value || typeof value !== 'object') return String(value)
    if (value instanceof Date) return value.toJSON() ?? 'Invalid Date'
    if (seen.has(value)) return '[Circular]'
    seen.add(value)
    const list = (parts: string[], open: string, close: string) => parts.length ? `${open} ${parts.join(', ')} ${close}` : open + close
    const text = value instanceof Map || value instanceof Set ? `${value.constructor.name} ${show([...value], seen)}`
        : Array.isArray(value) ? list(value.map(item => show(item, seen)), '[', ']')
        : list(Object.entries(value).map(([key, item]) => `${key}: ${show(item, seen)}`), '{', '}')
    seen.delete(value)
    return text
}
const said = (to: 'out' | 'err') => (...values: unknown[]) => print(to, `${values.map(value => typeof value === 'string' ? value : show(value)).join(' ')}\n`)
Object.assign(console, { log: said('out'), info: said('out'), debug: said('out'), error: said('err'), warn: said('err') })

// expect
function equal(a: any, b: any, strict = false): boolean {
    if (Object.is(a, b)) return true
    if (!a || !b || typeof a !== 'object' || typeof b !== 'object' || Object.prototype.toString.call(a) !== Object.prototype.toString.call(b)) return false
    if (a instanceof Date || a instanceof RegExp) return String(+a) === String(+b) && String(a) === String(b)
    if (a instanceof Map || a instanceof Set) return equal([...a], [...b], strict)
    if (strict && Object.getPrototypeOf(a) !== Object.getPrototypeOf(b)) return false
    const keys = (object: any) => Object.keys(object).filter(key => strict || object[key] !== undefined)
    return a.length === b.length && keys(a).length === keys(b).length && keys(a).every(key => Object.hasOwn(b, key) && equal(a[key], b[key], strict))
}
const within = (object: any, part: any): boolean => part && typeof part === 'object' && !(part instanceof Date)
    ? !!object && Object.keys(part).every(key => within(object[key], part[key])) : equal(object, part)
const matches = (error: any, wanted: any) => wanted === undefined || (typeof wanted === 'function' ? error instanceof wanted
    : wanted instanceof RegExp ? wanted.test(error?.message) : String(error?.message).includes(wanted.message ?? wanted))
const matchers: Record<string, (received: any, ...expected: any[]) => boolean> = {
    toBe: (a, b) => Object.is(a, b),
    toEqual: (a, b) => equal(a, b),
    toStrictEqual: (a, b) => equal(a, b, true),
    toBeTruthy: a => !!a,
    toBeFalsy: a => !a,
    toBeNull: a => a === null,
    toBeUndefined: a => a === undefined,
    toBeDefined: a => a !== undefined,
    toBeNaN: a => Number.isNaN(a),
    toBeGreaterThan: (a, b) => a > b,
    toBeGreaterThanOrEqual: (a, b) => a >= b,
    toBeLessThan: (a, b) => a < b,
    toBeLessThanOrEqual: (a, b) => a <= b,
    toBeCloseTo: (a, b, digits = 2) => Math.abs(a - b) < 10 ** -digits / 2,
    toBeInstanceOf: (a, b) => a instanceof b,
    toContain: (a, b) => typeof a === 'string' ? a.includes(b) : [...a].includes(b),
    toContainEqual: (a, b) => [...a].some(item => equal(item, b)),
    toHaveLength: (a, b) => a?.length === b,
    toHaveProperty: (a, path, ...value) => {
        for (const key of Array.isArray(path) ? path : path.split('.')) { if (a == null || !(key in Object(a))) return false; a = a[key] }
        return !value.length || equal(a, value[0])
    },
    toMatch: (a, b) => typeof b === 'string' ? a.includes(b) : b.test(a),
    toMatchObject: (a, b) => within(a, b),
}
// `then` is how .resolves and .rejects hold back until the promise has settled
function expect(received: any, not = false, then?: 'resolves' | 'rejects'): any {
    const check = (name: string, value: any, expected: any[], pass: boolean) => {
        if (pass !== not) return
        const wanted = expected.length ? `Expected: ${not ? 'not ' : ''}${expected.map(item => show(item)).join(', ')}\n` : ''
        throw new Error(`expect(received)${not ? '.not' : ''}.${name}(${expected.length ? 'expected' : ''})\n\n${wanted}Received: ${show(value)}`)
    }
    const apply = (name: string, value: any, expected: any[]) => {
        if (name !== 'toThrow') return check(name, value, expected, matchers[name]!(value, ...expected))
        let thrown = then === 'rejects', error = value
        if (!then) try { value() } catch (caught) { thrown = true; error = caught }
        check(name, thrown ? error : 'no error', expected, thrown && matches(error, expected[0]))
    }
    const api: any = Object.fromEntries([...Object.keys(matchers), 'toThrow'].map(name => [name, (...expected: any[]) => !then ? apply(name, received, expected)
        : Promise.resolve(received).then(
            value => { if (then === 'rejects') throw new Error(`expected a rejection, got ${show(value)}`); apply(name, value, expected) },
            error => { if (then === 'resolves') throw error; apply(name, error, expected) })]))
    if (!not) Object.defineProperty(api, 'not', { get: () => expect(received, true, then) })
    if (!then) for (const key of ['resolves', 'rejects'] as const) Object.defineProperty(api, key, { get: () => expect(received, not, key) })
    return api
}

// bun:test
type Hook = () => unknown
type Test = { name: string; run?: Hook; before: Hook[]; after: Hook[] }
let tests: Test[] = [], firsts: Hook[] = [], lasts: Hook[] = []
let group = { name: '', before: [] as Hook[], after: [] as Hook[] }
const test = Object.assign((name: string, run: Hook) => { tests.push({ name: group.name + name, run, before: group.before, after: group.after }) },
    { skip: (name: string, _?: Hook) => { tests.push({ name: group.name + name, before: [], after: [] }) }, todo: (name: string) => test.skip(name) })
const describe = (name: string, body: Hook) => {
    const outer = group
    group = { name: `${group.name}${name} > `, before: [...group.before], after: [...group.after] }
    body()
    group = outer
}
const bunTest = { test, it: test, describe, expect: (received: unknown) => expect(received),
    beforeEach: (hook: Hook) => { group.before.push(hook) }, afterEach: (hook: Hook) => { group.after.push(hook) },
    beforeAll: (hook: Hook) => { firsts.push(hook) }, afterAll: (hook: Hook) => { lasts.push(hook) } }

// files and modules
let job: Job
const resolve = (from: string, path: string) => {
    const parts: string[] = []
    for (const part of (path.startsWith('/') ? path : `${from}/${path}`).split('/')) if (part === '..') parts.pop(); else if (part && part !== '.') parts.push(part)
    return `/${parts.join('/')}`
}
const find = (path: string) => ['', '.ts', '.tsx', '.js', '.json', '/index.ts', '/index.js'].map(end => path + end).find(path => Object.hasOwn(job.files, path))
const read = (path: string) => {
    if (!Object.hasOwn(job.files, path)) throw new Error(`ENOENT: no such file or directory, open '${path}'`)
    return job.files[path]!
}
const file = (path: string) => {
    const full = resolve(job.cwd, path)
    return { name: full, exists: async () => Object.hasOwn(job.files, full), text: async () => read(full), json: async () => JSON.parse(read(full)) }
}
const Bun = {
    file,
    async write(to: string | { name: string }, data: any) {
        const path = resolve(job.cwd, typeof to === 'string' ? to : to.name)
        const text = typeof data === 'string' ? data : data?.text ? await data.text() : new TextDecoder().decode(data)
        job.files[path] = text
        send({ write: [path, text] })
        return text.length
    },
}

const modules = new Map<string, { exports: any }>()
const pending: Promise<unknown>[] = [] // modules that await at the top
const AsyncFunction = (async () => {}).constructor as FunctionConstructor
function load(path: string, main = false): any {
    const known = modules.get(path)
    if (known) return known.exports
    const module = { exports: {} as any }, dir = path.slice(0, path.lastIndexOf('/')) || '/'
    modules.set(path, module)
    if (path.endsWith('.json')) return module.exports = JSON.parse(read(path))
    const code = transform(read(path).replace(/^#!.*/, ''), { transforms: ['typescript', 'imports'], filePath: path }).code.replace(/\bimport\.meta\b/g, 'importMeta')
    const require = (name: string) => {
        if (name === 'bun:test') return bunTest
        if (name === 'bun') return Bun
        const found = /^[./]/.test(name) && find(resolve(dir, name))
        if (!found) throw new Error(`Cannot find module '${name}'. this demo's bun has the project's own files, bun:test, Bun.file and Bun.write`)
        return load(found)
    }
    const Kind = /\bawait\b/.test(code) ? AsyncFunction : Function
    const result: any = new Kind('require', 'module', 'exports', 'importMeta', code)(require, module, module.exports, { main, path, dir })
    if (result) { result.catch(() => {}); pending.push(result) }
    return module.exports
}
const settle = async () => { while (pending.length) await pending.shift() }
const why = (error: any) => `error: ${error?.message ?? error}\n`

async function runTests(filters: string[]) {
    const found = Object.keys(job.files).filter(path => path.startsWith(`${job.cwd.replace(/\/$/, '')}/`) && /[._](test|spec)\.[jt]sx?$/.test(path) && !path.includes('/node_modules/'))
        .filter(path => !filters.length || filters.some(filter => path.includes(filter.replace(/^\.\//, '')))).sort()
    if (!found.length) { print('err', 'error: no test files found\n'); return 1 }
    const paint = (code: number, text: string) => job.color ? `\x1b[${code}m${text}\x1b[0m` : text
    let pass = 0, fail = 0, skip = 0
    for (const path of found) {
        print('err', `\n${path.slice(job.cwd.replace(/\/$/, '').length + 1)}:\n`)
        tests = []; firsts = []; lasts = []
        try {
            load(path)
            await settle()
            for (const hook of firsts) await hook()
            for (const { name, run, before, after } of tests) {
                if (!run) { skip++; print('err', `» ${name}\n`); continue }
                try {
                    for (const hook of before) await hook()
                    await run()
                    for (const hook of after) await hook()
                    pass++; print('err', `${paint(32, '✓')} ${name}\n`)
                } catch (error) { fail++; print('err', `${why(error)}${paint(31, '✗')} ${name}\n`) }
            }
            for (const hook of lasts) await hook()
        } catch (error) { fail++; print('err', why(error)) }
    }
    const total = pass + fail + skip
    print('err', `\n ${paint(32, `${pass} pass`)}\n${skip ? ` ${skip} skip\n` : ''} ${fail ? paint(31, `${fail} fail`) : '0 fail'}\nRan ${total} test${total === 1 ? '' : 's'} across ${found.length} file${found.length === 1 ? '' : 's'}.\n`)
    return fail ? 1 : 0
}

async function main() {
    let [first, ...rest] = job.args
    if (first === 'test') return runTests(rest)
    if (first === 'run') [first, ...rest] = rest
    if (first === '-e') { job.files[`${job.cwd}/[eval].ts`] = rest[0] ?? ''; first = '[eval].ts' }
    if (!first || first.startsWith('-')) { print('err', 'this demo has a small stand-in for bun: `bun test`, `bun FILE` and `bun -e CODE`\n'); return 1 }
    const path = find(resolve(job.cwd, first))
    if (!path) { print('err', `error: Module not found "${first}"\n`); return 1 }
    scope.process.argv = ['bun', path, ...rest]
    load(path, true)
    await settle()
    return scope.process.exitCode ?? 0
}

// a timer keeps the program going, as in bun
const timers = new Set<unknown>()
const clear = clearTimeout.bind(scope)
scope.setTimeout = (run: (...args: any[]) => void, ms?: number, ...args: unknown[]) => {
    const id = later(() => { timers.delete(id); run(...args) }, ms)
    timers.add(id)
    return id
}
scope.clearTimeout = (id: any) => { timers.delete(id); clear(id) }

const exit = Symbol()
let finished = false
const finish = (code: number) => { if (!finished) { finished = true; send({ code }) } }
const crash = (error: any) => { if (error !== exit) { print('err', why(error)); finish(1) } }
addEventListener('error', event => { event.preventDefault(); crash((event as ErrorEvent).error) })
addEventListener('unhandledrejection', event => { event.preventDefault(); crash((event as PromiseRejectionEvent).reason) })

onmessage = async ({ data }) => {
    job = data
    Object.assign(scope, bunTest, { Bun, fetch: async () => { throw new Error('this demo has no network') } })
    scope.process = { argv: [], env: {}, exitCode: undefined, cwd: () => job.cwd, exit: (code = 0) => { finish(code); throw exit },
        stdout: { write: (text: string) => print('out', String(text)) }, stderr: { write: (text: string) => print('err', String(text)) } }
    try {
        const code = await main()
        while (timers.size) await new Promise(done => later(done, 10))
        finish(code)
    } catch (error) { crash(error) }
}
