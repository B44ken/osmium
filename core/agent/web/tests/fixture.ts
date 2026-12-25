// runs bridge.ts in place of a real agent
import type { msgOut } from '../../proto'
import type { Launch } from '../../launch'

export const fixture: Launch = ({ cwd, resume = '', spec = '' }, emit) => {
    const proc = Bun.spawn([process.execPath, `${import.meta.dir}/bridge.ts`, cwd, resume, spec], {
        cwd, windowsHide: true, stdin: 'ignore', stdout: 'ignore', stderr: 'pipe', ipc: (event: msgOut) => emit(event),
    })
    // drain stderr before reporting exit so the final error and stack aren't lost.
    const exited = Promise.all([proc.exited, new Response(proc.stderr).text()])
        .then(([code, details]) => [`agent exited (code ${code})`, details.trim()].filter(Boolean).join('\n\n'))
    return {
        get alive() { return proc.exitCode === null },
        exited,
        send: message => proc.send(message),
        close: async () => { proc.kill(); await proc.exited },
    }
}
