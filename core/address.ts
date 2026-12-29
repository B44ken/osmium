// what is typed for a web tab is a file on this pc, or an address for the browser. the cli and the new tab's box both ask
const files = /\.(html?|md|png|jpe?g|gif|webp|svg|avif|pdf|txt|step|stp|stl|glb)$/i
const host = /^(localhost|127(\.\d+){3}|\[::1\]|([a-z0-9-]+\.)+[a-z]{2,})(:\d+)?([/?#]|$)/i

// the address the browser is to open, else nothing: it is a path. one with no scheme counts only when no such file exists
export function address(typed: string) {
    if (/^https?:\/\//i.test(typed)) return typed
    // missing.md is a mistyped file, not a site in moldova
    if (/\s/.test(typed) || !host.test(typed) || !typed.includes('/') && files.test(typed)) return
    return `${/^(localhost|127\.|\[::1\])/i.test(typed) ? 'http' : 'https'}://${typed}`
}
