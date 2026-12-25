import { expect, test } from 'bun:test'
import { createHash } from 'node:crypto'
import { encodeQr, qrTerminal } from './qr'

const emptyRows: string[] = [
    '#######..#..#.#######',
    '#.....#.#..#..#.....#',
    '#.###.#..#....#.###.#',
    '#.###.#.#..#..#.###.#',
    '#.###.#...###.#.###.#',
    '#.....#.###.#.#.....#',
    '#######.#.#.#.#######',
    '..........###........',
    '#####.####..##.#.#.#.',
    '.##....##.#.#..#..#..',
    '...#..#.#.##.#..#####',
    '#...#....##....##.#.#',
    '###..####..#.#..#####',
    '........#######..#...',
    '#######.###.#.##.....',
    '#.....#..######..#...',
    '#.###.#.###.#..#..#..',
    '#.###.#.##..#..#..#..',
    '#.###.#.##.#.#..###..',
    '#.....#.##.....##.#..',
    '#######.#.##.#..####.',
]

const shortUrlRows: string[] = [
    '#######.#.#.##..#.#######',
    '#.....#..#####..#.#.....#',
    '#.###.#.###..####.#.###.#',
    '#.###.#.###.####..#.###.#',
    '#.###.#.#..######.#.###.#',
    '#.....#...##.##.#.#.....#',
    '#######.#.#.#.#.#.#######',
    '..........#.#..##........',
    '####..#.#.####.###..###.#',
    '#.##...#..#.##...#.#...#.',
    '.....##..#####..#####....',
    '#.#.##.#.##..........##..',
    '#...#.#..##.#.##.##.#.###',
    '.##..#.#...##.#######...#',
    '.#...##..#.#.#..#...#.##.',
    '#......#####..#######...#',
    '..###.##.##.#.###########',
    '........#.#...#.#...#.#.#',
    '#######...#..##.#.#.#.###',
    '#.....#..###.####...#...#',
    '#.###.#......##.######...',
    '#.###.#.##.....#.##.#####',
    '#.###.#.#.....#..##.#.##.',
    '#.....#.########.##.#.#..',
    '#######.#..#.....########',
]

const utf8Rows: string[] = [
    '#######.###.####..#######',
    '#.....#.#######.#.#.....#',
    '#.###.#.#..#.#..#.#.###.#',
    '#.###.#.########..#.###.#',
    '#.###.#..#.#.##...#.###.#',
    '#.....#.#####..#..#.....#',
    '#######.#.#.#.#.#.#######',
    '..........##.#.#.........',
    '##..###.....#####..#.####',
    '.####....#.###...#.#..#..',
    '##.#..#..###.##.#..##.###',
    '#..##..###..###.###...#.#',
    '..##..#.#..#..#..####.#.#',
    '####.#.###..######...##.#',
    '...#.######...#.##.####.#',
    '...##..#..#..#######..##.',
    '####.##.#..##...#####.#..',
    '........#..####.#...###..',
    '#######..##..##.#.#.###..',
    '#.....#.#..#.#.##...#.##.',
    '#.###.#.#.#####.#####.#.#',
    '#.###.#...##.....##..##..',
    '#.###.#..#....#.####...#.',
    '#.....#.######.#..#..###.',
    '#######.#####.##..###.###',
]

const mediumUrl = 'https://example.com/some/path?q=hello+world&x=1234567890'
const mediumUrlSize = 33
const mediumUrlDigest = 'bbb977814b6632e33020f3863591f478fbbec10c0ee2f55b0bae176fd6989c4e'

const boundaryCases: [number, number, string][] = [
    [17, 21, 'b124c190a0d442ffd1db95f930306420b6e9c257f30e3b504603beea833d7c76'],
    [18, 25, '11f7e0c73add5972e852337b113a7191cc023465d12be569fbcae2b2222aae70'],
    [32, 25, '0e8fff9b9b316abfde6436aa11bd63e0d8cf95456c85f747576e3dc686c1cb89'],
    [33, 29, 'db85c7c2dab0423d3f3cd095420690a9620cd554130cab30eb0ae376cc74b3d5'],
    [53, 29, '5ceb24063a2c99343588411362d06f36cdab5347e455cea66c3bb34e87fc1475'],
    [54, 33, '3fe505af9c5fc18fa50d14b45433eef652cede67c81fb2779ce1a4683f3e544f'],
    [78, 33, '52974aae933da724d479c5c6daea4e6aa1a200c382f6016154f8ec893ac2f48c'],
    [79, 37, '86cd02f0d4ef84f72e629ca414b0dd80f67da7723dfe2f117282c57a73368bf5'],
    [106, 37, '291e48dc14704ee94b45266c3c4cb2be98ef5c4e391c57baf15f12e6f1ef1667'],
    [107, 41, '1d3ec01e19be22c7327c3179661050dfcb2ecca22d962ec8f97f17ef80000074'],
    [134, 41, '8f1d944e78bd757a85498e5b5e969fab4131dfe33791c0161417d00e5757f3da'],
    [135, 45, '4b51e5bc99a0dc7bcf5d741fd3397335a0fa35e3a6559809db51c90aa5820068'],
    [154, 45, '6d460196127dd18c7b89bc1992e9e80fc086400146d1555c507ed0c1104c9d27'],
    [155, 49, '3e9ef7da152026d82a602a8cd37724706d4fe694266d47a11c8fc9a2cb9c94b7'],
    [192, 49, 'efc8fb93f1d827803855afa726e314b9ce9f6c2927c2e5e4bb9345da458ba00d'],
    [193, 53, 'c133566d2c80cf4236c3f4aa9b7c56df812b910dbc1e12f294e2a5c35bb3e4f8'],
    [230, 53, '969cf0473abc5c893dd36a415e7ba3ad71e6eb1caf4acfc12b05d411c25f60df'],
    [231, 57, '6e515535e8c05903670dc16a48f05609491d8db4881e788d51b5b0b1134442ca'],
    [271, 57, '362db41d3e18bad0b620069327a112cb78aa63eeede59d5508bf4edf66816259'],
]

