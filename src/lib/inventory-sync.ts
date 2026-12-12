import { reviveDeletedProducts } from '@/lib/revive-deleted-products'
import type { SupabaseClient } from '@supabase/supabase-js'
import { EbayCallLimitError, fetchActiveListingsBatch, fetchAllActiveListings, fetchListingsByItemIds, scanSellerListByStartTime, scanSellerListBySkus, SELLER_LIST_MAX_RANGE_MS } from './ebay-inventory'
import type { EndedListingInfo } from './ebay-inventory'
import {
  extractProductIdFromCustomLabel,
  extractSourceLookupKeys,
  isEndedListing,
  resolveInventoryProductId,
  type InventoryListingInput,
} from './inventory'
import { selectAllRows, selectByIds, selectInChunks } from './db-chunk'

export interface InventorySyncResult {
  total: number
  matched: number
  // Kakehashiで出品した印はあるが、商品レコードが失われている出品の件数。
  // 仕入先URLが無いため在庫チェックができない(画面で可視化する)。
  unmanaged: number
  // eBayから返ってきたが既に終了していたため、出品中として保存しなかった件数
  ended: number
}

export interface InventorySyncOptions {
  signal?: AbortSignal
  writeConcurrency?: number
  // eBayからの全ページ取得に許容する合計時間。日次cron(maxDuration=300秒)
  // では既定の45秒だと数十ページの取得に足りないため引き上げて渡す。
  fetchTotalTimeoutMs?: number
  // 新規出品の発見(GetSellerListの期間走査)に許容する時間
  discoveryTimeBudgetMs?: number
  // CSV出品のSKU照合(GetSellerListのSKU指定)に許容する時間
  skuDiscoveryTimeBudgetMs?: number
  // GetItem個別照会の並行数(既定4。日次cronでは件数が多いため上げる)
  getItemConcurrency?: number
  // ユーザー要望(出品1,000件超への備え): 1回の実行で照会する件数の上限と、
  // 前回の続きから再開するための位置(最後に照会したItemID)。
  // 実行時間(Vercel 300秒)に収まらない規模でも、複数回に分けて全件を巡回できる。
  maxItemsPerRun?: number
  cursorItemId?: string | null
  // ユーザー要望(2026-09-25): 出品アカウントを複数運用する。同期は必ず
  // 「どのセラーの出品か」を指定して行い、他セラーの出品には触れない。
  sellerAccountId?: string | null
  // このセラーが出品しているサイト(US/UK/AU)。新規出品の発見はサイトごとに
  // 走らせないと、UK/AUに出した出品が見つからない。
  sellerSiteIds?: string[] | null
  // 出品アカウント未設定の古い抽出(extractions.seller_account_id が null)の
  // 商品を、このセラーのものとして扱う(最初に接続したセラーのみ true)。
  ownsUnassignedProducts?: boolean
  // 本番で確認した不具合(2026-09-26): 手動同期を1日に7回実行して GetItem が
  // eBayの日次上限を超えた。直近に取得済みの出品は再照会しない(手動同期用)。
  skipFetchedWithinMs?: number
  // 把握している出品がこの件数未満のセラーは、一覧取得(全件ダウンロード)を
  // 使わず個別照会にする。既定300件。
  preferItemLookupBelow?: number
  // ユーザー要望(2026-09-27): 695件の更新に695回のGetItemを使っていたため、
  // eBayの日次上限をすぐ使い切っていた。GetMyeBaySelling(1回200件)でまとめて
  // 取得し、一覧に無かった出品だけを個別確認する(約30回で済む)。
  bulkRefresh?: boolean
  // 一覧に無かった出品を個別確認する上限(残りは次回に回す)
  maxMissingChecksPerRun?: number
  // 本番で確認した不具合(2026-10-31): 一覧取得(GetMyeBaySelling)で落ちてきた
  // 出品のうち「今回の照会対象に入っていないもの」を毎回ぜんぶ保存していた。
  // miyabi-24 は照会対象614件に対し2,033件を書き戻しており、同期1回に250秒
  // (全体予算200秒)を使って2人目(akebono-32)の同期を毎回押し出していた。
  // 直近に取得済みの出品は書き戻さない。
  skipItemIds?: Set<string>
  // 複数サイト(UK/AU)のセラーは、残り時間を先頭のサイトから使い切るため
  // 後ろのサイトがいつまでも取得されない。実行ごとに先頭を入れ替える。
  siteStartIndex?: number
  // 一覧取得(GetMyeBaySelling)が使えないセラーだけに適用する、1回あたりの
  // 個別照会(GetItem)の上限。eBayの1日の上限(5,000回)に収まる値にする。
  maxItemLookupsPerRun?: number
  // この実行で eBay に送ってよい残り回数(1日の上限からの残量)。
  //
  // 本番で起きた事故(2026-10-24): 個別照会が1日3,520回に達して上限を超え、
  // 価格改定1,282件のうち954件が失敗した。同期には事前の残量確認が無く、
  // eBayが上限エラーを返すまで送り続ける作りだったため。
  // 価格改定(remainingEbayCalls)と同じように、送る前に頭を抑える。
  maxEbayCallsThisRun?: number
}

export interface InventorySyncBatchResult extends InventorySyncResult {
  nextPage: number | null
  totalPages: number
  lastFetchedPage: number
  truncated: boolean
  ebayTotalPages: number
}

const DB_CHUNK_SIZE = 100

// .in(...) に渡すIDが多すぎるとURLが長くなりすぎて 400 Bad Request になるため、
// 一定件数ずつに分割する。
function chunked<T>(items: T[], size = DB_CHUNK_SIZE): T[][] {
  return Array.from({ length: Math.ceil(items.length / size) }, (_, i) => items.slice(i * size, (i + 1) * size))
}

export async function storeInventoryListings(
  db: SupabaseClient,
  userId: string,
  listings: InventoryListingInput[],
  options: InventorySyncOptions = {},
): Promise<InventorySyncResult> {
  // eBay pagination can briefly overlap while active listings are changing.
  // PostgreSQL upsert rejects duplicate conflict keys in the same statement,
  // so keep the latest occurrence of each item before building write chunks.
  const fetchedListings = Array.from(new Map(
    listings
      .filter(listing => listing.ebayItemId)
      .map(listing => [listing.ebayItemId, listing]),
  ).values())
  const now = new Date().toISOString()
  const nowMs = Date.parse(now)

  // 本番で確認した不具合(2026-10-13): 10/10に取り下げた100件が、CSV取込
  // (未管理0件)の9分後の同期で「出品中」としてよみがえった。新規出品の発見に
  // 使う GetSellerList は StartTimeFrom/To で期間を絞るだけなので、その期間に
  // 出品されたものを終了済みも含めて返す。終了済みを出品中として保存すると、
  // 在庫一覧の件数が水増しされ、仕入先チェックも死んだ出品に対して走る。
  // 終了済みは保存せず、終了の扱い(履歴に記録して一覧から外す)に回す。
  const endedFromFetch: EndedListingInfo[] = []
  const uniqueListings = fetchedListings.filter(listing => {
    if (!isEndedListing(listing, nowMs)) return true
    // Kakehashiが出品した印が無いものは元々保存しないので、掃除も不要
    if (extractProductIdFromCustomLabel(listing.customLabel) !== null) {
      endedFromFetch.push({
        ebayItemId: listing.ebayItemId,
        quantitySold: listing.quantitySold,
        listingStatus: listing.listingStatus,
        endTime: listing.endTime,
      })
    }
    return false
  })

  const sourceLookupKeys = Array.from(new Set(
    uniqueListings.flatMap(listing => extractSourceLookupKeys(listing.customLabel)),
  ))
  const productIds = Array.from(new Set(
    uniqueListings.map(listing => extractProductIdFromCustomLabel(listing.customLabel)).filter((id): id is string => id !== null),
  ))
  const ebayItemIds = Array.from(new Set(uniqueListings.map(listing => listing.ebayItemId).filter(Boolean)))

  await reviveDeletedProducts(db, userId, productIds)

  const productLookup = new Map<string, string>()
  const sourceProductLookup = new Map<string, Set<string>>()
  // 本番で確認した不具合(2026-09-24): 出品が700件規模になり、IDをまとめて
  // .in(...) で照会するとURLが長すぎて PostgREST が 400 Bad Request を返し、
  // 日次の同期が「Product lookup failed: Bad Request」で失敗していた。
  // 他の書き込みと同じく DB_CHUNK_SIZE 件ずつに分割して照会する。
  // 本番で確認した不具合(2026-11-01): 100件ずつの照会を逐次で回していたため、
  // miyabi-24 の同期1回で products のGETが219回・合計65秒かかっていた
  // (1回約300ms)。チャンクは互いに独立なので並行で投げる。
  if (productIds.length > 0) {
    await Promise.all(chunked(productIds).map(async chunk => {
      const { data: directProducts, error: directProductError } = await db
        .from('products')
        .select('id, source_item_id, ebay_item_id')
        .eq('user_id', userId)
        .in('id', chunk)
      if (directProductError) throw new Error(`Product lookup failed: ${directProductError.message}`)
      for (const product of directProducts ?? []) productLookup.set(product.id, product.id)
    }))
  }
  if (ebayItemIds.length > 0 && uniqueListings.some(listing => listing.customLabel)) {
    await Promise.all(chunked(ebayItemIds).map(async chunk => {
      const { data: ebayProducts, error: ebayProductError } = await db
        .from('products')
        .select('id, source_item_id, ebay_item_id')
        .eq('user_id', userId)
        .in('ebay_item_id', chunk)
      if (ebayProductError) throw new Error(`Product lookup failed: ${ebayProductError.message}`)
      for (const product of ebayProducts ?? []) {
        if (product.ebay_item_id) productLookup.set(`ebay:${product.ebay_item_id}`, product.id)
      }
    }))
  }
  const sourceLookupKeyChunks = Array.from(
    { length: Math.ceil(sourceLookupKeys.length / DB_CHUNK_SIZE) },
    (_, index) => sourceLookupKeys.slice(index * DB_CHUNK_SIZE, (index + 1) * DB_CHUNK_SIZE),
  )
  await Promise.all(sourceLookupKeyChunks.map(async sourceLookupKeyChunk => {
    const { data: matchedProducts, error: productError } = await db
      .from('products')
      .select('id, source_item_id, ebay_item_id')
      .eq('user_id', userId)
      .in('source_item_id', sourceLookupKeyChunk)

    if (productError) throw new Error(`Product lookup failed: ${productError.message}`)
    for (const product of matchedProducts ?? []) {
      if (!product.source_item_id) continue
      const productIdsForSource = sourceProductLookup.get(product.source_item_id) ?? new Set<string>()
      productIdsForSource.add(product.id)
      sourceProductLookup.set(product.source_item_id, productIdsForSource)
    }
  }))

  // ユーザー要望: eBayアカウント上には他ツール(公式の既存ツール)で出品・
  // 在庫管理中の商品が約5,000件あり、それらをKakehashiの在庫管理に混在
  // させると運用が混乱する。Kakehashiで出品した商品(CustomLabelの
  // kakehashi_{商品ID}等から商品に紐付くもの)だけを在庫管理の対象とし、
  // 紐付かない出品は保存しない。
  const rows = uniqueListings.flatMap(listing => {
    const directProductId = extractProductIdFromCustomLabel(listing.customLabel)
    const sourceProductIds = extractSourceLookupKeys(listing.customLabel)
      .flatMap(key => Array.from(sourceProductLookup.get(key) ?? []))
    const productId = resolveInventoryProductId(
      directProductId ? productLookup.get(directProductId) : null,
      productLookup.get(`ebay:${listing.ebayItemId}`),
      sourceProductIds,
    )
    // ユーザー報告(2026-10-08): 売れた商品のDBK-IDで復元できない件を調べた
    // ところ、同期のたびに miyabi-24 の350件(895件中)が「商品レコードが無い」
    // ために黙って捨てられていた。捨てると在庫管理にも載らず、仕入先チェック
    // も取り下げも行われないため、仕入先が売り切れても出品が残り続ける。
    // Kakehashiが出品した印(CustomLabel)がある出品は、商品レコードが
    // 失われていても保存して可視化する。他ツールの出品(印が無いもの)は
    // 従来どおり保存しない。
    // hasKakehashiLabel は「ラベルそのもの」も照合キーに含むため、他ツールの
    // 任意のSKUでも true になる。ここは Kakehashi が発行した
    // kakehashi_<商品UUID> / deepbay_<商品UUID> 形式だけを残す
    // (eBayアカウントには他ツールの出品が約5,000件あり、混ぜない)。
    if (!productId && extractProductIdFromCustomLabel(listing.customLabel) === null) return []

    // サイト・通貨はeBayから取得できたときだけ更新する(取得できない回に
    // 既定値のUS/USDで上書きしてUK/AU出品を取り違えないため)。
    const site = listing.siteId && listing.currency
      ? { site_id: listing.siteId, currency: listing.currency }
      : {}

    return [{
      ...site,
      ...(options.sellerAccountId ? { seller_account_id: options.sellerAccountId } : {}),
      user_id: userId,
      ebay_item_id: listing.ebayItemId,
      custom_label: listing.customLabel,
      title: listing.title,
      current_price: listing.currentPrice,
      quantity: listing.quantity,
      quantity_sold: listing.quantitySold,
      listing_status: listing.listingStatus,
      start_time: listing.startTime,
      end_time: listing.endTime,
      raw_data: listing.imageUrl ? { image_url: listing.imageUrl } : null,
      product_id: productId,
      fetched_at: now,
      updated_at: now,
    }]
  })
  const matched = rows.filter(row => row.product_id !== null).length
  // 商品レコードが失われているKakehashi出品(在庫チェックができない)
  const unmanaged = rows.length - matched

  const chunks = Array.from(
    { length: Math.ceil(rows.length / DB_CHUNK_SIZE) },
    (_, index) => rows.slice(index * DB_CHUNK_SIZE, (index + 1) * DB_CHUNK_SIZE),
  )
  let nextChunk = 0
  const workerCount = Math.min(
    Math.max(1, Math.floor(options.writeConcurrency ?? 4)),
    chunks.length,
  )

  await Promise.all(Array.from({ length: workerCount }, async () => {
    while (nextChunk < chunks.length) {
      if (options.signal?.aborted) {
        throw options.signal.reason instanceof Error
          ? options.signal.reason
          : new Error('Inventory sync aborted')
      }
      const chunk = chunks[nextChunk++]
      const { error } = await db
        .from('inventory_active_listings')
        .upsert(chunk, { onConflict: 'user_id,ebay_item_id' })
      if (error) throw new Error(`Inventory listing upsert failed: ${error.message}`)
    }
  }))

  // 商品レコードが無い出品は、反映先の商品が存在しないので対象外
  await applyListingStateToProducts(db, userId, rows
    .filter((row): row is typeof row & { product_id: string } => row.product_id !== null)
    .map(row => ({
      product_id: row.product_id,
      ebay_item_id: row.ebay_item_id,
      quantity: row.quantity,
      quantity_sold: row.quantity_sold,
      // listed_at を初めて入れるときは、同期時刻ではなく実際の出品開始時刻を使う
      start_time: row.start_time,
    })))

  // 終了済みとして返ってきた出品が在庫一覧に残っていたら、履歴に記録して外す
  if (endedFromFetch.length > 0) {
    await removeEndedListings(
      db,
      userId,
      endedFromFetch.map(info => info.ebayItemId),
      options.sellerAccountId,
      endedFromFetch,
    )
  }

  return { total: uniqueListings.length, matched, unmanaged, ended: endedFromFetch.length }
}

