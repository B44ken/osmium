import { expect, setSystemTime, test } from 'bun:test'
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

test('a line of words, as `claude -p /usage` prints them', () => {
    const at = (...parts: [number, number, number, number, number?]) => +new Date(...parts)
    const line = (resets: string) => parse(`Current session: 29% used · 1h 34m of 5h · resets ${resets} (America/Toronto)\n`)
    try {
        setSystemTime(new Date(2026, 11, 27, 22, 0))
        expect(line('Dec 28 at 1:10am')).toEqual({ percent: 29, resets: at(2026, 11, 28, 1, 10) })
        expect(line('Dec 30 at 3am')).toEqual({ percent: 29, resets: at(2026, 11, 30, 3) })
        expect(line('Jan 2 at 12pm')).toEqual({ percent: 29, resets: at(2027, 0, 2, 12) })
        expect(line('11pm')).toEqual({ percent: 29, resets: at(2026, 11, 27, 23) })
        expect(line('1:10am')).toEqual({ percent: 29, resets: at(2026, 11, 28, 1, 10) })
        expect(line('someday')).toBeUndefined()
        expect(parse('Current week: 0% used')).toEqual({ percent: 0 })
    } finally { setSystemTime() }
})
