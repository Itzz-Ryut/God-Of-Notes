import { describe, expect, it } from 'vitest'
import { getSafeRedirectLocation } from './authRedirect.js'
describe('protected login return destinations', () => {
  it('preserves the intended lifecycle route and its filters', () => {
    expect(getSafeRedirectLocation({ from: { pathname: '/trash', search: '?tab=workspaces', hash: '#results' } })).toEqual({ pathname: '/trash', search: '?tab=workspaces', hash: '#results' })
  })
  it.each([undefined, {}, {from:'/trash'}, {from:{pathname:'https://hostile.invalid'}}, {from:{pathname:'//hostile.invalid'}}])('rejects absent or external destinations: %j', value => {
    expect(getSafeRedirectLocation(value)).toBeNull()
  })
})