export interface ProductListingStateInput {
  product_id: string
  ebay_item_id: string
  quantity: number | null
  quantity_sold?: number | null
  // eBayが返す実際の出品開始時刻。listed_at を初めて入れるときに使う。
  start_time?: string | null
}

// ユーザー要望: 集計カードに取り下げたリストを表示したい。
// 残数>0 → 出品中 / 残数0で販売あり → 売却済み / 残数0で販売なし → 取下げ
// (仕入先売り切れの即取り下げでeBayの数量を0にした商品は「取下げ」)。
export function resolveProductListingStatus(quantity: number | null | undefined, quantitySold: number | null | undefined): 'listed' | 'sold' | 'delisted' {
  if ((quantity ?? 0) > 0) return 'listed'
  return (quantitySold ?? 0) > 0 ? 'sold' : 'delisted'
}

// 実データで確認した不具合: 在庫管理画面の「出品中」「売却済み」の集計は
// products.listing_status を数えているが、CSV出力→eBayアップロードで出品
// した商品は products 側が draft のまま更新されず、148件をeBayから
// 取り込んでも「出品中 0」と表示されていた。eBayの出品と商品が紐付いた
// 時点で products の listing_status / ebay_item_id を更新する。
export async function applyListingStateToProducts(
  db: SupabaseClient,
  userId: string,
  listings: ProductListingStateInput[],
): Promise<void> {
  const now = new Date().toISOString()
  const byProduct = new Map<string, ProductListingStateInput>()
  for (const listing of listings) byProduct.set(listing.product_id, listing)
  const entries = Array.from(byProduct.values())
  if (entries.length === 0) return

  // 本番で確認した不具合(2026-11-01): 商品1件ずつUPDATEを発行し、しかも値が
  // 変わっていなくても毎回・全件に書いていた。miyabi-24 の同期1回で
  // products へのPATCHが2,192回(合計577秒・並行5で実時間約110秒)に達し、
  // 全体予算200秒を超えて2人目(akebono-32)が「残り0秒」で飛ばされていた。
  // 在庫一覧へのupsertは22回・13秒しかかかっていない。
  // いまの値を読んで、実際に変わるものだけ書く(定常状態ではほぼ0件)。
  const current = new Map<string, { listing_status: string | null; ebay_item_id: string | null; listed_at: string | null }>()
  const idChunks = chunked(entries.map(entry => entry.product_id))
  await Promise.all(idChunks.map(async chunk => {
    const { data, error } = await db
      .from('products')
      .select('id, listing_status, ebay_item_id, listed_at')
      .eq('user_id', userId)
      .in('id', chunk)
    if (error) throw new Error(`Product listing state lookup failed: ${error.message}`)
    for (const row of data ?? []) {
      current.set(row.id as string, {
        listing_status: (row.listing_status as string | null) ?? null,
        ebay_item_id: (row.ebay_item_id as string | null) ?? null,
        listed_at: (row.listed_at as string | null) ?? null,
      })
    }
  }))

  // listing_status だけが変わる商品は、同じ値ごとにまとめて1回のUPDATEにする
  const statusOnly = new Map<'listed' | 'sold' | 'delisted', string[]>()
  // ebay_item_id や listed_at も変わる商品は、値が商品ごとに違うので個別に書く
  const individual: Array<{ id: string; row: Record<string, unknown> }> = []

  for (const entry of entries) {
    const status = resolveProductListingStatus(entry.quantity, entry.quantity_sold)
    const before = current.get(entry.product_id)
    // 読めなかった商品(他ユーザー・削除済み)は触らない
    if (!before) continue
    const statusChanged = before.listing_status !== status
    const itemIdChanged = before.ebay_item_id !== entry.ebay_item_id
    // 本番で確認した不具合(2026-11-01): listed_at に無条件で now を書いていた
    // ため、商品の出品日時が「最後に同期した時刻」で潰されていた。紐付いて
    // いる4,493件のうち4,362件(97%)が実際の出品時刻より後ろにずれ、平均18日
    // 違っていた。まだ入っていないときだけ、eBayが返す出品開始時刻を入れる。
    const listedAt = before.listed_at === null ? (entry.start_time ?? now) : null
    if (!statusChanged && !itemIdChanged && listedAt === null) continue
    if (statusChanged && !itemIdChanged && listedAt === null) {
      const ids = statusOnly.get(status) ?? []
      ids.push(entry.product_id)
      statusOnly.set(status, ids)
      continue
    }
    individual.push({
      id: entry.product_id,
      row: {
        ebay_item_id: entry.ebay_item_id,
        listing_status: status,
        ...(listedAt !== null ? { listed_at: listedAt } : {}),
        updated_at: now,
      },
    })
  }

  for (const [status, ids] of statusOnly) {
    for (const chunk of chunked(ids)) {
      const { error } = await db
        .from('products')
        .update({ listing_status: status, updated_at: now })
        .eq('user_id', userId)
        .in('id', chunk)
      if (error) throw new Error(`Product listing state update failed: ${error.message}`)
    }
  }

  let next = 0
  const workerCount = Math.min(5, individual.length)
  await Promise.all(Array.from({ length: workerCount }, async () => {
    while (next < individual.length) {
      const entry = individual[next++]
      const { error } = await db
        .from('products')
        .update(entry.row)
        .eq('user_id', userId)
        .eq('id', entry.id)
      if (error) throw new Error(`Product listing state update failed: ${error.message}`)
    }
  }))
}

// 終了した出品に紐付く商品は、売り切れ(残数0で販売数あり)なら「売却済み」、
// それ以外(取り下げ・期限切れ)は「取下げ」にする。
// ユーザー報告(2026-10-08): 売却済み(sold)の商品が1件も記録されていなかった
// (出品中720件・取り下げ311件に対して sold は0件)。終了した出品の売却判定を
// 「前回同期時点の在庫数・売却数」で行っていたことが原因で、1個だけの出品が
// 売れた場合の最後の記録は在庫1・売却0のため、必ず「取り下げ」と誤判定される。
// eBayが終了時に返す実際の売却数(endInfo)があればそれを優先する。
export function resolveEndedReason(
  endInfo: { quantitySold: number | null; listingStatus: string | null } | undefined,
  snapshot: { quantity: number | null; quantity_sold: number | null },
): 'sold' | 'delisted' | 'unknown' {
  if (endInfo) {
    if ((endInfo.quantitySold ?? 0) > 0) return 'sold'
    // 売却数が取れている(0件と分かっている)なら取り下げ扱い
    if (endInfo.quantitySold !== null) return 'delisted'
  }
  // eBayから終了理由を取れなかった場合だけ、古い記録での判定に戻す
  if ((snapshot.quantity ?? 0) <= 0 && (snapshot.quantity_sold ?? 0) > 0) return 'sold'
  return endInfo ? 'unknown' : 'delisted'
}

