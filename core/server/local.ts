// a file of this pc in a web tab. part of core/server/server.ts
import { load } from '../config'
import { bundle } from '../paths'

// opaque origin: a local page or picture is shown, but can never act as the shell or read its data
const shut = 'sandbox allow-scripts allow-forms allow-popups'
// kinds that must keep their type: a page's parts, and what a browser shows. anything else that is text shows as text
const kept = /\.(html?|css|m?js|json|xml|svg|png|jpe?g|gif|webp|avif|ico|wasm|woff2?|ttf|otf|mp3|mp4|webm|ogg|wav)$/i

let renderer: ReturnType<typeof bundle> | undefined
// the file's text goes in the page itself, as an opaque origin could not fetch it. being at the file's own address,
// its pictures and links to other files just work
async function markdown(file: Bun.BunFile) {
    const { js, css } = await (renderer ??= bundle('core/client/md/client.ts')), { font } = load(), nonce = crypto.randomUUID()
    const json = (value: unknown) => JSON.stringify(value).replaceAll('<', '\\u003c')
    const page = `<!doctype html><meta charset=utf-8><meta name=viewport content="width=device-width, initial-scale=1">
<style>${css}:root{--mono:${JSON.stringify(font.mono).replaceAll('<', '')};--size:${font.sizes.agent ?? font.size}px}</style>
<body><main></main><script type=application/json id=text>${json(await file.text())}</script><script type=module nonce=${nonce}>${js.replaceAll('</script', '<\\/script')}</script>`
    // only our script runs, whatever the file holds. its links out leave the sandbox, or the browser's tab would be shut in too
    return new Response(page, { headers: { 'content-type': 'text/html;charset=utf-8', 'cache-control': 'no-store',
        'content-security-policy': `sandbox allow-scripts allow-popups allow-popups-to-escape-sandbox; script-src 'nonce-${nonce}'` } })
}

export async function local(path: string) {
    const file = Bun.file(path)
    if (!await file.exists()) return new Response('not found', { status: 404 })
    if (/\.md$/i.test(path)) return markdown(file)
    const headers: Record<string, string> = { 'cache-control': 'no-store', 'x-content-type-options': 'nosniff' }
    // a browser will not show a pdf in a sandbox. it runs nothing of ours, as long as it is only ever read as a pdf
    if (/\.pdf$/i.test(path)) return new Response(file, { headers: { ...headers, 'content-type': 'application/pdf' } })
    headers['content-security-policy'] = shut
    const plain = { ...headers, 'content-type': 'text/plain;charset=utf-8' }
    if (kept.test(path)) return new Response(file, { headers })
    // a frame would only try to download it, and be left blank
    return new Response((await file.slice(0, 8192).bytes()).includes(0) ? 'not something a tab can show' : file, { headers: plain })
}
