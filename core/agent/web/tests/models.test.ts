import { expect, test } from 'bun:test'
import { mkdir, mkdtemp, readFile, rm, writeFile } from 'node:fs/promises'
import { tmpdir } from 'node:os'
import { join } from 'node:path'
import { Models } from '../models'

const dir = () => mkdtemp(join(tmpdir(), 'osmium-models-'))
const DAY = 24 * 60 * 60_000
const names = { 'deepseek/deepseek-v4.1-flash': 'DeepSeek V4.1 Flash', 'zai/glm-5.4': 'GLM 5.4' }
const cache = async (home: string, body: object) => {
    await mkdir(join(home, '.osm'), { recursive: true })
    await writeFile(join(home, '.osm', 'models.json'), JSON.stringify(body))
}
const response = (data: any[]) => async () => ({ ok: true, status: 200, json: async () => ({ data }) })

test('claude is always first with Opus, Sonnet and Haiku; no key means no token pass group', async () => {
    const home = await dir()
    try {
        const models = new Models({ home, ids: ['deepseek/deepseek-v4.1-flash'], env: {}, fetch: async () => { throw new Error('offline') } })
        expect(models.groups()).toEqual({ groups: [{ name: 'claude', models: [
            { spec: 'claude/opus', name: 'Opus' }, { spec: 'claude/sonnet', name: 'Sonnet' }, { spec: 'claude/haiku', name: 'Haiku' },
        ] }] })
        const keyed = new Models({ home, ids: ['deepseek/deepseek-v4.1-flash'], env: { AI_GATEWAY_API_KEY: 'k' }, fetch: async () => { throw new Error('offline') } })
        expect(keyed.groups().groups.map(group => group.name)).toEqual(['claude', 'token pass'])
    } finally { await rm(home, { recursive: true, force: true }) }
})

test('the token pass group uses the user list, opencode vercel specs, and saved names offline', async () => {
    const home = await dir()
    try {
        await cache(home, { at: Date.now(), names })
        await mkdir(join(home, '.config/opencode'), { recursive: true })
        await writeFile(join(home, '.config/opencode/opencode.jsonc'), '{"provider":{"vercel":{"options":{"apiKey":"file-key"}}}}')
        let called = 0
        const models = new Models({ home, ids: ['deepseek/deepseek-v4.1-flash', 'zai/glm-5.4'], env: {}, now: () => Date.now(), fetch: async () => { called++; throw new Error('offline') } })
        const groups = models.groups().groups
        expect(groups).toHaveLength(2)
        expect(groups[1]).toEqual({ name: 'token pass', models: [
            { spec: 'opencode/vercel/deepseek/deepseek-v4.1-flash', name: 'DeepSeek V4.1 Flash' },
            { spec: 'opencode/vercel/zai/glm-5.4', name: 'GLM 5.4' },
        ] })
        expect(called).toBe(0)
    } finally { await rm(home, { recursive: true, force: true }) }
})

test('entries with the same name get the shortest trailing part of the id that tells them apart', async () => {
    const home = await dir()
    try {
        const ids = ['deepseek/deepseek-v4.1-flash', 'deepseek/deepseek-v4.1-flash-1017', 'deepseek/deepseek-v4.1-flash-1214']
        await cache(home, { at: Date.now(), names: Object.fromEntries(ids.map(id => [id, 'DeepSeek V4.1 Flash'])) })
        const models = new Models({ home, ids, env: { AI_GATEWAY_API_KEY: 'k' } })
        expect(models.groups().groups[1]!.models.map(model => model.name)).toEqual([
            'DeepSeek V4.1 Flash', 'DeepSeek V4.1 Flash 1017', 'DeepSeek V4.1 Flash 1214',
        ])
        // names that already differ are left alone
        await cache(home, { at: Date.now(), names: { ...names } })
        const different = new Models({ home, ids: ['deepseek/deepseek-v4.1-flash', 'zai/glm-5.4'], env: { AI_GATEWAY_API_KEY: 'k' } })
        expect(different.groups().groups[1]!.models.map(model => model.name)).toEqual(['DeepSeek V4.1 Flash', 'GLM 5.4'])
    } finally { await rm(home, { recursive: true, force: true }) }
})

test('names are fetched from the gateway list when missing, saved in ~/.osm, and reused offline', async () => {
    const home = await dir()
    try {
        const urls: string[] = []
        const models = new Models({ home, ids: ['zai/glm-5.4'], env: { AI_GATEWAY_API_KEY: 'k' }, now: () => 1000,
            fetch: async (url: string) => { urls.push(url); return { ok: true, status: 200, json: async () => ({ object: 'list', data: [
                { id: 'zai/glm-5.4', name: 'GLM 5.4', type: 'language' }, { id: 'other/model', name: 'Other' },
            ] }) } } })
        // known before the list arrives has a readable name, never a raw id
        expect(models.groups().groups[1]!.models[0]!.name).toBe('Glm 5.4')
        await models.refresh()
        expect(urls).toEqual(['https://ai-gateway.vercel.sh/v1/models'])
        expect(models.groups().groups[1]!.models[0]!.name).toBe('GLM 5.4')
        expect(JSON.parse(await readFile(join(home, '.osm/models.json'), 'utf8'))).toEqual({ at: 1000, names: { 'zai/glm-5.4': 'GLM 5.4', 'other/model': 'Other' } })

        const offline = new Models({ home, ids: ['zai/glm-5.4'], env: { AI_GATEWAY_API_KEY: 'k' }, now: () => 2000,
            fetch: async () => { throw new Error('offline') } })
        expect(offline.groups().groups[1]!.models[0]!.name).toBe('GLM 5.4')
    } finally { await rm(home, { recursive: true, force: true }) }
})

test('a stale saved list is refreshed on the next read, a fresh one is not, and the id list can change live', async () => {
    const home = await dir()
    try {
        await cache(home, { at: 1000, names: { 'zai/glm-5.4': 'Old GLM' } })
        let ids = ['zai/glm-5.4'], calls = 0
        const models = new Models({ home, ids: () => ids, env: { AI_GATEWAY_API_KEY: 'k' }, now: () => 1000 + DAY + 1,
            fetch: async () => { calls++; return { ok: true, status: 200, json: async () => ({ data: [{ id: 'zai/glm-5.4', name: 'GLM 5.4' }, { id: 'zai/glm-5.3', name: 'GLM 5.3' }] }) } } })
        expect(models.groups().groups[1]!.models.map(model => model.spec)).toEqual(['opencode/vercel/zai/glm-5.4'])
        expect(calls).toBe(1)
        await models.refresh()
        expect(models.groups().groups[1]!.models[0]!.name).toBe('GLM 5.4')
        ids = ['zai/glm-5.4', 'zai/glm-5.3']
        expect(models.groups().groups[1]!.models.map(model => model.name)).toEqual(['GLM 5.4', 'GLM 5.3'])
        expect(calls).toBe(1)
    } finally { await rm(home, { recursive: true, force: true }) }
})