async function markProductsForEndedListings(
  db: SupabaseClient,
  userId: string,
  itemIds: string[],
  endInfoById?: Map<string, EndedListingInfo>,
): Promise<void> {
  const now = new Date().toISOString()
  const soldIds: string[] = []
  const delistedIds: string[] = []
  for (const itemChunk of chunked(itemIds)) {
    const { data, error } = await db
      .from('inventory_active_listings')
      .select('product_id, quantity, quantity_sold, ebay_item_id')
      .eq('user_id', userId)
      .in('ebay_item_id', itemChunk)
      .not('product_id', 'is', null)
    if (error) throw new Error(`Ended listing lookup failed: ${error.message}`)
    for (const row of data ?? []) {
      const reason = resolveEndedReason(endInfoById?.get(row.ebay_item_id as string), row)
      if (reason === 'sold') soldIds.push(row.product_id as string)
      // 理由が分からない場合は、出品中のままにせず取り下げ扱いにする(従来どおり)
      else delistedIds.push(row.product_id as string)
    }
  }
  for (const chunk of chunked(soldIds)) {
    const { error: soldError } = await db
      .from('products')
      .update({ listing_status: 'sold', sold_at: now, updated_at: now })
      .eq('user_id', userId)
      .in('id', chunk)
    if (soldError) throw new Error(`Product sold state update failed: ${soldError.message}`)
  }
  for (const chunk of chunked(delistedIds)) {
    const { error: delistError } = await db
      .from('products')
      .update({ listing_status: 'delisted', updated_at: now })
      .eq('user_id', userId)
      .in('id', chunk)
      .neq('listing_status', 'sold')
    if (delistError) throw new Error(`Product delisted state update failed: ${delistError.message}`)
  }
}

// 取り下げ(数量0へのRevise)を実行した出品に delisted_at を記録し、翌日以降の
// 自動取り下げで同じ出品を繰り返し対象にしないようにする。
export async function markListingsDelisted(db: SupabaseClient, userId: string, itemIds: string[]): Promise<void> {
  if (itemIds.length === 0) return
  const now = new Date().toISOString()
  for (let index = 0; index < itemIds.length; index += DB_CHUNK_SIZE) {
    const chunk = itemIds.slice(index, index + DB_CHUNK_SIZE)
    const { data: rows, error } = await db
      .from('inventory_active_listings')
      .update({ delisted_at: now, updated_at: now })
      .eq('user_id', userId)
      .in('ebay_item_id', chunk)
      .select('product_id')
    if (error) throw new Error(`Delisted flag update failed: ${error.message}`)
    // 取り下げた出品に紐付く商品は集計カードの「取下げ」に表示する
    const productIds = (rows ?? []).map(row => row.product_id as string | null).filter((id): id is string => Boolean(id))
    if (productIds.length === 0) continue
    const { error: productError } = await db
      .from('products')
      .update({ listing_status: 'delisted', updated_at: now })
      .eq('user_id', userId)
      // db-audit-ok: productIds は直前の chunk(最大100件)から出た分だけ
      .in('id', productIds)
    if (productError) throw new Error(`Product delisted state update failed: ${productError.message}`)
  }
}

// 価格改定をeBayに反映したら、在庫一覧の現在価格も更新する。
// 本番で確認した不具合(2026-09-22): 反映後も current_price が古いままで、次回同期
// まで「価格改定対象 116件」が消えず、確認画面にも反映済みの商品が並び続けた。
export async function applyRevisedPrices(
  db: SupabaseClient,
  userId: string,
  // jpy_per_currency: UK/AU出品の換算に使った円レート(次回の比較・確認用)
  revised: Array<{ ebay_item_id: string; price: number; jpy_per_currency?: number | null }>,
): Promise<void> {
  const now = new Date().toISOString()
  for (const { ebay_item_id, price, jpy_per_currency } of revised) {
    const { error } = await db
      .from('inventory_active_listings')
      .update({
        current_price: price,
        ...(jpy_per_currency ? { pricing_jpy_per_currency: jpy_per_currency } : {}),
        updated_at: now,
      })
      .eq('user_id', userId)
      .eq('ebay_item_id', ebay_item_id)
    if (error) throw new Error(`Revised price update failed: ${error.message}`)
  }
}

// 取り下げの取り消し: 在庫を戻した出品の delisted_at を外し、商品を出品中に戻す。
// 次回の仕入先チェックで改めて売り切れ判定される。
export async function markListingsRestored(db: SupabaseClient, userId: string, itemIds: string[]): Promise<void> {
  if (itemIds.length === 0) return
  const now = new Date().toISOString()
  for (let index = 0; index < itemIds.length; index += DB_CHUNK_SIZE) {
    const chunk = itemIds.slice(index, index + DB_CHUNK_SIZE)
    const { data: rows, error } = await db
      .from('inventory_active_listings')
      .update({ delisted_at: null, quantity: 1, supplier_checked_at: null, updated_at: now })
      .eq('user_id', userId)
      .in('ebay_item_id', chunk)
      .select('product_id')
    if (error) throw new Error(`Restore flag update failed: ${error.message}`)
    const productIds = (rows ?? []).map(row => row.product_id as string | null).filter((id): id is string => Boolean(id))
    if (productIds.length === 0) continue
    const { error: productError } = await db
      .from('products')
      .update({ listing_status: 'listed', updated_at: now })
      .eq('user_id', userId)
      // db-audit-ok: productIds は直前の chunk(最大100件)から出た分だけ
      .in('id', productIds)
    if (productError) throw new Error(`Product restore state update failed: ${productError.message}`)
  }
}

// 以前の仕様では紐付かない出品も保存していたため、他ツールの出品が
// 在庫一覧に残っている。Kakehashi管理外の行を同期のたびに取り除く。
export async function purgeUnmanagedListings(
  db: SupabaseClient,
  userId: string,
  sellerAccountId?: string | null,
): Promise<void> {
  // ユーザー報告(2026-10-08): Kakehashiで出品したのに商品レコードが失われた
  // 出品も、ここで「管理外」として消えていた。CustomLabelにKakehashiの印が
  // ある行は残し、画面で気づけるようにする(他ツールの出品だけを取り除く)。
  let query = db
    .from('inventory_active_listings')
    .delete()
    .eq('user_id', userId)
    .is('product_id', null)
    .not('custom_label', 'like', 'kakehashi\\_%')
    .not('custom_label', 'like', 'deepbay\\_%')
  // 他セラーの出品を巻き込んで消さない
  if (sellerAccountId) query = query.eq('seller_account_id', sellerAccountId)
  const { error } = await query
  if (error) throw new Error(`Unmanaged listing cleanup failed: ${error.message}`)
}

export async function syncInventoryListingBatch(
  db: SupabaseClient,
  userId: string,
  accessToken: string,
  startPage: number,
  pageCount: number,
  options: InventorySyncOptions = {},
): Promise<InventorySyncBatchResult> {
  const batch = await fetchActiveListingsBatch(
    { accessToken },
    startPage,
    pageCount,
    { signal: options.signal },
  )
  const stored = await storeInventoryListings(db, userId, batch.items, options)
  await purgeUnmanagedListings(db, userId, options.sellerAccountId)

  return {
    ...stored,
    nextPage: batch.nextPage,
    totalPages: batch.totalPages,
    lastFetchedPage: batch.lastFetchedPage,
    truncated: batch.truncated,
    ebayTotalPages: batch.ebayTotalPages,
  }
}

export async function syncInventoryListings(
  db: SupabaseClient,
  userId: string,
  accessToken: string,
  options: InventorySyncOptions = {},
): Promise<InventorySyncResult> {
  const listings = await fetchAllActiveListings(
    { accessToken },
    { signal: options.signal, totalTimeoutMs: options.fetchTotalTimeoutMs },
  )
  const stored = await storeInventoryListings(db, userId, listings, options)
  await purgeUnmanagedListings(db, userId, options.sellerAccountId)
  return stored
}

// ---------------------------------------------------------------------------
// Kakehashiが出品したItemIDだけを個別照会する同期
//
// ユーザー要望・実データで確認した不具合: eBayアカウント上には他ツールで
// 出品中の商品が約1万件あり、全active出品を走査する従来方式では上限・
// 実行時間の制約で最後まで走り切れず、Kakehashiで出品した149件が1件も
// 同期できなかった。Kakehashiが把握しているItemID(在庫一覧に登録済みの
// 出品 + 直接出品で得たebay_item_id)だけをGetItemで個別に照会する方式に
// 変更し、他ツールの出品数に左右されないようにする。
//
// 新しく出品された商品の発見: 以前はeBay側の全active出品を新しい順に
// 並べた先頭400件だけを確認していたが、他ツールの出品が多いとCSVで出品
// したKakehashiの商品が押し出されて下書きのまま残った(実データで11件)。
// GetSellerListで「前回走査した時刻以降に出品開始されたもの」を全件確認する
// 方式に変更し、出品数の多寡に関わらず確実に発見する。
// ---------------------------------------------------------------------------

// 前回走査時刻からの重なり(eBay側の反映遅れを吸収する)
const DISCOVERY_OVERLAP_MS = 2 * 60 * 60 * 1000
// 1回の走査区間
const DISCOVERY_CHUNK_MS = 24 * 60 * 60 * 1000
// 走査時刻の記録がない場合に遡る期間。
// 本番で確認した不具合(2026-09-26): 新しく追加したセラー(akebono-32)は30日分を
// 1日ずつ走査することになり、時間予算内に1区間も終わらず走査位置が進まなかった。
// 新しいセラーで取り込みたいのは直近にアップロードした出品なので、初回は
// 短い期間だけ見る(必要ならItemIDの手動紐付けで補える)。
const DISCOVERY_DEFAULT_LOOKBACK_MS = 3 * 24 * 60 * 60 * 1000
const DEFAULT_DISCOVERY_TIME_BUDGET_MS = 20_000

export interface DiscoveryResult {
  discovered: number
  // 期間内の出品を読み切れなかった(次回同期で同じ期間から再走査する)
  truncated: boolean
  // 本番で確認した問題(2026-11-01): truncated が真偽値だけだったため、
  // 「どれだけ足りなかったのか」が分からなかった。akebono-32 の
  // discovery_truncated:true を見て新規出品を取りこぼしていると判断したが、
  // 実際は読み切れた回もあり、打ち切った回はカーソルを進めず次回やり直して
  // いたので取りこぼしは無かった。何ページ中何ページ読めたかを残す。
  pagesFetched?: number
  totalPages?: number
  // 本番で確認した不具合(2026-09-26): akebono-32(UK/AU)の新規出品が取り込まれず、
  // 原因はconsole.warnにしか出ていなかったため画面からもDBからも見えなかった。
  // 失敗した理由を呼び出し側に返し、実行履歴に残せるようにする。
  error?: string
}

export interface SkuDiscoveryResult {
  // SKU照合で新たに在庫管理へ入った件数
  discovered: number
  // 今回照会したSKUの数
  skusQueried: number
  // 未取り込みとして残っているCSV出品の数(照会前)
  skusPending: number
  // 時間切れで一部しか照会できなかった(次回の同期で続きを照会する)
  truncated: boolean
  error?: string
}

export interface KnownInventorySyncBatchResult {
  // 照会対象のKakehashi出品の総数
  totalItems: number
  // このバッチまでに照会し終えた件数
  processedItems: number
  // このバッチで最新情報に更新した件数
  updated: number
  // このバッチで終了済みとして在庫一覧から除外した件数
  ended: number
  // 新規に発見して取り込んだ件数(最初のバッチのみ)
  discovered: number
  discoveryTruncated: boolean
  // 走査したページ数と、eBayが返した総ページ数(足りなかった量を測るため)
  discoveryPagesFetched?: number
  discoveryTotalPages?: number
  discoveryError?: string
  // CSV出品のSKU照合(ユーザー要望 2026-11-15)
  skuDiscovered?: number
  skuQueried?: number
  skuPending?: number
  skuTruncated?: boolean
  skuError?: string
  // 本番で確認した不具合(2026-09-27): 1人目のセラーのGetItemが呼び出し上限で
  // 失敗すると同期全体が止まり、2人目(akebono-32)の新規出品の発見まで
  // たどり着けなかった。上限は既存出品の照会だけの問題なので、上限に当たった
  // ことを返して次のセラーへ進められるようにする。
  callLimited?: boolean
  bulkItems?: number
  bulkComplete?: boolean
  bulkError?: string
  // 一覧取得を使わなかった理由(使えると判断したのに見送った場合だけ入る)。
  // 'exceeds_page_cap' = 他ツールの出品でページ上限を超えており、何ページ
  // 取ってもKakehashiの出品に届かないアカウント。
  bulkSkipped?: 'exceeds_page_cap'
  nextBatch: number | null
  totalBatches: number
}

