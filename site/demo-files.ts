// the small project in the demo's terminal and editor
export const files: Record<string, string> = {
    'feeds.test.ts': `import { expect, test } from 'bun:test'
import { newest } from './feeds'
import { parse } from './parse'

const post = (title: string, date?: string) => ({ title, link: '', date })
const titles = (...posts: ReturnType<typeof post>[]) => newest(posts).map(post => post.title)

test('newest post comes first', () => {
    expect(titles(post('old', '2025-01-02'), post('new', '2026-03-04'))).toEqual(['new', 'old'])
})

test('undated posts come last', () => {
    expect(titles(post('undated'), post('dated', '2025-01-02'))).toEqual(['dated', 'undated'])
})

test('undated posts keep their order', () => {
    expect(titles(post('a'), post('b'))).toEqual(['a', 'b'])
})

test('reads rss and atom', () => {
    expect(parse('<item><title>a</title></item>')[0]!.title).toBe('a')
    expect(parse('<entry><title>b</title><link href="/b"/></entry>')[0]!.link).toBe('/b')
})
`,
    'feeds.ts': `// reads every feed in feeds.txt and writes one page, newest first
import { parse, type Post } from './parse'
import { page } from './page'

// a post without a date counts as the oldest
const time = ({ date }: Post) => date ? +new Date(date) : 0
export const newest = (posts: Post[]) => posts.sort((a, b) => time(b) - time(a))

if (import.meta.main) {
    const urls = (await Bun.file('feeds.txt').text()).split('\\n').filter(Boolean)
    const feeds = await Promise.all(urls.map(url => fetch(url).then(r => r.text()).then(parse)))
    await Bun.write('index.html', page(newest(feeds.flat()).slice(0, 50)))
}
`,
    'page.ts': `import type { Post } from './parse'

export const page = (posts: Post[]) => \`<!doctype html>
<meta charset=utf-8>
<title>feeds</title>
<ul>\${posts.map(post => \`<li><a href="\${post.link}">\${post.title}</a>\`).join('\\n')}</ul>\`
`,
    'parse.ts': `export type Post = { title: string; link: string; date?: string }

const tag = (xml: string, name: string) =>
    new RegExp(\`<\${name}[^>]*>(?:<!\\\\[CDATA\\\\[)?([^<\\\\]]*)\`).exec(xml)?.[1]?.trim()

// rss calls a post an item, atom calls it an entry
export const parse = (xml: string): Post[] =>
    [...xml.matchAll(/<(item|entry)[\\s>].*?<\\/\\1>/gs)].map(([post]) => ({
        title: tag(post, 'title') ?? 'untitled',
        link: tag(post, 'link') || /<link[^>]*href="([^"]*)/.exec(post)?.[1] || '',
        date: tag(post, 'pubDate') ?? tag(post, 'updated'),
    }))
`,
    'readme.md': `# feeds

reads a few feeds and writes one plain page.

    bun feeds.ts
`,
}
