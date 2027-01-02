import type { SupabaseClient } from '@supabase/supabase-js'
import { reviseInventoryStatusBatch } from '@/lib/ebay-actions'
import { selectAllRows, selectByIds } from '@/lib/db-chunk'
import { onlyLiveListings } from '@/lib/inventory-listing-filter'
import { createInventoryTokenResolver } from '@/lib/inventory-token-resolver'
import type { InventoryAuthSettings } from '@/lib/inventory-auth'
import { decideSiteRevisePrice, loadJpyRates } from '@/lib/inventory-site-pricing'
import { currencyForSite } from '@/lib/ebay-sites'
import { adjustedJpyRate, loadPricingModel, sitePriceAdjustment } from '@/lib/inventory-pricing'
import { applyRevisedPrices, dropEndedListings } from '@/lib/inventory-sync'
import { isDeletedListingError, summarizeInventoryActionRun } from '@/lib/inventory-run'
import { fetchListingsByItemIds } from '@/lib/ebay-inventory'
import { flushEbayCallCounts, remainingEbayCalls } from '@/lib/ebay-call-counter'

// ---------------------------------------------------------------------------
// 価格改定。
//
// 本番で確認した不具合(2026-10-23): 「価格改定を自動実行する」をONにしても、
// 実行の記録(auto_revise_price)が1件も残らなかった。
//
// 原因は時間の取り合い。日次cronは 同期 → 仕入先チェック → 取り下げ →
// 価格改定 の順で動くが、取り下げが終わる時点で既に236〜275秒を使っていた
// (実測4回)。関数の上限は300秒なので、価格改定は始まっても記録を書く前に
// 強制終了していた。ロジックで弾かれていたわけではないので、設定を見ても
// 原因が分からない形だった。
//
// 工程の順番を変えても時間の押し付け合いになるだけなので、価格改定は
// 独立したcronに分け、300秒をまるごと使えるようにする。
// ---------------------------------------------------------------------------

/** eBayへの送信に使ってよい時間。残りは次回に持ち越す */
// 2027-01-02: 240秒だと、送信のあとの片付け・書き戻しで300秒の上限を超えて
// 強制終了される回があった(記録が running のまま残り、回数も書かれない)。
// 後半の作業の分を見込んで200秒にする。
export const REVISE_PRICE_TIME_BUDGET_MS = 200_000

/** 1回の呼び出しで送れる件数の見積もり(上限は4件。失敗時の送り直しを見込んで3) */
export const ENTRIES_PER_CALL_ESTIMATE = 3

/** 送信の時間予算を過ぎてから、削除済み出品の確認に入ってよい猶予 */
const CLEANUP_GRACE_MS = 30_000

// 取り下げ・同期のために価格改定が手を付けずに残す枠。eBayの枠(Trading API)は
// 呼び出し名ごとではなく全体で共有されるため、価格改定が使い切ると同期・取り下げが止まる。
const REVISE_RESERVE_FOR_DELIST = Number(process.env.EBAY_REVISE_RESERVE_FOR_DELIST ?? 1000)

export interface RevisePriceSummary {
  total: number
  succeeded: number
  /** 時間予算に収まらず次回へ回した件数 */
  deferred: number
  /** 出品通貨のレートが取れず送らなかった件数 */
  skipped_no_rate: number
  /** 15%超の値下げになる計算結果を止めた件数 */
  guarded: number
  /** どのセラーの出品か特定できず触らなかった件数 */
  skipped_unknown_seller: number
  /** 目標価格と現在価格の差が小さく、送る必要が無かった件数 */
  unchanged: number
  /** eBayの1日の呼び出し枠が足りず、翌日に回した件数 */
  deferred_daily_limit: number
  /** eBay上に無いと確認できて在庫一覧から外した件数 */
  dropped_deleted: number
  items: Array<{
    ebay_item_id: string
    price_before: number | null
    price_after: number | null
    diff: number | null
    success: boolean
    error: string | null
  }>
}

export interface RevisePriceResult {
  summary: RevisePriceSummary
  status: string
  errorMessage: string | null
}

function groupEntriesBySeller<T extends { sellerAccountId?: string | null }>(
  entries: T[],
): Array<[string | null, T[]]> {
  const groups = new Map<string | null, T[]>()
  for (const entry of entries) {
    const key = entry.sellerAccountId ?? null
    const list = groups.get(key) ?? []
    list.push(entry)
    groups.set(key, list)
  }
  return Array.from(groups.entries())
}