export interface KnownInventorySyncResult {
  total: number
  matched: number
  // Kakehashiの印はあるが商品レコードが失われている出品(在庫チェック不可)
  unmanaged: number
  ended: number
  discovered: number
  discoveryTruncated: boolean
  // 走査したページ数と、eBayが返した総ページ数(足りなかった量を測るため)
  discoveryPagesFetched?: number
  discoveryTotalPages?: number
  discoveryError?: string
  // 呼び出し上限に当たって既存出品の照会をスキップした
  callLimited?: boolean
  // 出品一覧(GetMyeBaySelling)の取得結果(取り込まれない原因の切り分け用)
  bulkItems?: number
  bulkComplete?: boolean
  bulkError?: string
  // 一覧取得を使わなかった理由(使えると判断したのに見送った場合だけ入る)。
  // 'exceeds_page_cap' = 他ツールの出品でページ上限を超えており、何ページ
  // 取ってもKakehashiの出品に届かないアカウント。
  bulkSkipped?: 'exceeds_page_cap'
  // eBayの1日の残り回数に収めるため、照会件数を減らした
  callBudgetLimited?: boolean
  // CSV出品のSKU照合(ユーザー要望 2026-11-15)
  skuDiscovered?: number
  skuQueried?: number
  skuPending?: number
  skuTruncated?: boolean
  skuError?: string
  // 今回照会した件数と、続きから再開するための位置(全件終わったら null)
  processed: number
  nextCursorItemId: string | null
}

// 直近に取得済みで、今回は再照会しない出品のItemID。
//
// 本番で確認した不具合(2026-10-31): 「直近に取得済みは再照会しない」は照会対象
// (collectKnownItemIds)からは除いていたが、一覧取得(GetMyeBaySelling)で落ちて
// きた分はそのまま全件書き戻していたため、節約がまるごと打ち消されていた。
// miyabi-24 は照会対象614件に対して2,033件を保存し、同期1回で250秒を使っていた。
async function collectRecentlyFetchedItemIds(
  db: SupabaseClient,
  userId: string,
  options: InventorySyncOptions = {},
): Promise<Set<string>> {
  const ids = new Set<string>()
  const skipWithinMs = options.skipFetchedWithinMs ?? 0
  if (skipWithinMs <= 0) return ids
  // db-audit-ok: 下の selectAllRows でページ送りする(組み立てが別の文)
  let query = db
    .from('inventory_active_listings')
    .select('ebay_item_id')
    .eq('user_id', userId)
    .not('product_id', 'is', null)
    .gte('fetched_at', new Date(Date.now() - skipWithinMs).toISOString())
  if (options.sellerAccountId) query = query.eq('seller_account_id', options.sellerAccountId)
  const rows = await selectAllRows<{ ebay_item_id: string | null }>(() => query.order('ebay_item_id'))
  for (const row of rows) if (row.ebay_item_id) ids.add(String(row.ebay_item_id))
  return ids
}

// Kakehashiが把握しているeBay ItemIDを集める(在庫一覧 + 商品テーブル)。
async function collectKnownItemIds(
  db: SupabaseClient,
  userId: string,
  options: InventorySyncOptions = {},
): Promise<string[]> {
  const ids = new Set<string>()
  const sellerAccountId = options.sellerAccountId ?? null

  // db-audit-ok: 下の selectAllRows でページ送りする(組み立てが別の文なので検知できない)
  let listingQuery = db
    .from('inventory_active_listings')
    .select('ebay_item_id, fetched_at')
    .eq('user_id', userId)
    .not('product_id', 'is', null)
  // 他セラーのItemIDを自分のトークンで照会すると、取得できない/別の内容が
  // 返るため、必ずこのセラーの出品だけを対象にする。
  if (sellerAccountId) listingQuery = listingQuery.eq('seller_account_id', sellerAccountId)
  // 直近に取得済みの出品は再照会しない(eBayの呼び出し上限を使い切らないため)
  if (options.skipFetchedWithinMs && options.skipFetchedWithinMs > 0) {
    listingQuery = listingQuery.lt('fetched_at', new Date(Date.now() - options.skipFetchedWithinMs).toISOString())
  }
  // 本番で確認した不具合(2026-10-23): 上限なしで引いていたため PostgREST の
  // 既定(1,000行)で打ち切られ、同期の対象が1,000件で頭打ちになっていた。
  // miyabi-24 は管理出品2,384件に対し items_total が 1,000〜1,051 で張り付き、
  // 約1,330件(56%)が同期されないまま。在庫数も売り切れも終了も検知されない。
  const listings = await selectAllRows<{ ebay_item_id: string | null }>(
    () => listingQuery.order('ebay_item_id'),
  )
  for (const row of listings) if (row.ebay_item_id) ids.add(String(row.ebay_item_id))

  // 本番で確認した不具合(2026-10-23): 商品データが失われた出品(product_id が
  // null でも CustomLabel が kakehashi_ のもの)は、purgeUnmanagedListings が
  // 「画面で気づけるように」意図的に残す一方、ここで集めていなかったため
  // 一度も再照会されなかった。結果、eBay側で出品を終了させても Kakehashi は
  // 気づかず、「商品データが失われている出品が196件あります」の表示が
  // 永久に消えなかった(fetched_at が発見時の 2026-10-19 で止まっていた)。
  // 仕入先チェックはできなくても、終了の検知だけは行えるようにする。
  for (const pattern of ['kakehashi\\_%', 'deepbay\\_%']) {
    // db-audit-ok: 下の selectAllRows でページ送りする(組み立てが別の文)
    let orphanQuery = db
      .from('inventory_active_listings')
      .select('ebay_item_id')
      .eq('user_id', userId)
      .is('product_id', null)
      .is('delisted_at', null)
      .like('custom_label', pattern)
    if (sellerAccountId) orphanQuery = orphanQuery.eq('seller_account_id', sellerAccountId)
    const orphans = await selectAllRows<{ ebay_item_id: string | null }>(
      () => orphanQuery.order('ebay_item_id'),
    )
    for (const row of orphans) if (row.ebay_item_id) ids.add(String(row.ebay_item_id))
  }

  // まだ在庫一覧に入っていない出品(ダイレクト出品直後など)は、商品が属する
  // 抽出の出品セラーでこのセラーのものかを判定する。
  const extractionIds = sellerAccountId ? await extractionIdsForSeller(db, userId, sellerAccountId, options) : null
  if (extractionIds !== null && extractionIds.length === 0) return Array.from(ids).sort()

  const productIds = new Set<string>()
  for (const chunk of extractionIds ? chunked(extractionIds) : [null]) {
    // db-audit-ok: 下の selectAllRows でページ送りする(組み立てが別の文なので検知できない)
    let productQuery = db
      .from('products')
      .select('ebay_item_id')
      .eq('user_id', userId)
      .not('ebay_item_id', 'is', null)
    if (chunk) productQuery = productQuery.in('extraction_id', chunk)
    // ここも同じく1,000行で打ち切られる(商品は4,255件ある)
    const products = await selectAllRows<{ ebay_item_id: string | null }>(
      () => productQuery.order('id'),
    )
    for (const row of products) if (row.ebay_item_id) productIds.add(String(row.ebay_item_id))
  }
  for (const id of productIds) ids.add(id)

  return Array.from(ids).sort()
}

// このセラーで出品した抽出のID。出品セラー未設定(古い抽出)は、最初に接続した
// セラーのものとして扱う(ownsUnassignedProducts)。
async function extractionIdsForSeller(
  db: SupabaseClient,
  userId: string,
  sellerAccountId: string,
  options: InventorySyncOptions,
): Promise<string[]> {
  const data = await selectAllRows<{ id: string; seller_account_id: string | null }>(() => db
    .from('extractions')
    .select('id, seller_account_id')
    .eq('user_id', userId)
    .order('id'))
  return data
    .filter(row => row.seller_account_id === sellerAccountId
      || (row.seller_account_id === null && options.ownsUnassignedProducts === true))
    .map(row => row.id as string)
}

// ---------------------------------------------------------------------------
// 既存出品の一括更新(GetMyeBaySelling)
//
// ユーザー要望・本番で確認した問題(2026-09-27): 695件の更新に695回のGetItemを
// 使っていたため、eBayアプリの日次呼び出し上限をすぐ使い切り、同期も新規出品の
// 発見も止まっていた。GetMyeBaySellingは1回で200件返すため、同じ695件を
// 約30回で更新できる。一覧に無かった出品(売却・終了の可能性)だけ、従来どおり
// GetItemで個別に確認する。
// ---------------------------------------------------------------------------
const DEFAULT_MISSING_CHECKS_PER_RUN = 100

// ユーザー指摘(2026-09-29): 出品一覧(GetMyeBaySelling)はアカウントの全出品を
// ダウンロードしてから自社分だけを残す方式のため、他ツールの出品が多い
// セラー(akebono-32)では応答が重くタイムアウトしていた。把握している出品が
// 少ないセラーは、ItemIDを名指しする個別照会(GetItem)の方が速く確実なので、
// 一覧取得を飛ばす。件数が多いセラーは従来どおり一覧取得(約30回)を使う。
const BULK_REFRESH_MIN_KNOWN_ITEMS = 300

// 一覧取得(全件ダウンロード)に最低限必要な時間。これを割り込む予算で
// 呼ぶと、必ず時間切れしたうえ個別照会の残り時間まで食い潰す。
//
// 本番で確認した不具合(2026-10-22): akebono-32 の出品が 2026-10-19 に
// 300件を超え、上のしきい値で「一覧取得する」側に切り替わった。しかし
// 同じセラーの取得予算は出品件数に比例配分され、下限の15秒に張り付いて
// いた(350/2,732 → 10.2秒 → 下限15秒)。結果:
//   1. 一覧取得が毎回15秒で時間切れ
//   2. 残り時間が5秒を切り、個別照会(fallback)も実行されない
//   3. 1件も取得できないまま status:'completed' で終わる
// これが4回/日×3日間続き、akebono-32 の479件が 10/19 から更新停止していた。
// 予算が足りないセラーは、以前と同じ個別照会だけで回す。
const BULK_REFRESH_MIN_BUDGET_MS = 30_000

/**
 * このセラーで一覧取得(GetMyeBaySelling)を使うか。
 *
 * 使わない条件は2つ。どちらも「使うと却って遅い・取れない」場合:
 *  - 把握している出品が少ない: 他ツールの出品まで全件落とすより、ItemIDを
 *    名指しする個別照会の方が速い
 *  - 取得予算が足りない: 時間切れ確定で、個別照会の分まで食い潰す
 */
