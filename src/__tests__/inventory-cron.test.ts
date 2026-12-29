import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest'
import { NextRequest } from 'next/server'
import { readFileSync } from 'node:fs'
import { resolve } from 'node:path'

const mockResolveAccessToken = vi.fn()
const mockResolveSellerAccountToken = vi.fn()
const mockSyncInventoryListings = vi.fn()
const mockCheckSupplierListings = vi.fn()
const mockRemainingEbayCalls = vi.fn(async (..._args: unknown[]) => 4_000)
const mockRunInsert = vi.fn()
const mockRunUpdate = vi.fn()
const mockListingQueryCalls: Array<[string, ...unknown[]]> = []
let mockSettings: Array<Record<string, unknown>> = []
// 在庫管理の対象セラー(出品アカウント)。既定は「出品アカウント経由の接続なし」
// = 従来どおり単一トークンで動かすケース。
let mockSellerAccounts: Array<Record<string, unknown>> = []
const mockSellerAccountUpdates: Array<Record<string, unknown>> = []
// セラーごとの出品件数(同期の予算配分に使われる)
let mockSellerListingCounts: number[] = []
// 二重起動の判定に使ったフィルタ(手動同期を含めていないかの検証用)
const mockRecentRunFilters: Array<[string, string, string]> = []

// inventory_active_listings への問い合わせチェーンを記録するモック。
// 自動取り下げが「Kakehashi商品に紐付く出品だけ」を対象にしているか検証する。
function listingQueryMock() {
  const chain: Record<string, unknown> = {}
  // 件数照会(select(_, {count:'exact', head:true}))のときは、セラーごとの
  // 出品件数を順に返す(同期の予算配分の検証用)。
  let counting = false
  // 価格改定は1000行の上限を避けるため order+range でページ送りする(#db-chunk)
  for (const method of ['select', 'eq', 'not', 'lte', 'is', 'or', 'order']) {
    chain[method] = vi.fn((...args: unknown[]) => {
      mockListingQueryCalls.push([method, ...args])
      if (method === 'select' && (args[1] as { head?: boolean } | undefined)?.head) counting = true
      return chain
    })
  }
  chain.range = vi.fn((...args: unknown[]) => {
    mockListingQueryCalls.push(['range', ...args])
    return Promise.resolve({ data: [], error: null })
  })
  chain.then = (resolve: (v: unknown) => void) => resolve(
    counting
      ? { data: null, error: null, count: mockSellerListingCounts.shift() ?? 0 }
      : { data: [], error: null },
  )
  return chain
}

vi.mock('@supabase/supabase-js', () => ({
  createClient: vi.fn(() => ({
    from: vi.fn((table: string) => {
      if (table === 'inventory_settings') {
        // .select().eq(...) と .update(...).eq(...) の両方に対応
        const chain: Record<string, unknown> = {}
        chain.select = vi.fn(() => chain)
        chain.update = vi.fn(() => chain)
        chain.eq = vi.fn(() => chain)
        chain.then = (resolve: (v: unknown) => void) => resolve({ data: mockSettings, error: null })
        return chain
      }
      if (table === 'inventory_runs') {
        // 二重起動防止の「直近の同期があるか」の照会は、無し(null)を返す
        // 二重起動の判定は「同じ日の同じ時間帯の自動実行」を探す(filterを使う)
        const recent: Record<string, unknown> = {
          select: vi.fn(() => recent), eq: vi.fn(() => recent), gte: vi.fn(() => recent),
          filter: vi.fn((...args: unknown[]) => { mockRecentRunFilters.push(args as [string, string, string]); return recent }),
          limit: vi.fn(() => recent),
          maybeSingle: vi.fn(async () => ({ data: null, error: null })),
        }
        // 実行記録は「開始時にinsertしてidを受け取り、終了時にupdateで仕上げる」
        // 形になったので、insert(...).select('id').maybeSingle() と update(...).eq()
        // の両方に応えられるようにする
        let runSeq = 0
        const inserted: Record<string, unknown> = {
          select: vi.fn(() => inserted),
          maybeSingle: vi.fn(async () => ({ data: { id: `run-${++runSeq}` }, error: null })),
        }
        inserted.then = (resolve: (v: unknown) => void) => resolve({ data: null, error: null })
        // 「実行中」のまま残った記録の後片付けは update(...).eq('status','running').lt('started_at', ...)
        const updated: Record<string, unknown> = { eq: vi.fn(() => updated), not: vi.fn(() => updated), lt: vi.fn(() => updated) }
        updated.then = (resolve: (v: unknown) => void) => resolve({ error: null })
        return {
          ...recent,
          insert: mockRunInsert.mockImplementation(() => inserted),
          update: mockRunUpdate.mockImplementation(() => updated),
        }
      }
      if (table === 'seller_accounts') {
        const chain: Record<string, unknown> = {}
        chain.select = vi.fn(() => chain)
        chain.update = vi.fn((values: Record<string, unknown>) => { mockSellerAccountUpdates.push(values); return chain })
        chain.eq = vi.fn(() => chain)
        chain.not = vi.fn(() => chain)
        chain.order = vi.fn(() => chain)
        chain.then = (resolve: (v: unknown) => void) => resolve({ data: mockSellerAccounts, error: null })
        return chain
      }
      if (table === 'inventory_active_listings') return listingQueryMock()
      throw new Error(`Unexpected table: ${table}`)
    }),
  })),
}))