export async function runRevisePriceForUser(
  db: SupabaseClient,
  userId: string,
  settings: InventoryAuthSettings,
  options: { timeBudgetMs?: number; startedAt?: number; maxCalls?: number } = {},
): Promise<RevisePriceResult> {
  const timeBudgetMs = options.timeBudgetMs ?? REVISE_PRICE_TIME_BUDGET_MS
  const startedAt = options.startedAt ?? Date.now()

  // 取り下げ済み・在庫0の出品は対象にしない(本番で373件の無駄な送信があった)
  type ReviseListing = {
    ebay_item_id: string; current_price: number | null; product_id: string | null
    seller_account_id: string | null; site_id: string | null; currency: string | null
  }
  const listings = await selectAllRows<ReviseListing>(() => onlyLiveListings(db
    .from('inventory_active_listings')
    .select('ebay_item_id, current_price, product_id, seller_account_id, site_id, currency')
    .eq('user_id', userId)
    .not('product_id', 'is', null))
    .order('ebay_item_id'))

  const productIds = listings.map(l => l.product_id as string).filter(Boolean)
  const productMap = new Map<string, { ebay_price: number | null; pricing_jpy_per_usd: number | null }>()
  if (productIds.length > 0) {
    const products = await selectByIds<{ id: string; ebay_price: number | null; pricing_jpy_per_usd: number | null }>(
      db, 'products', 'id, ebay_price, pricing_jpy_per_usd', productIds,
    )
    for (const p of products) productMap.set(p.id, p)
  }

  // UK/AU出品はUSD価格を出品通貨へ換算して反映する(維持した利益額はそのまま)
  const pricingModel = await loadPricingModel(db, userId)
  const rates = await loadJpyRates(
    listings.map(l => (l.currency ?? 'USD')),
    (currency, rate, jpyPerUsd) => adjustedJpyRate(pricingModel, currency, rate, jpyPerUsd),
  )

  const tokenResolver = await createInventoryTokenResolver(db, userId, settings)

  const entries: Array<{ itemId: string; price: number; siteId: string | null; sellerAccountId: string | null }> = []
  const beforePrices = new Map<string, number>()
  let skippedNoRate = 0
  let guarded = 0
  let skippedUnknownSeller = 0
  let unchanged = 0

  for (const l of listings) {
    const p = productMap.get(l.product_id!)
    const currency = (l.currency ?? 'USD').toUpperCase()
    const decision = decideSiteRevisePrice({
      currentPrice: l.current_price,
      usdPrice: p?.ebay_price ?? null,
      jpyPerUsd: p?.pricing_jpy_per_usd ?? null,
      siteId: l.site_id ?? 'US',
      jpyPerCurrency: rates.get(currency) ?? null,
      priceAdjustment: sitePriceAdjustment(pricingModel, l.site_id ?? 'US'),
    })
    if (decision.action === 'skip') {
      if (decision.reason === 'no_rate') skippedNoRate += 1
      if (decision.reason === 'unchanged') unchanged += 1
      if (decision.reason === 'guarded') {
        guarded += 1
        console.warn(`[revise-price] guarded: ${l.ebay_item_id} ${l.current_price} -> (${currency}) 計算結果が15%超の値下げ`)
      }
      continue
    }
    if (!tokenResolver.tokenFor(l.seller_account_id)) { skippedUnknownSeller += 1; continue }
    entries.push({
      itemId: l.ebay_item_id,
      price: decision.price,
      siteId: l.site_id ?? 'US',
      sellerAccountId: l.seller_account_id,
    })
    beforePrices.set(l.ebay_item_id, Number(l.current_price))
  }

  // eBayの1日の枠に収まる分だけ送る。使い切ってから失敗すると、その日の
  // 同期・取り下げ(売り切れ検知)まで道連れになる。
  // eBayの枠(5,000回/日)は Trading API 全体で共有される(2026-12実測)。
  // 取り下げ・同期のために REVISE_RESERVE_FOR_DELIST を残す。
  //
  // 本番で確認した不具合(2026-11-08): 11/6に 2,109回(平常の5〜16倍)まで送って
  // 枠を使い切り、同期まで巻き添えで失敗していた。
  const budget = options.maxCalls
    ?? await remainingEbayCalls(db, userId, { callName: 'ReviseInventoryStatus', reserved: REVISE_RESERVE_FOR_DELIST })
  let deferredDailyLimit = 0
  let sendable = entries
  // 枠は「呼び出し回数」。ReviseInventoryStatus は1回に最大4件まとめて送るので、
  // 1件=1回で数えると送れる件数が約1/4になる(2027-01-02)。まとめ送りが失敗して
  // 1件ずつ送り直す場合や、サイトごとの端数を見込んで、1回あたり3件で見積もる。
  const sendableCount = Math.max(0, budget) * ENTRIES_PER_CALL_ESTIMATE
  if (entries.length > sendableCount) {
    deferredDailyLimit = entries.length - sendableCount
    sendable = entries.slice(0, sendableCount)
    console.warn(`[revise-price] eBayの1日の枠が残り${budget}回(約${sendableCount}件)。${deferredDailyLimit}件は翌日に回す`)
  }

  const results: Array<{ itemId: string; success: boolean; error?: string }> = []
  let deferred = 0
  for (const [accountId, sellerEntries] of groupEntriesBySeller(sendable)) {
    const token = tokenResolver.tokenFor(accountId)
    if (!token) { skippedUnknownSeller += sellerEntries.length; continue }
    const batch = await reviseInventoryStatusBatch(
      token, sellerEntries, { deadlineMs: startedAt + timeBudgetMs },
    )
    results.push(...batch.results)
    deferred += batch.deferred
  }
  // 送った回数は先に書く。このあとの片付けで強制終了されても、eBayに送った分が
  // 記録から消えないようにする。
  await flushEbayCallCounts(db, userId)

  // 本番で確認した問題(2026-11-01): eBay上に無い出品(900012836561)が在庫一覧に
  // 残っていたため、価格改定が4回/日すべてこの1件で失敗し続けていた。次回の同期を
  // 待っても、照会対象に入っていなければ外れない。ここで片付ける。
  //
  // エラー文は「削除済み」と「あなたがセラーではない」を兼ねているので、これだけで
  // 消すと、セラーの割り当てが違うだけの生きた出品を失う。GetItemで存在しないことを
  // 確かめてから外す(該当は通常0〜数件なので、呼び出し回数の負担にならない)。
  let droppedDeleted = 0
  const deletedCandidates = results.filter(r => !r.success && isDeletedListingError(r.error))
  // 時間を使い切っていたら片付けは次回に回す(強制終了で記録が残らなくなるのを避ける)
  if (deletedCandidates.length > 0 && Date.now() < startedAt + timeBudgetMs + CLEANUP_GRACE_MS) {
    const bySeller = new Map<string | null, string[]>()
    for (const candidate of deletedCandidates) {
      const accountId = entries.find(e => e.itemId === candidate.itemId)?.sellerAccountId ?? null
      const ids = bySeller.get(accountId) ?? []
      ids.push(candidate.itemId)
      bySeller.set(accountId, ids)
    }
    for (const [accountId, itemIds] of bySeller) {
      const token = tokenResolver.tokenFor(accountId)
      if (!token) continue
      try {
        const checked = await fetchListingsByItemIds({ accessToken: token }, itemIds)
        if (checked.endedItemIds.length > 0) {
          await dropEndedListings(db, userId, checked.endedItemIds, accountId, checked.endedListings)
          droppedDeleted += checked.endedItemIds.length
        }
        // 生きている出品は消さない。失敗として残したまま次回も報告する
        // (セラーの割り当てが違う等、こちらで直すべき問題が隠れている)
        for (const item of checked.items) {
          console.warn(`[revise-price] eBayは「削除済み」と返したが出品は存在する(セラーの割り当てを確認): ${item.ebayItemId}`)
        }
      } catch (error) {
        // 片付けに失敗しても価格改定の結果は返す
        console.warn('[revise-price] 削除済み出品の片付けに失敗:', error instanceof Error ? error.message : error)
      }
    }
  }

  // 反映した価格を在庫一覧にも書く(次回同期を待たずに差分が消える)
  try {
    await applyRevisedPrices(db, userId, results.filter(r => r.success).map(r => {
      const entry = entries.find(e => e.itemId === r.itemId)
      return {
        ebay_item_id: r.itemId,
        price: entry?.price ?? 0,
        jpy_per_currency: entry ? rates.get(currencyForSite(entry.siteId)) ?? null : null,
      }
    }).filter(r => r.price > 0))
  } catch (error) {
    console.warn('[revise-price] 価格の書き戻しに失敗:', error instanceof Error ? error.message : error)
  }

  const items = results.map(r => {
    const after = entries.find(e => e.itemId === r.itemId)?.price ?? null
    const before = beforePrices.get(r.itemId) ?? null
    return {
      ebay_item_id: r.itemId,
      price_before: before,
      price_after: after,
      diff: after !== null && before !== null ? Math.round((after - before) * 100) / 100 : null,
      success: r.success,
      error: r.error ?? null,
    }
  })

  const run = summarizeInventoryActionRun(results)
  return {
    summary: {
      total: results.length,
      succeeded: results.filter(r => r.success).length,
      deferred,
      skipped_no_rate: skippedNoRate,
      guarded,
      skipped_unknown_seller: skippedUnknownSeller,
      unchanged,
      deferred_daily_limit: deferredDailyLimit,
      // eBay上に無いと確認できて在庫一覧から外した出品の件数
      dropped_deleted: droppedDeleted,
      items,
    },
    status: run.status,
    errorMessage: run.errorMessage,
  }
}