export function shouldUseBulkRefresh(
  knownCount: number,
  options: { bulkRefresh?: boolean; preferItemLookupBelow?: number; fetchTotalTimeoutMs?: number },
): boolean {
  if (options.bulkRefresh !== true) return false
  const preferItemLookup = knownCount > 0
    && knownCount < (options.preferItemLookupBelow ?? BULK_REFRESH_MIN_KNOWN_ITEMS)
  if (preferItemLookup) return false
  const budget = options.fetchTotalTimeoutMs
  if (budget !== undefined && budget < BULK_REFRESH_MIN_BUDGET_MS) return false
  return true
}

// Kakehashiが出品したもの(CustomLabelが kakehashi_/deepbay_ 由来)かどうか。
// 出品一覧には他ツールの出品も含まれるため、保存処理に回す前にここで絞る。
function hasKakehashiLabel(customLabel: string | null | undefined): boolean {
  if (!customLabel) return false
  return extractProductIdFromCustomLabel(customLabel) !== null
    || extractSourceLookupKeys(customLabel).length > 0
}

async function fetchActiveListingMap(
  accessToken: string,
  siteIds: string[],
  options: InventorySyncOptions,
): Promise<{ map: Map<string, InventoryListingInput>; complete: boolean; exceedsPageCap: boolean }> {
  const map = new Map<string, InventoryListingInput>()
  let complete = true
  // 一覧取得では最後まで走り切れないアカウントかどうか(ページ上限超え)
  let exceedsPageCap = false
  const allSites: Array<string | null> = siteIds.length > 0 ? [...siteIds] : [null]
  // 本番で確認した不具合(2026-10-31): 残り時間を先頭のサイトから使い切る作りの
  // ため、akebono-32 の2つ目のサイト(AU)は一度も取得されていなかった。
  // 実行ごとに先頭を入れ替えて、どのサイトにも順番が回るようにする。
  const rotation = allSites.length > 1
    ? ((options.siteStartIndex ?? 0) % allSites.length + allSites.length) % allSites.length
    : 0
  const sites = rotation > 0 ? [...allSites.slice(rotation), ...allSites.slice(0, rotation)] : allSites
  // 本番で確認した不具合(2026-09-28): 予算をサイト数で均等割りした結果、
  // 応答の遅いセラー(akebono-32)は12.5秒では1ページも取れず
  // 「exceeded 12500ms」で毎回失敗していた。均等割りをやめ、先頭のサイトから
  // 残り時間を使い切る形にする(全部失敗するより、1サイトでも取り込めた方がよい。
  // 残りのサイトは次回の同期で取り込む)。
  const startedAt = Date.now()
  const budgetMs = options.fetchTotalTimeoutMs
  for (const siteId of sites) {
    const remaining = budgetMs ? budgetMs - (Date.now() - startedAt) : undefined
    if (remaining !== undefined && remaining < 8_000) { complete = false; break }
    try {
      const batch = await fetchActiveListingsBatch({ accessToken }, 1, 50, {
        signal: options.signal,
        totalTimeoutMs: remaining,
        // 本番で確認した不具合(2026-09-28): 全体予算を増やしても、1ページの
        // 上限(既定10秒)で「page 1 exceeded 10000ms」となり取得できなかった。
        // 応答の遅いセラーに合わせて1ページの上限も伸ばす。
        pageTimeoutMs: remaining ? Math.max(10_000, Math.min(25_000, remaining - 3_000)) : 25_000,
        concurrency: options.getItemConcurrency,
        siteId,
        // 1ページ目で「上限までに届かない」と分かったら取得をやめる
        stopIfExceedsPageCap: true,
      })
      // 他ツールの出品でページ上限を超えているアカウントは、何ページ取っても
      // Kakehashiの出品に届かない。このセラーは一覧取得を使わず、把握している
      // 出品を個別照会する(ユーザー指示 2026-11-01: Kakehashiの出品のみ管理する)。
      if (batch.stoppedAtPageCap) {
        console.warn(`[inventory-sync] 一覧取得はこのアカウントでは使えません(eBayの総ページ数 ${batch.ebayTotalPages} が上限を超過)。個別照会に切り替えます。`)
        exceedsPageCap = true
        complete = false
        break
      }
      for (const item of batch.items) if (item.ebayItemId) map.set(item.ebayItemId, item)
      if (batch.truncated || batch.nextPage !== null) complete = false
    } catch (error) {
      // 1サイトが取れなくても、取れたサイトの分は活かす
      complete = false
      if (map.size === 0) throw error
      console.warn(`[inventory-sync] active list failed for site ${siteId ?? 'US'}:`, error instanceof Error ? error.message : error)
    }
  }
  return { map, complete, exceedsPageCap }
}

// ---------------------------------------------------------------------------
// CSV出品の取り込み(GetSellerListのSKU指定)
//
// ユーザー要望(2026-11-15): 「CSVのアップロードが面倒です。クリックで同期
// できませんか？」
//
// CSV出品(File Exchange)はeBayがItemIDを返さないため、出品した時点では
// 在庫管理に登録できない。期間走査(discoverNewListings)で拾ってはいたが、
// akebono-32 は他ツールの出品が約30万件あり、どの区間も読み切れずに時間切れ
// となって809件が取り残されていた。
//
// GetSellerList は SKUArray でCustomLabelを名指しでき、一致した出品だけが
// 返る。出品件数に左右されないので、未取り込みの商品だけを確実に取り込める。
// 期間指定(最大120日)は仕様上必須なので、出品CSVを出した日時から範囲を作る。
// ---------------------------------------------------------------------------

const DEFAULT_SKU_DISCOVERY_TIME_BUDGET_MS = 40_000
// 1回の同期で照会するSKUの上限(残りは次回の同期で続きを照会する)
const SKU_DISCOVERY_MAX_PER_RUN = 400
// 出品CSVを出した日時より少し前から探す(eBay側の反映のずれを吸収する)
const SKU_DISCOVERY_MARGIN_MS = 24 * 60 * 60 * 1000

interface PendingCsvProduct {
  id: string
  exportedAt: Date
}

/**
 * 出品CSVに出したのに在庫管理へ入っていない商品。
 *
 * 本番で確認した不具合(2026-11-15): セラーを extractions!inner で絞っていた
 * ため、抽出リストを削除した商品(extraction_id が null)が1件も対象にならず、
 * 取り込みたかった809件が丸ごと漏れていた(未取り込み849件のうち809件が
 * これに該当)。どのセラーで出品したか分からない商品は、どのセラーの同期でも
 * 照会する。SKUが一致する出品を持たないセラーでは何も返らないだけなので、
 * 取り違える心配はない。
 */
async function loadPendingCsvProducts(
  db: SupabaseClient,
  userId: string,
  sellerAccountId: string | null,
): Promise<PendingCsvProduct[]> {
  const toRows = (data: unknown[] | null): PendingCsvProduct[] =>
    (data ?? [])
      .map((row) => {
        const record = row as { id: string; listing_csv_exported_at: string }
        return { id: record.id, exportedAt: new Date(record.listing_csv_exported_at) }
      })
      .filter((row) => Number.isFinite(row.exportedAt.getTime()))

  // 抽出リストが残っていない商品(セラー不明)。どのセラーでも照会する。
  // db-audit-ok: .limit(SKU_DISCOVERY_MAX_PER_RUN) を付けて引く
  const { data: orphans, error: orphanError } = await db
    .from('products')
    .select('id, listing_csv_exported_at')
    .eq('user_id', userId)
    .not('listing_csv_exported_at', 'is', null)
    .is('ebay_item_id', null)
    .is('listing_csv_unlisted_confirmed_at', null)
    .is('extraction_id', null)
    .order('listing_csv_exported_at', { ascending: false })
    .limit(SKU_DISCOVERY_MAX_PER_RUN)
  if (orphanError) throw new Error(orphanError.message)

  // このセラーの抽出リストから出品した商品
  // db-audit-ok: .limit(SKU_DISCOVERY_MAX_PER_RUN) を付けて引く
  let ownedQuery = db
    .from('products')
    .select('id, listing_csv_exported_at, extractions!inner(seller_account_id)')
    .eq('user_id', userId)
    .not('listing_csv_exported_at', 'is', null)
    .is('ebay_item_id', null)
    .is('listing_csv_unlisted_confirmed_at', null)
  if (sellerAccountId) ownedQuery = ownedQuery.eq('extractions.seller_account_id', sellerAccountId)
  const { data: owned, error: ownedError } = await ownedQuery
    .order('listing_csv_exported_at', { ascending: false })
    .limit(SKU_DISCOVERY_MAX_PER_RUN)
  if (ownedError) throw new Error(ownedError.message)

  // ユーザー報告(2026-12-09): 古い出品レポートの取り込みで在庫の行が消え、
  // 「出品中」のまま管理から外れた商品(ItemIDは持っている)。上の2つは
  // ItemIDが無い商品だけを対象にするので、ここで別に拾ってSKUで探し直す。
  const untracked: PendingCsvProduct[] = []
  if (typeof db.rpc === 'function') {
    const { data, error: untrackedError } = await db.rpc('kakehashi_untracked_listed_products', {
      p_user: userId,
      p_limit: SKU_DISCOVERY_MAX_PER_RUN,
    })
    if (untrackedError) {
      console.warn('[inventory-sync] untracked listing lookup failed:', untrackedError.message)
    } else {
      for (const row of (data ?? []) as Array<{ id: string; listed_at: string }>) {
        const listedAt = new Date(row.listed_at)
        if (Number.isFinite(listedAt.getTime())) untracked.push({ id: row.id, exportedAt: listedAt })
      }
    }
  }

  // 新しい順に、重複を除いて上限まで
  const merged = new Map<string, PendingCsvProduct>()
  for (const row of [...toRows(owned), ...toRows(orphans), ...untracked]) {
    if (!merged.has(row.id)) merged.set(row.id, row)
  }
  return Array.from(merged.values())
    .sort((a, b) => b.exportedAt.getTime() - a.exportedAt.getTime())
    .slice(0, SKU_DISCOVERY_MAX_PER_RUN)
}

/** 商品IDから出品CSVのCustomLabel(SKU)を作る。listing-export と同じ形式。 */
export function skuForProductId(productId: string): string {
  return `kakehashi_${productId.replace(/-/g, '_')}`
}

/** SKUで見つけた終了済みの出品を、まだ「出品中」の商品に反映する。 */
async function markEndedPendingProducts(
  db: SupabaseClient,
  userId: string,
  ended: InventoryListingInput[],
  pendingIds: Set<string>,
): Promise<void> {
  const soldIds: string[] = []
  const delistedIds: string[] = []
  for (const item of ended) {
    const productId = extractProductIdFromCustomLabel(item.customLabel)
    if (!productId || !pendingIds.has(productId)) continue
    if ((item.quantitySold ?? 0) > 0) soldIds.push(productId)
    else delistedIds.push(productId)
  }
  const now = new Date().toISOString()
  for (const chunk of chunked(soldIds)) {
    const { error } = await db
      .from('products')
      .update({ listing_status: 'sold', sold_at: now, updated_at: now })
      .eq('user_id', userId)
      .eq('listing_status', 'listed')
      .in('id', chunk)
    if (error) throw new Error(`Product sold state update failed: ${error.message}`)
  }
  for (const chunk of chunked(delistedIds)) {
    const { error } = await db
      .from('products')
      .update({ listing_status: 'delisted', updated_at: now })
      .eq('user_id', userId)
      .eq('listing_status', 'listed')
      .in('id', chunk)
    if (error) throw new Error(`Product delisted state update failed: ${error.message}`)
  }
}

/**
 * 未取り込みのCSV出品を、CustomLabel(SKU)で名指しして取り込む。
 * 失敗しても同期全体は止めない(他の処理は従来どおり進める)。
 */
