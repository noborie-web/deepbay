import { describe, it, expect, vi, afterEach } from 'vitest'
import { isCallLimitError, isEndedItemError, reviseInventoryStatusBatch } from '../lib/ebay-actions'

const limitXml = '<ReviseInventoryStatusResponse><Ack>Failure</Ack><Errors><ErrorCode>218050</ErrorCode><SeverityCode>Error</SeverityCode><LongMessage>Your application has exceeded usage limit on this call, please make call to GetAPIAccessRules to check your call usage.</LongMessage></Errors></ReviseInventoryStatusResponse>'

afterEach(() => vi.unstubAllGlobals())

describe('ReviseInventoryStatusの上限対策', () => {
  it('エラー文の判定', () => {
    expect(isCallLimitError('Your application has exceeded usage limit on this call')).toBe(true)
    expect(isCallLimitError('other')).toBe(false)
    expect(isEndedItemError('You are not allowed to revise an ended item &quot;1&quot;.')).toBe(true)
  })

  it('上限エラーが返ったら、残りは送らず次回に回す', async () => {
    const fetchMock = vi.fn(async () => new Response(limitXml))
    vi.stubGlobal('fetch', fetchMock)
    const entries = Array.from({ length: 200 }, (_, i) => ({ itemId: String(i), quantity: 0, siteId: 'US' }))
    const { results, deferred } = await reviseInventoryStatusBatch('t', entries, { concurrency: 1 })
    expect(fetchMock.mock.calls.length).toBeLessThan(20)
    expect(results.length + deferred).toBe(200)
    expect(deferred).toBeGreaterThan(100)
  })
})
