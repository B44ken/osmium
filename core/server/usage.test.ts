import { expect, test } from 'bun:test'
import { parse } from './usage'

test('a percentage and when it resets', () => {
    const resets = Date.UTC(2027, 0, 1)
    const cases: [string, ReturnType<typeof parse>][] = [
        ['42\n', { percent: 42 }], ['42.5%', { percent: 42.5 }], ['4.2e-05', { percent: 4.2e-5 }], ['0', { percent: 0 }], ['-3', { percent: 0 }], ['140', { percent: 100 }],
        ['42 2027-01-01T00:00:00Z', { percent: 42, resets }], [`42 ${resets / 1000}`, { percent: 42, resets }], [`42 ${resets}`, { percent: 42, resets }],
        ['welcome back\n42\r\n', { percent: 42 }],
        ['', undefined], ['oops', undefined], ['42 of 100', undefined], ['used 42', undefined], ['42 2027-99-99', undefined], ['1.2.3', undefined], ['42\nerror', undefined],
    ]
    for (const [printed, value] of cases) expect([printed, parse(printed)]).toEqual([printed, value])
})
