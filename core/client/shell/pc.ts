// where the pc is. a page the pc served itself is on it. the hosted page (site/) is elsewhere, and reaches it by address and token
// the homepage's demo (site/demo.ts) has no pc, and answers through fetch and socket itself
export type PC = { name: string; address: string; pages: string; token?: string; ready(): Promise<void>
    fetch?(path: string, init?: RequestInit): Promise<Response>; socket?(path: string, params: Record<string, string>): WebSocket }
export const pc: PC = (window as any).osmPC ?? (window.parent as any).osmPC
    ?? { name: '', address: location.origin, pages: '', ready: async () => {} }

export function ask(path: string, init?: RequestInit) {
    if (pc.fetch) return pc.fetch(path, init)
    if (!pc.token) return fetch(path, init)
    const headers = new Headers(init?.headers)
    headers.set('authorization', `Bearer ${pc.token}`)
    return fetch(pc.address + path, { ...init, headers })
}

// one action on the pc's agents, the same ones they have on each other (core/server/agent/peers.ts)
export const agents = (body: { action: string; name?: string; text?: string }) =>
    ask('/agents', { method: 'POST', headers: { 'content-type': 'application/json' }, body: JSON.stringify(body) })

// a websocket cannot carry headers, so the token rides as a second subprotocol
export function dial(path: string, params: Record<string, string>) {
    if (pc.socket) return pc.socket(path, params)
    const url = new URL(path, pc.address)
    url.protocol = url.protocol === 'https:' ? 'wss:' : 'ws:'
    url.search = String(new URLSearchParams(params))
    return new WebSocket(url, pc.token ? ['osmium', pc.token] : [])
}

// a token cannot ride on an <img> either, so with one the pc's pictures are fetched and shown from memory
export function pictures() {
    if (!pc.token) return
    const kept = new Map<string, Promise<string>>()
    const show = () => {
        for (const img of document.querySelectorAll<HTMLImageElement>('img[src^="/images/"]')) {
            const path = img.getAttribute('src')!
            img.removeAttribute('src')
            if (!kept.has(path)) kept.set(path, ask(path).then(r => r.blob()).then(blob => URL.createObjectURL(blob)))
            void kept.get(path)!.then(url => { img.src = url }, () => kept.delete(path))
        }
    }
    new MutationObserver(show).observe(document.body, { childList: true, subtree: true, attributes: true, attributeFilter: ['src'] })
}
