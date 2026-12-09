import { describe, expect, it, vi, afterEach } from 'vitest'
import type { SupabaseClient } from '@supabase/supabase-js'
import { discoverListingsBySku, skuForProductId } from '@/lib/inventory-sync'

// 本番で確認した不具合(2026-12-09): 古い出品レポートの取り込みで在庫の行が消え、
// 「出品中」のまま管理から外れた商品が754件あった(ItemIDは持っている)。
// 同期がSKUで探し直し、出品中なら管理に戻し、終了していれば商品の状態を終了にする。

const ACTIVE_ID = '11111111-1111-4111-8111-111111111111'
const ENDED_SOLD_ID = '22222222-2222-4222-8222-222222222222'
const ENDED_DELISTED_ID = '33333333-3333-4333-8333-333333333333'

function sellerListXml(items: Array<{ id: string; sku: string; status: string; sold: number }>): string {
  const blocks = items.map(i => `<Item>
  <ItemID>${i.id}</ItemID>
  <Title>Item ${i.id}</Title>
  <SKU>${i.sku}</SKU>
  <Quantity>1</Quantity>
  <SellingStatus><CurrentPrice currencyID="USD">100.0</CurrentPrice><QuantitySold>${i.sold}</QuantitySold><ListingStatus>${i.status}</ListingStatus></SellingStatus>
  <ListingDetails><StartTime>2026-11-10T10:00:00.000Z</StartTime></ListingDetails>
</Item>`).join('')
  return `<?xml version="1.0" encoding="utf-8"?>
<GetSellerListResponse xmlns="urn:ebay:apis:eBLBaseComponents">
  <Ack>Success</Ack>
  <PaginationResult><TotalNumberOfPages>1</TotalNumberOfPages><TotalNumberOfEntries>${items.length}</TotalNumberOfEntries></PaginationResult>
  <PageNumber>1</PageNumber>
  <ItemArray>${blocks}</ItemArray>
</GetSellerListResponse>`
}

function makeDb(untracked: Array<{ id: string; listed_at: string }>) {
  const productUpdates: Array<{ patch: Record<string, unknown>; ids: string[] }> = []
  const emptyQuery = () => {
    const chain: Record<string, unknown> = {}
    const self = () => chain
    chain.select = self
    chain.eq = self
    chain.not = self
    chain.is = self
    chain.order = self
    chain.limit = async () => ({ data: [], error: null })
    return chain
  }
  const db = {
    rpc: vi.fn(async () => ({ data: untracked, error: null })),
    from: vi.fn((table: string) => {
      if (table !== 'products') throw new Error(`unexpected table: ${table}`)
      const state: { patch: Record<string, unknown> | null } = { patch: null }
      const chain: Record<string, unknown> = {}
      chain.update = (patch: Record<string, unknown>) => { state.patch = patch; return chain }
      chain.eq = () => chain
      chain.in = async (_column: string, ids: string[]) => {
        productUpdates.push({ patch: state.patch ?? {}, ids })
        return { error: null }
      }
      // 照会(select)側は空を返す
      const query = emptyQuery()
      return new Proxy(chain, {
        get: (target, prop) => (prop in target ? target[prop as string] : (query as Record<string, unknown>)[prop as string]),
      })
    }),
  } as unknown as SupabaseClient
  return { db, productUpdates }
}

describe('管理から外れた「出品中」の商品を探し直す', () => {
  const originalFetch = globalThis.fetch
  afterEach(() => { globalThis.fetch = originalFetch })

  it('ItemIDを持つのに行が無い商品のSKUをeBayに照会する', async () => {
    const listedAt = new Date(Date.now() - 20 * 24 * 60 * 60 * 1000).toISOString()
    const { db } = makeDb([{ id: ACTIVE_ID, listed_at: listedAt }])
    const bodies: string[] = []
    globalThis.fetch = vi.fn(async (_url: string, init?: RequestInit) => {
      bodies.push(String(init?.body ?? ''))
      return new Response(sellerListXml([]), { status: 200 })
    }) as unknown as typeof fetch

    const result = await discoverListingsBySku(db, 'user-1', 'token', { sellerAccountId: 'seller-1', sellerSiteIds: ['US'] })

    expect(bodies[0]).toContain(`<SKU>${skuForProductId(ACTIVE_ID)}</SKU>`)
    expect(result.skusPending).toBe(1)
  })

  it('eBayで終了していた商品は、売れていれば sold、そうでなければ delisted にする', async () => {
    const listedAt = new Date(Date.now() - 20 * 24 * 60 * 60 * 1000).toISOString()
    const { db, productUpdates } = makeDb([
      { id: ENDED_SOLD_ID, listed_at: listedAt },
      { id: ENDED_DELISTED_ID, listed_at: listedAt },
    ])
    globalThis.fetch = vi.fn(async () => new Response(sellerListXml([
      { id: '900', sku: skuForProductId(ENDED_SOLD_ID), status: 'Completed', sold: 1 },
      { id: '901', sku: skuForProductId(ENDED_DELISTED_ID), status: 'Completed', sold: 0 },
    ]), { status: 200 })) as unknown as typeof fetch

    const result = await discoverListingsBySku(db, 'user-1', 'token', { sellerAccountId: 'seller-1', sellerSiteIds: ['US'] })

    expect(result.error).toBeUndefined()
    const sold = productUpdates.find(u => u.patch.listing_status === 'sold')
    const delisted = productUpdates.find(u => u.patch.listing_status === 'delisted')
    expect(sold?.ids).toEqual([ENDED_SOLD_ID])
    expect(delisted?.ids).toEqual([ENDED_DELISTED_ID])
  })
})