// eBayの1日の残り回数。ここでは十分に残っている前提にして、
// 件数の配分そのものを確かめる(残量で絞る挙動は別のテストで確認する)。
vi.mock('@/lib/ebay-call-counter', async (importOriginal) => ({
  ...(await importOriginal<typeof import('@/lib/ebay-call-counter')>()),
  flushEbayCallCounts: vi.fn(async () => {}),
  remainingEbayCalls: mockRemainingEbayCalls,
}))
vi.mock('@/lib/inventory-sync', () => ({
  syncKnownInventoryListings: mockSyncInventoryListings,
  markListingsDelisted: vi.fn(async () => {}),
  applyRevisedPrices: vi.fn(async () => {}),
}))

vi.mock('@/lib/inventory-supplier-check', async (importOriginal) => ({
  ...(await importOriginal<typeof import('@/lib/inventory-supplier-check')>()),
  checkSupplierListings: mockCheckSupplierListings,
}))

vi.mock('@/lib/ebay-actions', () => ({
  endItem: vi.fn(),
  reviseInventoryStatusBatch: vi.fn(async () => ({ results: [], deferred: 0 })),
  addFixedPriceItem: vi.fn(),
}))

vi.mock('@/lib/inventory-auth', () => ({
  resolveInventoryAccessToken: mockResolveAccessToken,
  resolveSellerAccountAccessToken: mockResolveSellerAccountToken,
}))

