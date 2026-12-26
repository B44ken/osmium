import { fileURLToPath } from 'node:url'

export function modelURL(source: string, origin = 'http://127.0.0.1:7223') {
    const url = new URL(source)
    if (!/\.(step|stp|glb)$/i.test(url.pathname)) return null
    const viewer = new URL('/model', origin)
    if (url.protocol === 'file:') viewer.searchParams.set('path', fileURLToPath(url))
    else viewer.searchParams.set('url', url.href)
    return viewer.href
}
