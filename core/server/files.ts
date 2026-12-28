// file writes shared by the chats, the settings and remote access
import { rename, rm, writeFile } from 'node:fs/promises'

export const atomicWrite = async (path: string, text: string, mode = 0o666) => {
    const temporary = `${path}.${crypto.randomUUID()}.tmp`
    await writeFile(temporary, text, { mode })
    // windows refuses to replace a file while anything has it open, even for a moment to read it
    for (let tries = 0; ; tries++) {
        try { return await rename(temporary, path) }
        catch (error) {
            if (tries >= 40 || !['EPERM', 'EACCES', 'EBUSY'].includes((error as NodeJS.ErrnoException).code!)) { await rm(temporary, { force: true }); throw error }
            await Bun.sleep(25)
        }
    }
}
