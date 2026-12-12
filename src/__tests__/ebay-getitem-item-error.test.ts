import { describe, it, expect, vi, afterEach } from 'vitest'
import { fetchListingsByItemIds } from '@/lib/ebay-inventory'

const failure = '<GetItemResponse><Ack>Failure</Ack><Errors><ErrorCode>21916</ErrorCode><LongMessage>This listing violates our Item Description policy.</LongMessage></Errors></GetItemResponse>'
const ok = '<GetItemResponse><Ack>Success</Ack><Item><ItemID>2</ItemID><Title>t</Title><Quantity>1</Quantity><SellingStatus><ListingStatus>Active</ListingStatus></SellingStatus></Item></GetItemResponse>'

function stub(fn: (body: string) => string) {
  vi.stubGlobal('fetch', vi.fn(async (_u: string, init: { body: string }) => new Response(fn(init.body))))
  vi.spyOn(console, 'warn').mockImplementation(() => {})
}

afterEach(() => vi.unstubAllGlobals())

describe('出品単位のGetItemエラー', () => {
  it('その1件だけ飛ばし、終了扱いにしない', async () => {
    stub(body => body.includes('<ItemID>1</ItemID>') ? failure : ok)
    const result = await fetchListingsByItemIds({ accessToken: 'x' }, ['1', '2'])
    expect(result.items.map(i => i.ebayItemId)).toEqual(['2'])
    expect(result.endedItemIds).toEqual([])
    expect(result.failedItemIds).toEqual(['1'])
  })

  it('照会がその1件だけでも失敗にしない', async () => {
    stub(() => failure)
    await expect(fetchListingsByItemIds({ accessToken: 'x' }, ['1'])).resolves.toMatchObject({ failedItemIds: ['1'] })
  })

  it('何件も全滅するときはアカウント側の問題として失敗にする', async () => {
    stub(() => failure)
    await expect(fetchListingsByItemIds({ accessToken: 'x' }, ['1', '2', '3', '4', '5'])).rejects.toThrow('eBay GetItem error')
  })
})
