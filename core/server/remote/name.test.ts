import { expect, test } from 'bun:test'
import { sitePassword } from './name'

// a change here locks everyone out of moving the name they have
test('what the site gets for a password', () => {
    expect(sitePassword('mypc', 'correct horse')).toBe('rpaZzHFmNEL0KaS6DnBDIXDZlLYs3_rrlFeclB6PMHU')
    expect(sitePassword('other', 'correct horse')).not.toBe(sitePassword('mypc', 'correct horse'))
})