export async function discoverListingsBySku(
  db: SupabaseClient,
  userId: string,
  accessToken: string,
  options: InventorySyncOptions,
): Promise<SkuDiscoveryResult> {
  try {
    const sellerAccountId = options.sellerAccountId ?? null
    const pending = await loadPendingCsvProducts(db, userId, sellerAccountId)
    if (pending.length === 0) {
      return { discovered: 0, skusQueried: 0, skusPending: 0, truncated: false }
    }

    // 期間は「一番古い出品CSVの日時 - 1日」から今まで。120日を超える場合は
    // 直近120日に絞る(eBayの上限)。
    const now = new Date()
    const oldest = pending.reduce(
      (min, row) => (row.exportedAt.getTime() < min ? row.exportedAt.getTime() : min),
      pending[0].exportedAt.getTime(),
    )
    let from = new Date(oldest - SKU_DISCOVERY_MARGIN_MS)
    if (now.getTime() - from.getTime() > SELLER_LIST_MAX_RANGE_MS) {
      from = new Date(now.getTime() - SELLER_LIST_MAX_RANGE_MS)
    }

    const skus = pending.map((row) => skuForProductId(row.id))
    const siteIds = options.sellerSiteIds && options.sellerSiteIds.length > 0 ? options.sellerSiteIds : ['US']
    const budgetMs = options.skuDiscoveryTimeBudgetMs ?? DEFAULT_SKU_DISCOVERY_TIME_BUDGET_MS
    const startedMs = Date.now()

    let discovered = 0
    let queried = 0
    let truncated = false
    for (const siteId of siteIds) {
      const remaining = budgetMs - (Date.now() - startedMs)
      if (remaining <= 1_000) { truncated = true; break }
      const scan = await scanSellerListBySkus({ accessToken }, skus, { from, to: now }, {
        timeBudgetMs: remaining,
        signal: options.signal,
        siteId,
      })
      queried = Math.max(queried, scan.skusQueried.length)
      // 終了済み(eBayに弾かれた・取り下げた)の出品は在庫管理に入れない
      const active = scan.items.filter((item) => !item.listingStatus || item.listingStatus === 'Active')
      const stored = await storeInventoryListings(db, userId, active, options)
      discovered += stored.matched
      // 管理から外れていた商品のうち、eBay側で終了していたものは、商品の状態も
      // 終了にする(「出品中」のまま残すと、同じSKUを毎回探し続ける)。
      const ended = scan.items.filter((item) => item.listingStatus && item.listingStatus !== 'Active')
      await markEndedPendingProducts(db, userId, ended, new Set(pending.map((row) => row.id)))
      if (scan.truncated) { truncated = true; break }
    }

    return { discovered, skusQueried: queried, skusPending: pending.length, truncated }
  } catch (error) {
    if (options.signal?.aborted) throw error
    const message = error instanceof Error ? error.message : String(error)
    console.warn('[inventory-sync] SKU discovery failed:', message)
    return { discovered: 0, skusQueried: 0, skusPending: 0, truncated: true, error: message }
  }
}

// 前回走査した時刻以降に出品開始された出品を全件確認し、Kakehashiの商品に
// 紐付く新規出品を取り込む。発見処理の失敗で同期全体を止めない。
async function discoverNewListings(
  db: SupabaseClient,
  userId: string,
  accessToken: string,
  options: InventorySyncOptions,
): Promise<DiscoveryResult> {
  const scanStartedAt = new Date()
  try {
    // 走査位置はセラーごとに持つ(アカウントを追加したときに、既存セラーの
    // 走査位置を新しいセラーで進めてしまわないため)。
    const sellerAccountId = options.sellerAccountId ?? null
    const { data: settings, error: settingsError } = sellerAccountId
      ? await db
        .from('seller_accounts')
        .select('inventory_discovery_scanned_until')
        .eq('id', sellerAccountId)
        .eq('user_id', userId)
        .maybeSingle()
      : await db
        .from('inventory_settings')
        .select('discovery_scanned_until')
        .eq('user_id', userId)
        .maybeSingle()
    if (settingsError) throw new Error(settingsError.message)

    const scannedUntilValue = sellerAccountId
      ? (settings as { inventory_discovery_scanned_until?: string | null } | null)?.inventory_discovery_scanned_until
      : (settings as { discovery_scanned_until?: string | null } | null)?.discovery_scanned_until
    const scannedUntil = scannedUntilValue ? new Date(scannedUntilValue) : null
    let from = scannedUntil
      ? new Date(scannedUntil.getTime() - DISCOVERY_OVERLAP_MS)
      : new Date(scanStartedAt.getTime() - DISCOVERY_DEFAULT_LOOKBACK_MS)
    if (scanStartedAt.getTime() - from.getTime() > SELLER_LIST_MAX_RANGE_MS) {
      from = new Date(scanStartedAt.getTime() - SELLER_LIST_MAX_RANGE_MS)
    }

    // 期間を1日ずつに区切って走査し、読み切れた区間まで走査時刻を進める。
    // 一度に長い期間を読もうとして時間切れになると永久に進まなくなるため、
    // 1日分が時間内に読める限り必ず前進するようにする。
    const chunkMs = DISCOVERY_CHUNK_MS
    const budgetMs = options.discoveryTimeBudgetMs ?? DEFAULT_DISCOVERY_TIME_BUDGET_MS
    const startedMs = Date.now()
    let discovered = 0
    let truncated = false
    // 走査できたページ数と、eBayが返した総ページ数(どれだけ足りなかったかを残す)
    let pagesFetched = 0
    let totalPages = 0
    let cursor = from

    // 本番で確認した不具合(2026-09-27): 走査位置が無いセラー(追加したばかりの
    // akebono-32)は古い日付から順に読むため、直近にアップロードしたUK出品へ
    // たどり着く前に時間切れになり、いつまでも取り込めなかった。
    // 「新しい区間から」読み、当日分を最優先で取り込む。
    //
    // 本番で確認した不具合(2026-10-12): この対処を初回(走査位置が無い場合)
    // だけに適用していたため、2回目以降は古い方から読む経路に戻っていた。
    // miyabi-24 は走査位置が 9/30 のまま、毎回 9/30 の区間だけで時間切れに
    // なって前進できず(discovered: 0 / discovery_truncated: true)、10/11に
    // CSV出品した91件へ永久にたどり着けなかった。
    // 新規出品の取り込みが目的なので、常に新しい方から読む。
    if (sellerAccountId) {
      const siteIds = options.sellerSiteIds && options.sellerSiteIds.length > 0 ? options.sellerSiteIds : ['US']
      let chunkEnd = scanStartedAt
      let newestDone = false
      while (chunkEnd.getTime() > from.getTime()) {
        const chunkStart = new Date(Math.max(from.getTime(), chunkEnd.getTime() - chunkMs))
        let stop = false
        for (const siteId of siteIds) {
          const remaining = budgetMs - (Date.now() - startedMs)
          if (remaining <= 1_000) { truncated = true; stop = true; break }
          const scan = await scanSellerListByStartTime(
            { accessToken },
            { from: chunkStart, to: chunkEnd },
            { timeBudgetMs: remaining, signal: options.signal, siteId },
          )
          const active = scan.items.filter(item => !item.listingStatus || item.listingStatus === 'Active')
          const stored = await storeInventoryListings(db, userId, active, options)
          discovered += stored.matched
          pagesFetched += scan.pagesFetched
          totalPages += scan.totalPages
          if (scan.truncated) {
            truncated = true
            stop = true
            console.warn(`[inventory-sync] discovery truncated (${siteId}): ${scan.pagesFetched}/${scan.totalPages} pages in ${chunkStart.toISOString()}..${chunkEnd.toISOString()}`)
            break
          }
        }
        if (!stop && !newestDone) {
          // 直近の区間を読み切れたら、次回はその時点以降だけを見ればよい
          // (ここで前進させないと、毎回同じ区間を読み直して先へ進めない)
          newestDone = true
          const { error } = await db
            .from('seller_accounts')
            .update({ inventory_discovery_scanned_until: scanStartedAt.toISOString() })
            .eq('id', sellerAccountId)
            .eq('user_id', userId)
          if (error) console.warn('[inventory-sync] failed to record discovery time:', error.message)
        }
        if (stop) break
        chunkEnd = chunkStart
      }
      return { discovered, truncated, pagesFetched, totalPages }
    }
    while (cursor.getTime() < scanStartedAt.getTime()) {
      const chunkEnd = new Date(Math.min(cursor.getTime() + chunkMs, scanStartedAt.getTime()))
      const remaining = budgetMs - (Date.now() - startedMs)
      if (remaining <= 1_000) { truncated = true; break }
      // 出品したサイトのSiteIDで呼ばないと、そのサイトの出品が返らない
      const siteIds = options.sellerSiteIds && options.sellerSiteIds.length > 0
        ? options.sellerSiteIds
        : ['US']
      let scanTruncated = false
      for (const siteId of siteIds) {
        const siteRemaining = budgetMs - (Date.now() - startedMs)
        if (siteRemaining <= 1_000) { scanTruncated = true; break }
        const scan = await scanSellerListByStartTime(
          { accessToken },
          { from: cursor, to: chunkEnd },
          { timeBudgetMs: siteRemaining, signal: options.signal, siteId },
        )
        // 終了済み(ユーザーが取り下げた等)の出品は在庫管理に入れない
        const active = scan.items.filter(item => !item.listingStatus || item.listingStatus === 'Active')
        const stored = await storeInventoryListings(db, userId, active, options)
        discovered += stored.matched
        pagesFetched += scan.pagesFetched
        totalPages += scan.totalPages
        if (scan.truncated) {
          scanTruncated = true
          console.warn(`[inventory-sync] discovery truncated (${siteId}): ${scan.pagesFetched}/${scan.totalPages} pages in ${cursor.toISOString()}..${chunkEnd.toISOString()}`)
          break
        }
      }
      if (scanTruncated) {
        truncated = true
        break
      }
      cursor = chunkEnd
      const { error } = sellerAccountId
        ? await db
          .from('seller_accounts')
          .update({ inventory_discovery_scanned_until: chunkEnd.toISOString() })
          .eq('id', sellerAccountId)
          .eq('user_id', userId)
        : await db
          .from('inventory_settings')
          .update({ discovery_scanned_until: chunkEnd.toISOString() })
          .eq('user_id', userId)
      if (error) console.warn('[inventory-sync] failed to record discovery time:', error.message)
    }
    return { discovered, truncated, pagesFetched, totalPages }
  } catch (error) {
    if (options.signal?.aborted) throw error
    const message = error instanceof Error ? error.message : String(error)
    console.warn('[inventory-sync] discovery of new listings failed:', message)
    return { discovered: 0, truncated: true, error: message }
  }
}