const utf8BoundarySize = 25
const utf8BoundaryDigest = '8c5f61e456d165ecc8772609470d41f470c15b2c6a04abce289ec27422117161'

function pattern(len: number): string {
    const alphabet = 'abcdefghijklmnopqrstuvwxyzABCDEFGHIJKLMNOPQRSTUVWXYZ0123456789-_.'
    let s = ''
    let x = 0x1234567
    for (let i = 0; i < len; i++) {
        x = (Math.imul(x, 1103515245) + 12345) & 0x7fffffff
        s += alphabet[x % alphabet.length]
    }
    return s
}

function matrixFromRows(rows: string[]): boolean[][] {
    return rows.map(row => Array.from(row, c => c === '#'))
}

function matrixDigest(matrix: boolean[][]): string {
    const text = matrix.map(row => row.map(c => (c ? '1' : '0')).join('')).join('\n')
    return createHash('sha256').update(text).digest('hex')
}

test('empty payload produces the reference version 1 matrix', () => {
    const matrix = encodeQr('')
    expect(matrix.length).toBe(21)
    expect(matrix).toEqual(matrixFromRows(emptyRows))
})

test('short URL matches the reference version 2 matrix', () => {
    const matrix = encodeQr('https://example.com')
    expect(matrix.length).toBe(25)
    expect(matrix).toEqual(matrixFromRows(shortUrlRows))
})

test('medium URL matches the reference matrix', () => {
    const matrix = encodeQr(mediumUrl)
    expect(matrix.length).toBe(mediumUrlSize)
    expect(matrixDigest(matrix)).toBe(mediumUrlDigest)
})

test('UTF-8 multi-byte payload matches the reference matrix', () => {
    const matrix = encodeQr('héllo wörld ✓ 日本語 🎉')
    expect(matrix.length).toBe(25)
    expect(matrix).toEqual(matrixFromRows(utf8Rows))
})

test('UTF-8 byte length, not character count, selects the version', () => {
    const text = 'é'.repeat(9)
    expect(Array.from(new TextEncoder().encode(text)).length).toBe(18)
    const matrix = encodeQr(text)
    expect(matrix.length).toBe(utf8BoundarySize)
    expect(matrixDigest(matrix)).toBe(utf8BoundaryDigest)
})

test('every version boundary picks the smallest fitting version', () => {
    for (const [len, size, hash] of boundaryCases) {
        const text = pattern(len)
        const matrix = encodeQr(text)
        expect(matrix.length).toBe(size)
        expect(matrixDigest(matrix)).toBe(hash)
    }
})

test('271-byte payload is supported in version 10', () => {
    const text = pattern(271)
    const matrix = encodeQr(text)
    expect(matrix.length).toBe(57)
    expect(matrixDigest(matrix)).toBe('362db41d3e18bad0b620069327a112cb78aa63eeede59d5508bf4edf66816259')
})

test('payloads longer than 271 bytes throw an error mentioning too long', () => {
    expect(() => encodeQr(pattern(272))).toThrow(/too long/)
    expect(() => encodeQr('é'.repeat(136))).toThrow(/too long/)
    expect(() => encodeQr(pattern(271))).not.toThrow()
})

test('qrTerminal renders half blocks with a two-module quiet zone', () => {
    const text = 'https://example.com'
    const matrix = encodeQr(text)
    const size = matrix.length
    const quiet = 2
    const total = size + quiet * 2
    const output = qrTerminal(text)
    expect(output.endsWith('\n')).toBe(false)
    const lines = output.split('\n')
    expect(lines.length).toBe(Math.ceil(total / 2))
    for (const line of lines) expect(line.length).toBe(total)

    const isDark = (x: number, y: number): boolean => {
        const mx = x - quiet
        const my = y - quiet
        if (mx < 0 || my < 0 || mx >= size || my >= size) return false
        return matrix[my][mx]
    }
    const allowed = new Set(['█', '▀', '▄', ' '])
    let darkChars = 0
    for (let lineIndex = 0; lineIndex < lines.length; lineIndex++) {
        const line = lines[lineIndex]
        for (let x = 0; x < total; x++) {
            const top = isDark(x, lineIndex * 2)
            const bottom = isDark(x, lineIndex * 2 + 1)
            const expected = top && bottom ? '█' : top ? '▀' : bottom ? '▄' : ' '
            expect(allowed.has(line[x])).toBe(true)
            expect(line[x]).toBe(expected)
            if (line[x] !== ' ') darkChars++
        }
    }
    expect(darkChars).toBeGreaterThan(0)
    expect(lines[0]).toBe(' '.repeat(total))
    expect(lines[lines.length - 1]).toBe(' '.repeat(total))
    for (const line of lines) {
        expect(line.startsWith(' '.repeat(quiet))).toBe(true)
        expect(line.endsWith(' '.repeat(quiet))).toBe(true)
    }
})
