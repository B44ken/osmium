// whether an address on the internet leads back to the door
// asked over https, past whatever the local resolver has cached. null when there is no such name, undefined when nobody could be asked
export async function dohAddress(host: string) {
    let asked = false
    for (const url of [
        `https://cloudflare-dns.com/dns-query?name=${encodeURIComponent(host)}&type=A`,
        `https://dns.google/resolve?name=${encodeURIComponent(host)}&type=A`,
    ]) {
        try {
            const response = await fetch(url, { headers: { accept: 'application/dns-json' }, signal: AbortSignal.timeout(4000) })
            if (!response.ok) continue
            const data = await response.json() as any
            asked = true
            const answer = (data?.Answer ?? []).find((row: any) => row?.type === 1 && /^\d{1,3}(\.\d{1,3}){3}$/.test(String(row.data)))
            if (answer) return String(answer.data)
        } catch {}
    }
    return asked ? null : undefined
}

export async function httpsViaIp(address: string, ip: string, timeout: number): Promise<number | null> {
    const url = new URL(address)
    const { request } = await import('node:https')
    return new Promise(resolve => {
        let done = false
        const finish = (value: number | null) => { if (done) return; done = true; resolve(value) }
        const req = request({
            host: url.hostname, port: url.port ? Number(url.port) : 443, path: `${url.pathname}${url.search}` || '/', method: 'GET',
            servername: url.hostname, headers: { host: url.host, accept: '*/*' }, timeout,
            lookup: ((_host: string, options: any, callback: any) => {
                if (typeof options === 'function') return options(null, ip, 4)
                if (options?.all) return callback(null, [{ address: ip, family: 4 }])
                return callback(null, ip, 4)
            }) as any,
        } as any, response => {
            const status = response.statusCode ?? 0
            response.resume()
            response.on('end', () => finish(status))
            response.on('error', () => finish(null))
        })
        req.on('timeout', () => { req.destroy(); finish(null) })
        req.on('error', () => finish(null))
        req.end()
    })
}

// undefined when this computer itself is offline, which says nothing about the address
export async function reachable(address: string) {
    const ip = await dohAddress(new URL(address).hostname)
    if (ip === undefined) return undefined
    const status = ip && await httpsViaIp(address, ip, 8000)
    return status === 200 || status === 401
}
