// stand-in for `ssh -N -L LOCAL:127.0.0.1:PORT HOST`: forwards local connections to the port, nothing more
import { writeFileSync } from 'node:fs'
import { connect } from 'node:net'

const args = process.argv.slice(2)
const at = args.indexOf('-L')
if (at < 0 || !args[at + 1]) { console.error('fake ssh: need -L LOCAL:127.0.0.1:PORT'); process.exit(2) }
const [local, host, remote] = args[at + 1]!.split(':')
const target = args.find(arg => !arg.startsWith('--exit-after=') && arg !== '-N' && arg !== '-L' && arg !== '-o' && arg !== 'ExitOnForwardFailure=yes' && arg !== args[at + 1])
if (target === 'fail') { console.error('fake ssh: could not resolve hostname fail'); process.exit(255) }
if (process.env.FAKE_SSH_PID) writeFileSync(process.env.FAKE_SSH_PID, String(process.pid))
const exitAfter = Number(args.find(arg => arg.startsWith('--exit-after='))?.slice('--exit-after='.length))
if (exitAfter > 0) setTimeout(() => process.exit(1), exitAfter)

Bun.listen({
    hostname: '127.0.0.1', port: Number(local),
    socket: {
        open(socket: any) {
            const tcp = connect({ host, port: Number(remote) })
            socket.tcp = tcp
            tcp.on('data', chunk => { try { socket.write(chunk) } catch {} })
            tcp.on('close', () => { try { socket.close() } catch {} })
            tcp.on('error', () => { try { socket.close() } catch {} })
        },
        data(socket: any, data: Uint8Array) { socket.tcp?.write(data) },
        close(socket: any) { socket.tcp?.destroy() },
    },
})