describe('GET /api/cron/inventory-auto', () => {
  const originalSecret = process.env.CRON_SECRET

  beforeEach(() => {
    process.env.CRON_SECRET = 'cron-secret'
    mockSettings = [{
      user_id: 'user-1',
      ebay_token: 'token',
      ebay_refresh_token: null,
      ebay_token_expires_at: null,
      ebay_auto_sync: true,
      auto_delist: false,
      auto_revise_price: false,
      auto_stack: false,
      days_until_delist: 29,
      payment_profile_name: null,
      return_profile_name: null,
      shipping_profile_name: null,
    }]
    mockResolveAccessToken.mockReset().mockResolvedValue('access-token')
    mockResolveSellerAccountToken.mockReset().mockImplementation(async (_db: unknown, _userId: string, id: string) => `token-${id}`)
    mockSellerAccounts = []
    mockSellerAccountUpdates.length = 0
    mockSellerListingCounts = []
    mockRecentRunFilters.length = 0
    mockSyncInventoryListings.mockReset().mockResolvedValue({ total: 12, matched: 8, ended: 0, discovered: 0, processed: 12, nextCursorItemId: null })
    mockCheckSupplierListings.mockReset().mockResolvedValue({
      total: 2,
      available: 1,
      unavailable: 1,
      skipped: 0,
      failed: 0,
    })
    mockRunInsert.mockClear()
    mockRunUpdate.mockClear()
    mockListingQueryCalls.length = 0
  })

  afterEach(() => {
    process.env.CRON_SECRET = originalSecret
  })

  it('processes enabled users whenever the daily Vercel cron invokes the route', async () => {
    const { GET } = await import('@/app/api/cron/inventory-auto/route')
    const req = new NextRequest('http://localhost/api/cron/inventory-auto?slot=9', {
      headers: { authorization: 'Bearer cron-secret' },
    })
    const res = await GET(req)
    const json = await res.json()

    expect(res.status).toBe(200)
    expect(json).toMatchObject({ ok: true, processed: 1 })
    expect(mockResolveAccessToken).toHaveBeenCalledOnce()
    // active出品が数十ページあるため、cronでは取得タイムアウトを引き上げて渡す。
    // eBayの1日の上限(5,000回)を超えた事故(2026-10-24)を受けて、直近5時間に
    // 取得済みの出品は再照会しない・個別確認は60件までに抑える。
    expect(mockSyncInventoryListings).toHaveBeenCalledWith(expect.anything(), 'user-1', 'access-token', { fetchTotalTimeoutMs: 300_000, discoveryTimeBudgetMs: 150_000, getItemConcurrency: 8, maxItemsPerRun: 800, maxItemLookupsPerRun: 500, maxEbayCallsThisRun: 4_000, cursorItemId: null, sellerAccountId: null, sellerSiteIds: null, bulkRefresh: true, ownsUnassignedProducts: true, skipFetchedWithinMs: 5 * 60 * 60 * 1000, maxMissingChecksPerRun: 60, siteStartIndex: expect.any(Number) })
    // eBayの1日の枠は呼び出し全部で共有される(2026-12-28〜29)。同期が使い切ると
    // 売り切れ品の取り下げが枠切れで失敗するので、取り下げ用に1,000回を残して数える。
    expect(mockRemainingEbayCalls).toHaveBeenCalledWith(expect.anything(), 'user-1', { callName: 'GetItem', reserved: 1000 })
    expect(mockCheckSupplierListings).toHaveBeenCalledWith(expect.anything(), 'user-1', 500, { timeBudgetMs: 150_000, priceChangeFilter: { direction: 'any', thresholdRate: 1 }, delistOnTitleChange: true, delistOnUnverified: true, unverifiedDelistHours: 24 })
    expect(mockSyncInventoryListings.mock.invocationCallOrder[0]).toBeLessThan(
      mockCheckSupplierListings.mock.invocationCallOrder[0],
    )
    expect(json.results[0].supplier_check).toMatchObject({ total: 2, unavailable: 1 })
    // 本番で確認した不具合(2026-10-25): 実行記録を同期の「あと」に作っていたため、
    // 実行時間の上限で関数が落とされると記録が1行も残らず、同期されていないこと
    // に誰も気づけなかった。開始時に running を残し、終了時に仕上げる。
    expect(mockRunInsert).toHaveBeenCalledWith(expect.objectContaining({
      run_type: 'sync',
      status: 'running',
    }))
    expect(mockRunUpdate).toHaveBeenCalledWith(expect.objectContaining({
      status: 'completed',
      items_total: 12,
      items_matched: 8,
    }))
    // 本番で確認した不具合(2026-10-31): その running の行を誰も片付けないので、
    // 実行時間の上限で関数が落とされた回は「実行中」のまま永久に残り、3日で
    // 8件たまっていた。実行のはじめに古い running を失敗として閉じる。
    expect(mockRunUpdate).toHaveBeenCalledWith(expect.objectContaining({
      status: 'failed',
      error_message: expect.stringContaining('実行時間の上限に達して途中で終了した'),
    }))
  })

  it('stops later inventory actions when automatic sync fails', async () => {
    mockSyncInventoryListings.mockRejectedValue(new Error('sync failed'))
    const { GET } = await import('@/app/api/cron/inventory-auto/route')
    const req = new NextRequest('http://localhost/api/cron/inventory-auto?slot=9', {
      headers: { authorization: 'Bearer cron-secret' },
    })
    const res = await GET(req)
    const json = await res.json()

    expect(res.status).toBe(200)
    expect(json.results[0].sync).toEqual({ error: 'sync failed' })
    expect(mockCheckSupplierListings).toHaveBeenCalledWith(expect.anything(), 'user-1', 500, { timeBudgetMs: 150_000, priceChangeFilter: { direction: 'any', thresholdRate: 1 }, delistOnTitleChange: true, delistOnUnverified: true, unverifiedDelistHours: 24 })
    expect(mockRunInsert).toHaveBeenCalledWith(expect.objectContaining({
      run_type: 'sync',
      status: 'failed',
      error_message: 'sync failed',
    }))
  })

  it('continues with the next user when token resolution fails', async () => {
    mockSettings = [
      { ...mockSettings[0], user_id: 'user-1' },
      { ...mockSettings[0], user_id: 'user-2', ebay_token: 'token-2' },
    ]
    mockResolveAccessToken
      .mockRejectedValueOnce(new Error('refresh failed'))
      .mockResolvedValueOnce('access-token-2')

    const { GET } = await import('@/app/api/cron/inventory-auto/route')
    const req = new NextRequest('http://localhost/api/cron/inventory-auto?slot=9', {
      headers: { authorization: 'Bearer cron-secret' },
    })
    const res = await GET(req)
    const json = await res.json()

    expect(res.status).toBe(200)
    expect(json).toMatchObject({ ok: true, processed: 2 })
    expect(json.results[0].auth).toEqual({ error: 'refresh failed' })
    expect(mockSyncInventoryListings).toHaveBeenCalledTimes(1)
    expect(mockSyncInventoryListings).toHaveBeenCalledWith(expect.anything(), 'user-2', 'access-token-2', { fetchTotalTimeoutMs: 300_000, discoveryTimeBudgetMs: 150_000, getItemConcurrency: 8, maxItemsPerRun: 800, maxItemLookupsPerRun: 500, maxEbayCallsThisRun: 4_000, cursorItemId: null, sellerAccountId: null, sellerSiteIds: null, bulkRefresh: true, ownsUnassignedProducts: true, skipFetchedWithinMs: 5 * 60 * 60 * 1000, maxMissingChecksPerRun: 60, siteStartIndex: expect.any(Number) })
    expect(mockRunInsert).toHaveBeenCalledWith(expect.objectContaining({
      user_id: 'user-1',
      status: 'failed',
      error_message: 'トークン取得失敗: refresh failed',
    }))
    expect(mockCheckSupplierListings).toHaveBeenCalledTimes(2)
  })

  it('checks suppliers without resolving an eBay token when all automatic actions are disabled', async () => {
    mockSettings = [{
      ...mockSettings[0],
      ebay_auto_sync: false,
      auto_delist: false,
      auto_revise_price: false,
      auto_stack: false,
    }]

    const { GET } = await import('@/app/api/cron/inventory-auto/route')
    const req = new NextRequest('http://localhost/api/cron/inventory-auto?slot=9', {
      headers: { authorization: 'Bearer cron-secret' },
    })
    const res = await GET(req)
    const json = await res.json()

    expect(json).toMatchObject({ ok: true, processed: 1 })
    expect(mockResolveAccessToken).not.toHaveBeenCalled()
    expect(mockCheckSupplierListings).toHaveBeenCalledWith(expect.anything(), 'user-1', 500, { timeBudgetMs: 150_000, priceChangeFilter: { direction: 'any', thresholdRate: 1 }, delistOnTitleChange: true, delistOnUnverified: true, unverifiedDelistHours: 24 })
  })

  it('自動取り下げはKakehashi商品に紐付く出品だけを対象にする(他ツールの出品を取り下げない)', async () => {
    // ユーザー要望: eBayアカウント上には他ツールで在庫管理中の出品が
    // 約5,000件あり、Kakehashiの自動取り下げがそれらをEndしてはならない。
    mockSettings[0].auto_delist = true
    const { GET } = await import('@/app/api/cron/inventory-auto/route')
    const req = new NextRequest('http://localhost/api/cron/inventory-auto?slot=9', {
      headers: { authorization: 'Bearer cron-secret' },
    })
    const res = await GET(req)

    expect(res.status).toBe(200)
    expect(mockListingQueryCalls).toContainEqual(['not', 'product_id', 'is', null])
    expect(mockListingQueryCalls).toContainEqual(['eq', 'quantity', 0])
  })

  it('N日経過取り下げがOFFなら自動取り下げを実行しない', async () => {
    // ユーザー要望: OFFの間は経過日数による取り下げを中止する
    // (自動取り下げトグルがONでも取り下げ対象を問い合わせない)。
    mockSettings[0].auto_delist = true
    mockSettings[0].delist_by_age_enabled = false
    const { GET } = await import('@/app/api/cron/inventory-auto/route')
    const req = new NextRequest('http://localhost/api/cron/inventory-auto?slot=9', {
      headers: { authorization: 'Bearer cron-secret' },
    })
    const res = await GET(req)

    expect(res.status).toBe(200)
    expect(mockListingQueryCalls).not.toContainEqual(['eq', 'quantity', 0])
    expect(mockRunInsert).not.toHaveBeenCalledWith(expect.objectContaining({ run_type: 'auto_delist' }))
  })

  it('売り切れ即取り下げがONなら経過日数で絞らず、取り下げ済みを除いて自動取り下げする', async () => {
    // ユーザー要望: 「仕入先が売り切れたら即取り下げ(N日経過を待たない)」
    mockSettings[0].auto_delist = true
    mockSettings[0].delist_by_age_enabled = false
    mockSettings[0].delist_on_sold_out = true
    const { GET } = await import('@/app/api/cron/inventory-auto/route')
    const req = new NextRequest('http://localhost/api/cron/inventory-auto?slot=9', {
      headers: { authorization: 'Bearer cron-secret' },
    })
    const res = await GET(req)

    expect(res.status).toBe(200)
    expect(mockListingQueryCalls).toContainEqual(['eq', 'quantity', 0])
    expect(mockListingQueryCalls).toContainEqual(['is', 'delisted_at', null])
    expect(mockListingQueryCalls.some(call => call[0] === 'lte' && call[1] === 'start_time')).toBe(false)
    expect(mockRunInsert).toHaveBeenCalledWith(expect.objectContaining({ run_type: 'auto_delist' }))
  })

  it('is configured for one daily invocation at midnight UTC', () => {
    const config = JSON.parse(readFileSync(resolve(process.cwd(), 'vercel.json'), 'utf8'))

    expect(config.crons).toContainEqual({
      path: '/api/cron/inventory-auto',
      schedule: '0 0 * * *',
    })
  })

  // ユーザー要望: 1日最大4回(03/09/15/21 JST)。稼働回数に含まれない時間帯は
  // 処理せず、価格改定は「朝のみ」設定なら朝以外の時間帯では行わない。
  describe('1日複数回の稼働', () => {
    it('稼働回数1回のユーザーは、朝以外の時間帯(slot=21)では処理しない', async () => {
      const { GET } = await import('@/app/api/cron/inventory-auto/route')
      mockSettings = [{ ...mockSettings[0], daily_run_count: 1 }]
      const req = new NextRequest('http://localhost/api/cron/inventory-auto?slot=21', { headers: { authorization: 'Bearer cron-secret' } })
      const res = await GET(req)
      const json = await res.json()
      expect(res.status).toBe(200)
      expect(json.results[0]).toMatchObject({ slot: 21, skipped: 'slot_inactive' })
      expect(mockSyncInventoryListings).not.toHaveBeenCalled()
    })

    it('稼働回数2回のユーザーは slot=21 でも同期と仕入先チェックを行う', async () => {
      const { GET } = await import('@/app/api/cron/inventory-auto/route')
      mockSettings = [{ ...mockSettings[0], daily_run_count: 2, auto_revise_price: true, revise_price_schedule: 'morning' }]
      const req = new NextRequest('http://localhost/api/cron/inventory-auto?slot=21', { headers: { authorization: 'Bearer cron-secret' } })
      const res = await GET(req)
      const json = await res.json()
      expect(res.status).toBe(200)
      expect(mockSyncInventoryListings).toHaveBeenCalledOnce()
      expect(mockCheckSupplierListings).toHaveBeenCalledOnce()
      expect(mockRunInsert.mock.calls.some(c => c[0].run_type === 'auto_revise_price')).toBe(false)
    })

    // 本番で確認した不具合(2026-10-23): ここで価格改定まで行っていたときは、
    // 同期・仕入先チェック・取り下げで236〜275秒(実測4回)を使い切り、300秒の
    // 上限に当たって記録を書く前に強制終了していた。ONにしても
    // auto_revise_price の記録が1件も残らない形だったので、別のcronに分けた。
    it('価格改定はここでは行わない(/api/cron/revise-price が担当する)', async () => {
      const { GET } = await import('@/app/api/cron/inventory-auto/route')
      mockSettings = [{ ...mockSettings[0], daily_run_count: 2, auto_revise_price: true }]
      const req = new NextRequest('http://localhost/api/cron/inventory-auto?slot=21', { headers: { authorization: 'Bearer cron-secret' } })
      await GET(req)
      expect(mockRunInsert.mock.calls.some(c => c[0].run_type === 'auto_revise_price')).toBe(false)
      // 価格改定用の取得(seller_account_id を含む select)も走らない
      const reviseSelect = 'ebay_item_id, current_price, product_id, seller_account_id, site_id, currency'
      expect(mockListingQueryCalls.some(c => c[0] === 'select' && c[1] === reviseSelect)).toBe(false)
    })

  })

  // ユーザー要望: 「全体在庫管理を今すぐ実行」。user_id で対象を絞り、force=1 なら
  // 時間帯・二重起動の判定を行わない。
  it('force=1 なら稼働回数の時間帯に関わらず、指定ユーザーだけを処理する', async () => {
    const { GET } = await import('@/app/api/cron/inventory-auto/route')
    mockSettings = [{ ...mockSettings[0], daily_run_count: 1 }]
    const req = new NextRequest('http://localhost/api/cron/inventory-auto?slot=21&force=1&user_id=user-1', { headers: { authorization: 'Bearer cron-secret' } })
    const res = await GET(req)
    const json = await res.json()
    expect(res.status).toBe(200)
    expect(json.results[0].skipped).toBeUndefined()
    expect(mockSyncInventoryListings).toHaveBeenCalledOnce()
  })

  // ユーザー要望(2026-09-25): 出品アカウントを複数運用し、アカウントごとに
  // 独立して在庫管理する(混在させない)。
  it('出品アカウントが複数あるときは、セラーごとに別トークン・別カーソルで同期する', async () => {
    mockSellerAccounts = [
      { id: 'seller-a', seller_id: 'miyabi-24', display_name: null, ebay_marketplace_id: 'EBAY_US', inventory_enabled: true, ebay_connected_at: '2026-07-26T00:00:00Z', inventory_discovery_scanned_until: null, inventory_sync_cursor_item_id: 'item-100' },
      { id: 'seller-b', seller_id: 'akebono-32', display_name: null, ebay_marketplace_id: 'EBAY_AU', inventory_enabled: true, ebay_connected_at: '2026-09-25T00:00:00Z', inventory_discovery_scanned_until: null, inventory_sync_cursor_item_id: null },
    ]
    // miyabi-24 は695件、akebono-32 はまだ0件
    mockSellerListingCounts = [695, 0]
    const { GET } = await import('@/app/api/cron/inventory-auto/route')
    const res = await GET(new NextRequest('http://localhost/api/cron/inventory-auto?slot=9', {
      headers: { authorization: 'Bearer cron-secret' },
    }))

    expect(res.status).toBe(200)
    expect(mockSyncInventoryListings).toHaveBeenCalledTimes(2)
    // 時間帯ごとに順番が入れ替わるので、呼ばれた順ではなくトークンで引き当てる
    const callFor = (token: string) => {
      const call = mockSyncInventoryListings.mock.calls.find(c => c[2] === token)
      if (!call) throw new Error(`${token} で同期していない`)
      return call[3] as { fetchTotalTimeoutMs: number; maxItemsPerRun: number; sellerAccountId: string | null; cursorItemId: string | null; ownsUnassignedProducts: boolean }
    }
    // セラーAは自分のトークン・自分のカーソル・自分のseller_account_idで同期する
    expect(callFor('token-seller-a')).toMatchObject({
      sellerAccountId: 'seller-a', cursorItemId: 'item-100',
      // 「セラー未設定の古い抽出の持ち主」は順番を入れ替えても変わってはいけない
      ownsUnassignedProducts: true,
    })
    expect(callFor('token-seller-b')).toMatchObject({
      sellerAccountId: 'seller-b', cursorItemId: null, ownsUnassignedProducts: false,
    })
    // 実行時間は出品件数の比率で分けるが、合計は予算(80秒)を超えない。
    // 本番で確認した不具合(2026-10-25): 下限を後から効かせていたため
    // 68.6秒 + 40秒 = 108.6秒 を配ってしまい、1人目が時間を使い切って
    // 2人目(akebono-32)が同期されないまま25時間が過ぎた。
    //
    // 本番で確認した不具合(2026-10-31): 1人40秒では akebono-32(UK/AU)の一覧取得が
    // 一度も終わらず、9日間ずっと「exceeded 40000ms」だった。予算を120秒に増やして
    // 1人60秒にする。
    // 出品件数(2,388件 : 399件)に比例して配る。少ないほうは下限の60秒。
    expect(callFor('token-seller-a')).toMatchObject({ fetchTotalTimeoutMs: 240_000, maxItemsPerRun: 800 })
    // 件数の少ないセラーにも一覧取得(GetMyeBaySelling)が終わる予算を与える。
    // 15秒だとガードに掛かって全件を個別照会(GetItem)していた(2026-10-24の事故)
    expect(callFor('token-seller-b')).toMatchObject({ fetchTotalTimeoutMs: 60_000, maxItemsPerRun: 50 })
    const totalFetchMs = mockSyncInventoryListings.mock.calls
      .reduce((sum, c) => sum + (c[3] as { fetchTotalTimeoutMs: number }).fetchTotalTimeoutMs, 0)
    expect(totalFetchMs).toBeLessThanOrEqual(300_000)
    // 従来の単一トークンには一度もフォールバックしない
    expect(mockResolveAccessToken).not.toHaveBeenCalled()
    // カーソルはセラーごとに記録する
    expect(mockSellerAccountUpdates).toEqual([
      { inventory_sync_cursor_item_id: null },
      { inventory_sync_cursor_item_id: null },
    ])
  })

  // 本番で確認した不具合(2026-10-25): 常に同じ順番でセラーを回していたため、
  // 1人目(miyabi-24)が実行時間を使い切り、時間切れになるのはいつも
  // akebono-32 だった。399件が25時間更新されないまま誰も気づけなかった。
  it('セラーを回す順番は時間帯ごとに入れ替える', async () => {
    mockSellerAccounts = [
      { id: 'seller-a', seller_id: 'miyabi-24', display_name: null, ebay_marketplace_id: 'EBAY_US', inventory_enabled: true, ebay_connected_at: '2026-07-26T00:00:00Z', inventory_discovery_scanned_until: null, inventory_sync_cursor_item_id: null },
      { id: 'seller-b', seller_id: 'akebono-32', display_name: null, ebay_marketplace_id: 'EBAY_AU', inventory_enabled: true, ebay_connected_at: '2026-09-25T00:00:00Z', inventory_discovery_scanned_until: null, inventory_sync_cursor_item_id: null },
    ]
    const { GET } = await import('@/app/api/cron/inventory-auto/route')
    const firstTokens: string[] = []
    // 稼働回数4回ぶんの時間帯(3/9/15/21時)をそれぞれ実行する
    for (const slot of [3, 9, 15, 21]) {
      mockSyncInventoryListings.mockClear()
      mockSellerListingCounts = [2388, 399]
      mockSettings = [{ ...mockSettings[0], daily_run_count: 4 }]
      await GET(new NextRequest(`http://localhost/api/cron/inventory-auto?slot=${slot}`, {
        headers: { authorization: 'Bearer cron-secret' },
      }))
      expect(mockSyncInventoryListings).toHaveBeenCalledTimes(2)
      firstTokens.push(mockSyncInventoryListings.mock.calls[0][2] as string)
    }
    // どちらのセラーも先頭に立つ(取りこぼしが片方に集中しない)
    expect(new Set(firstTokens)).toEqual(new Set(['token-seller-a', 'token-seller-b']))
  })

  // 本番で確認した不具合(2026-10-25): 1人目のセラーが実行時間を使い切ると、
  // 2人目は同期されないうえ実行記録も残らず、記録上は存在しないまま消えていた。
  it('残り時間が足りないセラーは、黙って飛ばさず失敗として記録する', async () => {
    mockSellerAccounts = [
      { id: 'seller-a', seller_id: 'miyabi-24', display_name: null, ebay_marketplace_id: 'EBAY_US', inventory_enabled: true, ebay_connected_at: '2026-07-26T00:00:00Z', inventory_discovery_scanned_until: null, inventory_sync_cursor_item_id: null },
      { id: 'seller-b', seller_id: 'akebono-32', display_name: null, ebay_marketplace_id: 'EBAY_AU', inventory_enabled: true, ebay_connected_at: '2026-09-25T00:00:00Z', inventory_discovery_scanned_until: null, inventory_sync_cursor_item_id: null },
    ]
    mockSellerListingCounts = [2388, 399]
    // 1人目の同期が実時間の予算(550秒)を使い切った状況を作る
    const realNow = Date.now
    let elapsed = 0
    mockSyncInventoryListings.mockImplementation(async () => {
      elapsed += 550_000
      return { total: 12, matched: 8, unmanaged: 0, ended: 0, discovered: 0, processed: 12, nextCursorItemId: null }
    })
    vi.spyOn(Date, 'now').mockImplementation(() => realNow() + elapsed)
    try {
      const { GET } = await import('@/app/api/cron/inventory-auto/route')
      const res = await GET(new NextRequest('http://localhost/api/cron/inventory-auto?slot=9', {
        headers: { authorization: 'Bearer cron-secret' },
      }))
      expect(res.status).toBe(200)
      // 同期できたのは1セラーだけ
      expect(mockSyncInventoryListings).toHaveBeenCalledTimes(1)
      // 開始できなかったセラーは「時間切れ」として必ず記録する
      const skipped = mockRunInsert.mock.calls
        .map(call => call[0] as Record<string, unknown>)
        .find(row => row.run_type === 'sync' && row.status === 'failed')
      expect(skipped).toBeDefined()
      expect(skipped?.error_message).toContain('時間切れ')
      expect((skipped?.result_summary as Record<string, unknown>).skipped).toBe('no_time')
    } finally {
      vi.mocked(Date.now).mockRestore()
    }
  })

  // 本番で確認した不具合(2026-09-30): 二重起動防止が「90分以内の同期」を
  // 手動同期も含めて見ていたため、20時台に手動同期をすると21時の自動実行が
  // 丸ごとスキップされていた。自動実行どうしの重なりだけを見る。
  it('二重起動の判定は同じ日の同じ時間帯の自動実行だけを見る', async () => {
    mockSettings = [{ ...mockSettings[0], daily_run_count: 4 }]
    const { GET } = await import('@/app/api/cron/inventory-auto/route')
    await GET(new NextRequest('http://localhost/api/cron/inventory-auto?slot=21', {
      headers: { authorization: 'Bearer cron-secret' },
    }))

    // 手動同期(slotなし)は判定に含めない
    expect(mockRecentRunFilters).toContainEqual(['result_summary->>slot', 'eq', '21'])
    // 自動実行の同期には slot を記録する(次回の判定に使う)
    const syncInsert = mockRunInsert.mock.calls
      .map(call => call[0] as Record<string, unknown>)
      .find(row => row.run_type === 'sync')
    expect((syncInsert?.result_summary as Record<string, unknown>).slot).toBe(21)
  })

  // ユーザー要望(2026-09-30): CSV運用のみのセラーは、eBay APIを使う処理
  // (同期・取り下げ・価格改定)の対象から外す。
  it('CSV運用のセラーは同期の対象から外す', async () => {
    mockSellerAccounts = [
      { id: 'seller-a', seller_id: 'miyabi-24', display_name: null, ebay_marketplace_id: 'EBAY_US', inventory_enabled: true, ebay_connected_at: '2026-07-26T00:00:00Z', inventory_discovery_scanned_until: null, inventory_sync_cursor_item_id: null, listing_site_ids: ['US'], inventory_mode: 'auto' },
      { id: 'seller-b', seller_id: 'akebono-32', display_name: null, ebay_marketplace_id: 'EBAY_AU', inventory_enabled: true, ebay_connected_at: '2026-09-25T00:00:00Z', inventory_discovery_scanned_until: null, inventory_sync_cursor_item_id: null, listing_site_ids: ['UK'], inventory_mode: 'csv' },
    ]
    mockSellerListingCounts = [695]
    const { GET } = await import('@/app/api/cron/inventory-auto/route')
    const res = await GET(new NextRequest('http://localhost/api/cron/inventory-auto?slot=9', {
      headers: { authorization: 'Bearer cron-secret' },
    }))
    const json = await res.json()

    expect(res.status).toBe(200)
    // 同期はAPI自動運用のセラーだけ
    expect(mockSyncInventoryListings).toHaveBeenCalledTimes(1)
    expect(mockSyncInventoryListings).toHaveBeenCalledWith(expect.anything(), 'user-1', 'token-seller-a', expect.objectContaining({
      sellerAccountId: 'seller-a',
    }))
    expect(json.results[0].csv_only_sellers).toEqual(['akebono-32'])
  })
})