// ユーザー報告(2026-10-08): 売れた商品のDBK-IDで暗号化復元ができなかった。
// 出品が終了すると対応表(inventory_active_listings)の行を消していたため、
// 売却後は「どのeBay出品がどの商品だったか」が一切残らない。
// 消す前に履歴として残し、商品が後から削除されても辿れるよう、その時点の
// 仕入先URLも複製しておく。
async function recordEndedListingHistory(
  db: SupabaseClient,
  userId: string,
  itemIds: string[],
  endInfoById: Map<string, EndedListingInfo> | undefined,
  sellerAccountId?: string | null,
): Promise<void> {
  // ItemIDを100件超まとめて .in() に渡すとURLが長すぎて400になる
  type EndedRow = {
    ebay_item_id: string; custom_label: string | null; product_id: string | null
    title: string | null; site_id: string | null; currency: string | null
    current_price: number | null; quantity: number | null; quantity_sold: number | null
    seller_account_id: string | null
  }
  let rows: EndedRow[]
  try {
    rows = await selectInChunks<EndedRow>(() => {
      const query = db
        .from('inventory_active_listings')
        .select('ebay_item_id, custom_label, product_id, title, site_id, currency, current_price, quantity, quantity_sold, seller_account_id')
        .eq('user_id', userId)
      return sellerAccountId ? query.eq('seller_account_id', sellerAccountId) : query
    }, 'ebay_item_id', itemIds)
  } catch (error) {
    // 履歴が残らないだけで同期自体は続行する(従来どおり)
    console.warn('[inventory] ended listing history lookup failed:', error instanceof Error ? error.message : String(error))
    return
  }
  if (rows.length === 0) return

  const productIds = rows.map((row) => row.product_id).filter((id): id is string => !!id)
  const sourceUrlById = new Map<string, string | null>()
  if (productIds.length > 0) {
    const products = await selectByIds<{ id: string; source_url: string | null }>(
      db, 'products', 'id, source_url', productIds,
    )
    for (const product of products) sourceUrlById.set(product.id, product.source_url ?? null)
  }

  const now = new Date().toISOString()
  const history = rows.map((row) => {
    const endInfo = endInfoById?.get(row.ebay_item_id as string)
    return {
      user_id: userId,
      seller_account_id: (row.seller_account_id as string | null) ?? sellerAccountId ?? null,
      ebay_item_id: row.ebay_item_id as string,
      custom_label: (row.custom_label as string | null) ?? null,
      product_id: (row.product_id as string | null) ?? null,
      title: (row.title as string | null) ?? null,
      site_id: (row.site_id as string | null) ?? null,
      currency: (row.currency as string | null) ?? null,
      last_price: row.current_price ?? null,
      quantity_sold: endInfo?.quantitySold ?? row.quantity_sold ?? null,
      ended_reason: resolveEndedReason(endInfo, { quantity: row.quantity as number | null, quantity_sold: row.quantity_sold as number | null }),
      source_url: row.product_id ? sourceUrlById.get(row.product_id as string) ?? null : null,
      ended_at: endInfo?.endTime ?? now,
    }
  })

  // 履歴の記録に失敗しても同期自体は続ける(在庫一覧の整合性の方が優先)
  const { error: upsertError } = await db
    .from('inventory_ended_listings')
    .upsert(history, { onConflict: 'user_id,ebay_item_id' })
  if (upsertError) console.warn('[inventory] ended listing history save failed:', upsertError.message)
}

/**
 * eBay上に存在しないと確認できた出品を、在庫一覧から外して履歴に残す。
 *
 * 価格改定・取り下げが「出品が削除済み」で失敗し続ける出品を片付けるために
 * 使う。呼び出し側がGetItemで存在しないことを確かめてから渡すこと。
 */
export async function dropEndedListings(
  db: SupabaseClient,
  userId: string,
  itemIds: string[],
  sellerAccountId?: string | null,
  endedListings?: EndedListingInfo[],
): Promise<void> {
  await removeEndedListings(db, userId, itemIds, sellerAccountId, endedListings)
}

async function removeEndedListings(
  db: SupabaseClient,
  userId: string,
  itemIds: string[],
  sellerAccountId?: string | null,
  endedListings?: EndedListingInfo[],
): Promise<void> {
  if (itemIds.length === 0) return
  const endInfoById = endedListings
    ? new Map(endedListings.map((info) => [info.ebayItemId, info]))
    : undefined
  for (let index = 0; index < itemIds.length; index += DB_CHUNK_SIZE) {
    const chunk = itemIds.slice(index, index + DB_CHUNK_SIZE)
    await recordEndedListingHistory(db, userId, chunk, endInfoById, sellerAccountId)
    await markProductsForEndedListings(db, userId, chunk, endInfoById)
    let query = db
      .from('inventory_active_listings')
      .delete()
      .eq('user_id', userId)
      .in('ebay_item_id', chunk)
    if (sellerAccountId) query = query.eq('seller_account_id', sellerAccountId)
    const { error } = await query
    if (error) throw new Error(`Ended listing cleanup failed: ${error.message}`)
  }
}

/**
 * Kakehashiが把握している出品を、batchSize件ずつGetItemで個別照会して更新する
 * (手動同期用。1リクエストで1バッチを処理し、cursorで続きを再開できる)。
 */
export async function syncKnownInventoryListingBatch(
  db: SupabaseClient,
  userId: string,
  accessToken: string,
  batchIndex: number,
  batchSize: number,
  options: InventorySyncOptions = {},
): Promise<KnownInventorySyncBatchResult> {
  if (!Number.isInteger(batchIndex) || batchIndex < 1) throw new Error(`Invalid inventory sync batch: ${batchIndex}`)
  if (!Number.isInteger(batchSize) || batchSize < 1) throw new Error(`Invalid inventory sync batch size: ${batchSize}`)

  // 実データで確認した不具合: 1回の手動同期(最初のバッチだけ15秒)では
  // 走査が数日分しか進まず、CSVで出品した29件が下書きのまま残った。
  // 各バッチで走査を続け、1回の同期で走査に使える時間を増やす。
  const discovery = await discoverNewListings(db, userId, accessToken, options)
  // CSV出品した商品は、期間走査とは別にSKUで名指しして取り込む
  // (他ツールの出品が多いセラーでも件数に左右されずに取り込めるため)
  const skuDiscovery = batchIndex === 1
    ? await discoverListingsBySku(db, userId, accessToken, options)
    : null

  const knownIds = await collectKnownItemIds(db, userId, options)
  const totalBatches = Math.max(1, Math.ceil(knownIds.length / batchSize))
  const start = (batchIndex - 1) * batchSize

  let fetched: Awaited<ReturnType<typeof fetchListingsByItemIds>> = { items: [], endedItemIds: [], endedListings: [] }
  let callLimited = false

  // GetMyeBaySelling(1回200件)でまとめて取得できた場合は、1リクエストで
  // このセラーの全件を更新する(695件で約30回。GetItemなら695回かかる)。
  let bulkError: string | undefined
  const fetchStartedAt = Date.now()
  let bulk: { map: Map<string, InventoryListingInput>; complete: boolean } | null = null
  let bulkSkipped: 'exceeds_page_cap' | undefined
  // 一覧取得を使うかは件数と取得予算で決める(shouldUseBulkRefresh)。
  // 0件のときは発見のため一覧を使う。
  if (batchIndex === 1 && shouldUseBulkRefresh(knownIds.length, options)) {
    try {
      const listed = await fetchActiveListingMap(accessToken, options.sellerSiteIds ?? [], options)
      // 一覧取得では走り切れないアカウントは、把握している出品の個別照会に回す
      if (listed.exceedsPageCap) bulkSkipped = 'exceeds_page_cap'
      else bulk = listed
    } catch (error) {
      if (error instanceof EbayCallLimitError) callLimited = true
      bulkError = error instanceof Error ? error.message : String(error)
      console.warn('[inventory-sync] bulk refresh failed, falling back to GetItem:', bulkError)
      bulk = null
    }
  }
  // 本番で確認した不具合(2026-09-28): 一括取得が時間切れした後に個別照会を
  // 重ねてルートの打ち切り(45秒)を超えていた。eBayへの取得に使ってよい残り
  // 時間を計算し、足りなければ個別照会は次回に回す。
  const fetchBudgetMs = options.fetchTotalTimeoutMs
  const remainingFetchMs = fetchBudgetMs ? fetchBudgetMs - (Date.now() - fetchStartedAt) : undefined
  const canFetchItems = remainingFetchMs === undefined || remainingFetchMs > 5_000

  const targetIds = bulk ? knownIds : knownIds.slice(start, start + batchSize)

  if (bulk) {
    // 本番で確認した不具合(2026-09-28): 新しいセラー(akebono-32)は
    // GetSellerListの走査が毎回時間切れになり、UKに出品した127件をいつまでも
    // 発見できなかった。出品一覧に載っている出品は、在庫一覧に未登録でも
    // そのまま取り込む(Kakehashiの商品に紐付くものだけが保存される)。
    const known = new Set(targetIds)
    const found: InventoryListingInput[] = []
    const missing: string[] = []
    for (const id of targetIds) {
      const item = bulk.map.get(id)
      if (item) found.push(item)
      else missing.push(id)
    }
    // 本番で確認した不具合(2026-09-28): 出品一覧の全件(他ツールの出品を含めて
    // 約5,400件)を保存処理に回したため、商品照会が膨大になり45秒で打ち切られた。
    // 在庫一覧に未登録の分は、Kakehashiのラベルが付いた出品だけに絞る。
    const skipItemIds = options.skipItemIds ?? await collectRecentlyFetchedItemIds(db, userId, options)
    for (const [itemId, item] of bulk.map) {
      if (known.has(itemId)) continue
      // 直近に取得済みの出品は書き戻さない(ここを素通りさせると
      // skipFetchedWithinMs の節約が打ち消され、同期1回が何倍も長くなる)
      if (skipItemIds.has(itemId)) continue
      if (!hasKakehashiLabel(item.customLabel)) continue
      found.push(item)
    }
    const missingLimit = options.maxMissingChecksPerRun ?? DEFAULT_MISSING_CHECKS_PER_RUN
    // 一覧に無かった分の個別確認も GetItem を使うので、残量を超えない
    const missingBudget = options.maxEbayCallsThisRun !== undefined
      ? Math.min(missingLimit, options.maxEbayCallsThisRun)
      : missingLimit
    const toCheck = canFetchItems ? missing.slice(0, Math.max(0, missingBudget)) : []
    let checked: Awaited<ReturnType<typeof fetchListingsByItemIds>> = { items: [], endedItemIds: [], endedListings: [] }
    if (toCheck.length > 0) {
      try {
        checked = await fetchListingsByItemIds(
          { accessToken },
          toCheck,
          { signal: options.signal, totalTimeoutMs: remainingFetchMs },
        )
      } catch (error) {
        if (!(error instanceof EbayCallLimitError)) throw error
        callLimited = true
      }
    }
    fetched = { items: [...found, ...checked.items], endedItemIds: checked.endedItemIds, endedListings: checked.endedListings }
  } else if (!callLimited && canFetchItems && targetIds.length > 0) {
    try {
      fetched = await fetchListingsByItemIds(
        { accessToken },
        targetIds,
        { signal: options.signal, totalTimeoutMs: options.fetchTotalTimeoutMs },
      )
    } catch (error) {
      if (!(error instanceof EbayCallLimitError)) throw error
      // 呼び出し上限。新規出品の発見結果は残し、既存出品の更新だけ見送る
      callLimited = true
    }
  }
  const stored = await storeInventoryListings(db, userId, fetched.items, options)
  await removeEndedListings(db, userId, fetched.endedItemIds, options.sellerAccountId, fetched.endedListings)
  if (!callLimited) await purgeUnmanagedListings(db, userId, options.sellerAccountId)

  const processedItems = bulk ? knownIds.length : Math.min(knownIds.length, start + targetIds.length)
  return {
    totalItems: knownIds.length,
    processedItems,
    updated: stored.matched,
    // 個別照会で終了を検知した分 + 期間走査で終了済みとして返ってきた分
    ended: fetched.endedItemIds.length + stored.ended,
    discovered: discovery.discovered,
    discoveryTruncated: discovery.truncated,
    discoveryPagesFetched: discovery.pagesFetched,
    discoveryTotalPages: discovery.totalPages,
    discoveryError: discovery.error,
    skuDiscovered: skuDiscovery?.discovered,
    skuQueried: skuDiscovery?.skusQueried,
    skuPending: skuDiscovery?.skusPending,
    skuTruncated: skuDiscovery?.truncated,
    skuError: skuDiscovery?.error,
    callLimited,
    bulkItems: bulk?.map.size,
    bulkComplete: bulk?.complete,
    bulkSkipped,
    bulkError,
    // 一括更新できたときはこのセラーの分は1回で終わり。
    // 上限中も同じセラーを繰り返し照会しても意味がないので次へ進める。
    nextBatch: !bulk && !callLimited && batchIndex < totalBatches ? batchIndex + 1 : null,
    totalBatches: bulk ? 1 : totalBatches,
  }
}

