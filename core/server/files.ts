// file writes shared by the chats, the settings and remote access
import { rename, rm } from 'node:fs/promises'

export const atomicWrite = async (path: string, text: string) => {
    const temporary = `${path}.${crypto.randomUUID()}.tmp`
    await Bun.write(temporary, text)
    // windows refuses to replace a file while anything has it open, even for a moment to read it
    for (let tries = 0; ; tries++) {
        try { return await rename(temporary, path) }
        catch (error) {
            if (tries >= 40 || !['EPERM', 'EACCES', 'EBUSY'].includes((error as NodeJS.ErrnoException).code!)) { await rm(temporary, { force: true }); throw error }
            await Bun.sleep(25)
        }
    }
}
