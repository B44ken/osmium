// keeps nothing of the app's. it only answers for the pc when the pc does not
const RETRY = 3000 // ms between tries

const away = `<!doctype html><html lang=en><meta charset=utf-8><title>osmium</title>
<meta name=viewport content="width=device-width, initial-scale=1, viewport-fit=cover"><meta name=theme-color content="#303133">
<style>:root { color-scheme: dark; font: 15px system-ui, sans-serif; color: #ffffff99; background: #303133 }
body { display: flex; flex-direction: column; justify-content: center; align-items: center; gap: 12px; height: 100dvh; margin: 0; padding: 0 24px; box-sizing: border-box; text-align: center }
h1 { margin: 0; font-size: 18px; font-weight: 600; color: white } p { margin: 0 }
button { min-height: 44px; margin-top: 12px; padding: 0 20px; font: inherit; color: white; border: 0; border-radius: 6px; background: #ffffff1a }</style>
<h1>can't reach your pc</h1><p>it may be off, asleep or offline. this page keeps trying.</p><button>try now</button>
<script>
let trying
const attempt = async () => {
    clearTimeout(trying)
    // any answer of its own will do, even one that asks for the password. a tunnel with no pc behind it answers 5xx
    if (!document.hidden && await fetch('/health', { cache: 'no-store' }).then(r => r.status < 500, () => false)) return location.reload()
    trying = setTimeout(attempt, ${RETRY})
}
document.querySelector('button').onclick = attempt
addEventListener('online', attempt); document.addEventListener('visibilitychange', attempt)
trying = setTimeout(attempt, ${RETRY})
</script></html>`

addEventListener('install', () => skipWaiting())
addEventListener('activate', event => event.waitUntil(clients.claim()))
addEventListener('fetch', event => {
    if (event.request.mode !== 'navigate' || event.request.destination !== 'document' || event.request.method !== 'GET') return // signing in is a post
    const page = () => new Response(away, { status: 503, headers: { 'content-type': 'text/html', 'cache-control': 'no-store' } })
    event.respondWith(fetch(event.request).then(response => response.status < 500 ? response : page(), page))
})