/**
 * Kakehashiが把握している出品をすべて個別照会して更新する(日次cron用)。
 */
export async function syncKnownInventoryListings(
  db: SupabaseClient,
  userId: string,
  accessToken: string,
  options: InventorySyncOptions = {},
): Promise<KnownInventorySyncResult> {
  const discovery = await discoverNewListings(db, userId, accessToken, options)
  // CSV出品した商品をSKUで名指しして取り込む(日次実行でも同じ扱いにする)
  const skuDiscovery = await discoverListingsBySku(db, userId, accessToken, options)
  const knownIds = await collectKnownItemIds(db, userId, options)

  // まず GetMyeBaySelling でまとめて取得する(1回200件)。失敗したら従来どおり
  // GetItemで1件ずつ照会する。
  //
  // 照会対象(targetIds)を決める前に試す。一覧取得が使えないセラーは全件を
  // 個別照会することになり、1回に回せる件数が変わるため。
  let bulk: { map: Map<string, InventoryListingInput>; complete: boolean } | null = null
  let bulkSkipped: 'exceeds_page_cap' | undefined
  let callLimited = false
  let bulkError: string | undefined
  const fetchStartedAt = Date.now()
  if (shouldUseBulkRefresh(knownIds.length, options)) {
    try {
      const listed = await fetchActiveListingMap(accessToken, options.sellerSiteIds ?? [], options)
      // 一覧取得では走り切れないアカウントは、把握している出品の個別照会に回す
      if (listed.exceedsPageCap) bulkSkipped = 'exceeds_page_cap'
      else bulk = listed
    } catch (error) {
      if (error instanceof EbayCallLimitError) callLimited = true
      bulkError = error instanceof Error ? error.message : String(error)
      console.warn('[inventory-sync] bulk refresh failed, falling back to GetItem:', bulkError)
      bulk = null
    }
  }

  // 前回の続きから照会する(ItemIDはソート済み。見つからなければ先頭から)
  const startIndex = options.cursorItemId
    ? Math.max(0, knownIds.indexOf(options.cursorItemId) + 1)
    : 0
  // maxItemsPerRun は「一覧取得で全件を更新する」前提で出品件数に比例配分した
  // 値なので、一覧取得を使えないセラーには狭すぎる(akebono-32 は1,023件に対して
  // 182件/回=一巡に3日)。個別照会だけで回すセラーには専用の枠を使う。
  const widenedLimit = bulkSkipped
    ? Math.max(options.maxItemsPerRun ?? 0, options.maxItemLookupsPerRun ?? 0)
    : (options.maxItemsPerRun ?? 0)
  // 一覧取得が使えないセラーは照会件数がそのままGetItemの回数になる。
  // eBayの1日の上限を超えると、その日の価格改定・取り下げまで道連れになるので、
  // 残量を超える分は送らずカーソルに残して次回へ回す(2026-10-24の事故の再発防止)。
  const callBudget = options.maxEbayCallsThisRun
  const callLimitedByBudget = bulkSkipped && callBudget !== undefined && callBudget < widenedLimit
  // 残量が0なら1件も送らない。ここで「上限なし」に倒すと、頭を抑えるつもりが
  // 全件送信になって事故を大きくする。
  const maxItems = callLimitedByBudget
    ? Math.max(0, callBudget as number)
    : (widenedLimit > 0 ? widenedLimit : knownIds.length)
  const targetIds = knownIds.slice(startIndex, startIndex + maxItems)
  const finishedAll = startIndex + targetIds.length >= knownIds.length
  const nextCursorItemId = finishedAll ? null : targetIds[targetIds.length - 1] ?? null
  // 本番で確認した不具合(2026-09-28): 一括取得が時間切れした後に個別照会を
  // 重ねてルートの打ち切り(45秒)を超えていた。eBayへの取得に使ってよい残り
  // 時間を計算し、足りなければ個別照会は次回に回す。
  const fetchBudgetMs = options.fetchTotalTimeoutMs
  const remainingFetchMs = fetchBudgetMs ? fetchBudgetMs - (Date.now() - fetchStartedAt) : undefined
  const canFetchItems = remainingFetchMs === undefined || remainingFetchMs > 5_000

  let fetched: Awaited<ReturnType<typeof fetchListingsByItemIds>> = { items: [], endedItemIds: [], endedListings: [] }
  // 今回の照会対象(targetIds)のうち、実際に状態を確認できた件数。
  // カーソルを進めてよいかの判定に使う(0件なら進めない)。
  let confirmedTargets = 0
  if (bulk) {
    // 本番で確認した不具合(2026-09-28): 新しいセラー(akebono-32)は
    // GetSellerListの走査が毎回時間切れになり、UKに出品した127件をいつまでも
    // 発見できなかった。出品一覧に載っている出品は、在庫一覧に未登録でも
    // そのまま取り込む(Kakehashiの商品に紐付くものだけが保存される)。
    const known = new Set(targetIds)
    const found: InventoryListingInput[] = []
    const missing: string[] = []
    for (const id of targetIds) {
      const item = bulk.map.get(id)
      if (item) found.push(item)
      else missing.push(id)
    }
    confirmedTargets = found.length
    // 本番で確認した不具合(2026-09-28): 出品一覧の全件(他ツールの出品を含めて
    // 約5,400件)を保存処理に回したため、商品照会が膨大になり45秒で打ち切られた。
    // 在庫一覧に未登録の分は、Kakehashiのラベルが付いた出品だけに絞る。
    const skipItemIds = options.skipItemIds ?? await collectRecentlyFetchedItemIds(db, userId, options)
    for (const [itemId, item] of bulk.map) {
      if (known.has(itemId)) continue
      // 直近に取得済みの出品は書き戻さない(ここを素通りさせると
      // skipFetchedWithinMs の節約が打ち消され、同期1回が何倍も長くなる)
      if (skipItemIds.has(itemId)) continue
      if (!hasKakehashiLabel(item.customLabel)) continue
      found.push(item)
    }
    // 一覧に無かった出品は売却・終了の可能性。誤って消さないよう個別に確認する
    // (件数は多くないのが通常。多い場合は上限までにして残りは次回へ)
    const missingLimit = options.maxMissingChecksPerRun ?? DEFAULT_MISSING_CHECKS_PER_RUN
    // 一覧に無かった分の個別確認も GetItem を使うので、残量を超えない
    const missingBudget = options.maxEbayCallsThisRun !== undefined
      ? Math.min(missingLimit, options.maxEbayCallsThisRun)
      : missingLimit
    const toCheck = canFetchItems ? missing.slice(0, Math.max(0, missingBudget)) : []
    let checked: Awaited<ReturnType<typeof fetchListingsByItemIds>> = { items: [], endedItemIds: [], endedListings: [] }
    if (toCheck.length > 0) {
      try {
        checked = await fetchListingsByItemIds(
          { accessToken },
          toCheck,
          { signal: options.signal, totalTimeoutMs: remainingFetchMs, concurrency: options.getItemConcurrency },
        )
      } catch (error) {
        if (!(error instanceof EbayCallLimitError)) throw error
        callLimited = true
      }
    }
    confirmedTargets += checked.items.length + checked.endedItemIds.length
    fetched = { items: [...found, ...checked.items], endedItemIds: checked.endedItemIds, endedListings: checked.endedListings }
  } else if (!callLimited && canFetchItems && targetIds.length > 0) {
    try {
      fetched = await fetchListingsByItemIds(
        { accessToken },
        targetIds,
        // 本番で確認した不具合(2026-11-01): 予算をまるごと渡していたため、
        // 一覧取得の判定や発見に使った時間が考慮されず、実際には予算を
        // 超えて走っていた。残り時間だけを渡す。
        { signal: options.signal, totalTimeoutMs: remainingFetchMs, concurrency: options.getItemConcurrency },
      )
      confirmedTargets = fetched.items.length + fetched.endedItemIds.length
    } catch (error) {
      if (!(error instanceof EbayCallLimitError)) throw error
      callLimited = true
    }
  }
  const stored = await storeInventoryListings(db, userId, fetched.items, options)
  await removeEndedListings(db, userId, fetched.endedItemIds, options.sellerAccountId, fetched.endedListings)
  // 途中までしか照会していない回では、紐付かない出品の掃除は行わない
  // (未照会の出品を誤って消さないため)
  if (finishedAll && !callLimited) await purgeUnmanagedListings(db, userId, options.sellerAccountId)

  // 本番で確認した不具合(2026-10-31): 一覧取得が時間切れして1件も取得できなかった
  // 回でも、照会位置(カーソル)だけは進めていた。akebono-32 は4回/日すべてがこの
  // 状態で、進めた分の出品は次の一巡まで確認されないまま飛ばされ続けていた。
  // 1件も確認できなかった回はカーソルを進めない(同じ範囲を次回やり直す)。
  const confirmedNothing = targetIds.length > 0 && confirmedTargets === 0
  // 本番で確認した不具合(2026-11-01): 個別照会が時間切れすると例外になり、
  // 取得できていた分まで捨てて実行ごと失敗していた(miyabi-24、618件/60秒)。
  // 取れたところまでで返すようにしたので、カーソルも確認できた分だけ進める。
  // 全部を照会した体で進めると、残りが次の一巡まで確認されない。
  const confirmedPartly = Boolean(fetched.truncated) && !confirmedNothing
  const cursorAfterPartial = confirmedPartly
    ? (targetIds[confirmedTargets - 1] ?? options.cursorItemId ?? null)
    : nextCursorItemId

  return {
    total: knownIds.length,
    matched: stored.matched,
    unmanaged: stored.unmanaged,
    // 個別照会で終了を検知した分 + 期間走査で終了済みとして返ってきた分
    ended: fetched.endedItemIds.length + stored.ended,
    discovered: discovery.discovered,
    discoveryTruncated: discovery.truncated,
    discoveryPagesFetched: discovery.pagesFetched,
    discoveryTotalPages: discovery.totalPages,
    discoveryError: discovery.error,
    skuDiscovered: skuDiscovery?.discovered,
    skuQueried: skuDiscovery?.skusQueried,
    skuPending: skuDiscovery?.skusPending,
    skuTruncated: skuDiscovery?.truncated,
    skuError: skuDiscovery?.error,
    callLimited,
    bulkItems: bulk?.map.size,
    bulkComplete: bulk?.complete,
    bulkSkipped,
    callBudgetLimited: callLimitedByBudget || undefined,
    bulkError,
    processed: callLimited || confirmedNothing ? 0 : (confirmedPartly ? confirmedTargets : targetIds.length),
    nextCursorItemId: confirmedNothing ? (options.cursorItemId ?? null) : cursorAfterPartial,
  }
}
