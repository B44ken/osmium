import { expect, test } from 'bun:test'
import { ES_CONTINUOUS, ES_DISPLAY_REQUIRED, ES_SYSTEM_REQUIRED, preventSleep, setThreadExecutionState } from './awake'

test('preventSleep keeps the system awake without forcing the screen on, and undo restores it', () => {
    const calls: number[] = []
    const undo = preventSleep({ platform: 'win32', set: flags => { calls.push(flags); return 1 } })
    expect(calls).toEqual([ES_CONTINUOUS | ES_SYSTEM_REQUIRED])
    expect(calls[0]! & ES_DISPLAY_REQUIRED).toBe(0)
    undo()
    expect(calls).toEqual([ES_CONTINUOUS | ES_SYSTEM_REQUIRED, ES_CONTINUOUS])
    undo()
    expect(calls.length).toBe(2)
})

test('preventSleep does nothing on other systems', () => {
    const calls: number[] = []
    const undo = preventSleep({ platform: 'darwin', set: flags => { calls.push(flags); return 1 } })
    undo()
    expect(calls).toEqual([])
})

test('SetThreadExecutionState is reachable through bun:ffi on windows', () => {
    if (process.platform !== 'win32') return
    const previous = setThreadExecutionState(ES_CONTINUOUS | ES_SYSTEM_REQUIRED)
    expect(typeof previous).toBe('number')
    setThreadExecutionState(ES_CONTINUOUS)
})
