// Read-only eBay inventory sync via Trading API GetMyeBaySelling.
// 現在は監視モードです。eBay商品の自動取り下げ・価格変更は実行しません。
import type { InventoryListingInput } from './inventory'
import { resolveListingSite, tradingSiteIdFor } from './ebay-sites'
import { recordEbayCall } from './ebay-call-counter'

const EBAY_TRADING_API_URL = 'https://api.ebay.com/ws/api.dll'
// 本番で確認した不具合(2026-09-29): 応答の遅いセラー向けに100件へ減らしたが、
// 出品数の多いセラー(約5,400件)ではページ数が倍増して時間内に取得できなく
// なった。遅いセラーは個別照会(GetItem)に切り替えたので200件に戻す。
const PAGE_SIZE = 200
// 実データで確認した不具合: 以前は25ページ(5,000件)で打ち切っており、
// アカウント上のactive出品が約5,400件あったため、後ろの約400件(Kakehashi
// で直近に出品した149件を含む)が取得されず、在庫管理に1件も紐付かなかった。
// 上限を50ページ(10,000件)に引き上げるとともに、超過時はtruncatedで
// 呼び出し側へ知らせて警告を表示できるようにする(黙って欠落させない)。
const MAX_PAGES = 50
// GetSellerList は重いので1ページを小さくし、タイムアウトも長めに取る
const SELLER_LIST_PAGE_SIZE = 50
const SELLER_LIST_PAGE_TIMEOUT_MS = 30_000
// 1ページの取得に最低限必要とみなす時間(これを下回ったら打ち切る)
const SELLER_LIST_MIN_PAGE_MS = 5_000
const DEFAULT_PAGE_TIMEOUT_MS = 10_000
const DEFAULT_TOTAL_TIMEOUT_MS = 45_000
const DEFAULT_CONCURRENCY = 8
const OUTPUT_SELECTORS = [
  'PaginationResult',
  'ItemID',
  'Title',
  'SKU',
  'CurrentPrice',
  'BuyItNowPrice',
  'Quantity',
  'QuantitySold',
  'ListingStatus',
  'PictureDetails',
  'StartTime',
  'EndTime',
  'Site',
] as const

export interface EbayTokenSet {
  accessToken: string
}

export interface EbayInventoryFetchOptions {
  pageTimeoutMs?: number
  totalTimeoutMs?: number
  concurrency?: number
  signal?: AbortSignal
  // ユーザー要望(2026-09-27): UK/AUの出品もまとめて取得する。
  // GetMyeBaySelling はサイト単位の文脈で返るため、サイトを指定できるようにする。
  siteId?: string | null
  // 他ツールの出品でアカウントが埋まっていて、ページ上限(MAX_PAGES)までに
  // Kakehashiの出品へ到達できないセラーがいる。1ページ目で総ページ数が上限を
  // 超えていると分かった時点で取得をやめ、呼び出し側を個別照会へ回す。
  stopIfExceedsPageCap?: boolean
}

export interface EbayInventoryBatchResult {
  items: InventoryListingInput[]
  nextPage: number | null
  totalPages: number
  lastFetchedPage: number
  // eBay側の総ページ数がMAX_PAGESを超えており、一部の出品が取得できていない
  truncated: boolean
  ebayTotalPages: number
  // 1ページ目で総ページ数が上限を超えていたため、取得せずに打ち切った。
  // stopIfExceedsPageCap を指定したときだけ true になる(時間切れの truncated と
  // 区別するために別の目印にしている)。
  stoppedAtPageCap?: boolean
}

/**
 * Refresh an eBay OAuth token using the refresh token.
 */
export async function refreshEbayToken(refreshToken: string): Promise<{
  accessToken: string
  expiresAt: Date
}> {
  const clientId = process.env.EBAY_CLIENT_ID
  const clientSecret = process.env.EBAY_CLIENT_SECRET
  if (!clientId || !clientSecret) throw new Error('eBay OAuth credentials not configured')

  const credentials = Buffer.from(`${clientId}:${clientSecret}`).toString('base64')
  const body = new URLSearchParams({
    grant_type: 'refresh_token',
    refresh_token: refreshToken,
  })

  const res = await fetch('https://api.ebay.com/identity/v1/oauth2/token', {
    method: 'POST',
    headers: {
      Authorization: `Basic ${credentials}`,
      'Content-Type': 'application/x-www-form-urlencoded',
    },
    body: body.toString(),
  })

  if (!res.ok) {
    const text = await res.text()
    throw new Error(`eBay token refresh failed: ${res.status} ${text}`)
  }

  const json = await res.json() as { access_token: string; expires_in: number }
  const expiresAt = new Date(Date.now() + json.expires_in * 1000 - 60_000)

  return { accessToken: json.access_token, expiresAt }
}

/**
 * Parse GetMyeBaySelling XML response into InventoryListingInput[].
 */
export function parseGetMyeBaySellingResponse(xml: string): {
  items: InventoryListingInput[]
  hasMore: boolean
  totalPages: number
} {
  const getTag = (src: string, tag: string): string => {
    const m = src.match(new RegExp(`<${tag}[^>]*>([\\s\\S]*?)<\\/${tag}>`, 'i'))
    return m ? m[1].trim() : ''
  }

  const ack = getTag(xml, 'Ack')
  if (ack === 'Failure') {
    const errMsg = getTag(xml, 'LongMessage') || getTag(xml, 'ShortMessage')
    throw new Error(`eBay API error: ${errMsg}`)
  }

  // 価格の currencyID(USD/GBP/AUD)。UK/AU出品をUSDとして扱うと価格改定が
  // 破綻するため、価格と必ずセットで取り出す。
  const getCurrency = (src: string, tag: string): string => {
    const m = src.match(new RegExp(`<${tag}[^>]*currencyID="([^"]+)"`, 'i'))
    return m ? m[1].trim() : ''
  }

  const itemBlocks = xml.match(/<Item>[\s\S]*?<\/Item>/gi) ?? []
  const items: InventoryListingInput[] = itemBlocks.map((block) => {
    const itemId = getTag(block, 'ItemID')
    const title = getTag(block, 'Title')
    const sku = getTag(block, 'SKU')
    const imageUrl = getTag(block, 'GalleryURL') || getTag(block, 'PictureURL')
    const priceStr = getTag(block, 'CurrentPrice') || getTag(block, 'BuyItNowPrice')
    const currency = getCurrency(block, 'CurrentPrice') || getCurrency(block, 'BuyItNowPrice')
    const site = resolveListingSite(getTag(block, 'Site'), currency)
    const qty = getTag(block, 'Quantity')
    const qtySold = getTag(block, 'QuantitySold')
    const status = getTag(block, 'ListingStatus')
    const startTime = getTag(block, 'StartTime')
    const endTime = getTag(block, 'EndTime')

    const parseNum = (s: string): number | null => {
      const n = parseFloat(s)
      return isFinite(n) ? n : null
    }

    return {
      ebayItemId: itemId,
      customLabel: sku || null,
      title,
      imageUrl: imageUrl || null,
      currentPrice: parseNum(priceStr),
      quantity: parseNum(qty) != null ? Math.round(parseNum(qty)!) : null,
      quantitySold: parseNum(qtySold) != null ? Math.round(parseNum(qtySold)!) : null,
      listingStatus: status || null,
      startTime: startTime || null,
      endTime: endTime || null,
      siteId: site?.siteId ?? null,
      currency: site?.currency ?? (currency || null),
    }
  })

  const totalPages = parseInt(getTag(xml, 'TotalNumberOfPages') || '1', 10)
  const currentPage = parseInt(getTag(xml, 'PageNumber') || '1', 10)
  const hasMore = currentPage < totalPages

  return { items, hasMore, totalPages }
}

async function fetchPage(
  accessToken: string,
  page: number,
  timeoutMs: number,
  totalSignal?: AbortSignal,
  siteId?: string | null,
): Promise<{
  items: InventoryListingInput[]
  hasMore: boolean
  totalPages: number
}> {
  const outputSelectors = OUTPUT_SELECTORS
    .map((field) => `  <OutputSelector>${field}</OutputSelector>`)
    .join('\n')
  const xml = `<?xml version="1.0" encoding="utf-8"?>
<GetMyeBaySellingRequest xmlns="urn:ebay:apis:eBLBaseComponents">
  <ActiveList>
    <Include>true</Include>
    <Sort>StartTimeDescending</Sort>
    <Pagination>
      <EntriesPerPage>${PAGE_SIZE}</EntriesPerPage>
      <PageNumber>${page}</PageNumber>
    </Pagination>
  </ActiveList>
  <DetailLevel>ReturnAll</DetailLevel>
${outputSelectors}
</GetMyeBaySellingRequest>`

  const controller = new AbortController()
  let pageTimedOut = false
  const timeout = setTimeout(() => {
    pageTimedOut = true
    controller.abort()
  }, timeoutMs)
  const abortForTotalTimeout = () => controller.abort(totalSignal?.reason)
  totalSignal?.addEventListener('abort', abortForTotalTimeout, { once: true })

  try {
    recordEbayCall('GetMyeBaySelling')
    const res = await fetch(EBAY_TRADING_API_URL, {
      method: 'POST',
      headers: {
        'Content-Type': 'text/xml',
        'X-EBAY-API-COMPATIBILITY-LEVEL': '967',
        'X-EBAY-API-CALL-NAME': 'GetMyeBaySelling',
        'X-EBAY-API-IAF-TOKEN': accessToken,
        'X-EBAY-API-SITEID': tradingSiteIdFor(siteId),
      },
      body: xml,
      signal: controller.signal,
    })

    if (!res.ok) {
      throw new Error(`eBay API HTTP error: ${res.status}`)
    }

    // Keep the timeout active until the response body has been consumed.
    // fetch() can resolve after headers arrive even if the XML body stalls.
    const text = await res.text()
    return parseGetMyeBaySellingResponse(text)
  } catch (error) {
    if (totalSignal?.aborted) {
      throw totalSignal.reason instanceof Error
        ? totalSignal.reason
        : new Error('eBay inventory sync timeout')
    }
    if (pageTimedOut) {
      throw new Error(`eBay API timeout: page ${page} exceeded ${timeoutMs}ms`)
    }
    throw error
  } finally {
    clearTimeout(timeout)
    totalSignal?.removeEventListener('abort', abortForTotalTimeout)
  }
}

async function fetchActiveListingRange(
  tokens: EbayTokenSet,
  startPage: number,
  pageCount: number,
  options: EbayInventoryFetchOptions = {},
): Promise<EbayInventoryBatchResult> {
  if (!Number.isInteger(startPage) || startPage < 1 || startPage > MAX_PAGES) {
    throw new Error(`Invalid eBay inventory start page: ${startPage}`)
  }
  if (!Number.isInteger(pageCount) || pageCount < 1) {
    throw new Error(`Invalid eBay inventory page count: ${pageCount}`)
  }

  const all: InventoryListingInput[] = []
  const pageTimeoutMs = options.pageTimeoutMs ?? DEFAULT_PAGE_TIMEOUT_MS
  const totalTimeoutMs = options.totalTimeoutMs ?? DEFAULT_TOTAL_TIMEOUT_MS
  const concurrency = Math.max(1, Math.floor(options.concurrency ?? DEFAULT_CONCURRENCY))
  const startedAt = Date.now()
  const totalController = new AbortController()
  const abortForCaller = () => totalController.abort(options.signal?.reason)
  options.signal?.addEventListener('abort', abortForCaller, { once: true })
  const totalTimeout = setTimeout(() => {
    totalController.abort(new Error(`eBay inventory sync timeout: exceeded ${totalTimeoutMs}ms`))
  }, totalTimeoutMs)

  // 合計時間の上限に達したことを示すエラー。ページ単位の失敗とは区別する。
  const isTotalTimeout = (error: unknown): boolean =>
    error instanceof Error && error.message.startsWith('eBay inventory sync timeout')

  const getRemainingMs = (): number => {
    const remainingMs = totalTimeoutMs - (Date.now() - startedAt)
    if (remainingMs <= 0) {
      throw new Error(`eBay inventory sync timeout: exceeded ${totalTimeoutMs}ms`)
    }
    return remainingMs
  }

  const fetchPageWithRetry = async (page: number) => {
    for (let attempt = 1; attempt <= 2; attempt++) {
      try {
        return await fetchPage(
          tokens.accessToken,
          page,
          Math.min(pageTimeoutMs, getRemainingMs()),
          totalController.signal,
          options.siteId,
        )
      } catch (error) {
        const isPageTimeout = error instanceof Error
          && error.message.startsWith(`eBay API timeout: page ${page} `)
        if (!isPageTimeout || attempt === 2 || totalController.signal.aborted) throw error
      }
    }
    throw new Error(`eBay API timeout: page ${page}`)
  }

  try {
    if (options.signal?.aborted) abortForCaller()

    const firstPage = await fetchPageWithRetry(startPage)
    all.push(...firstPage.items)

    const totalPages = Math.min(firstPage.totalPages, MAX_PAGES)
    const truncated = firstPage.totalPages > MAX_PAGES
    if (truncated) {
      console.warn(`[ebay-inventory] active listings exceed the fetch cap: eBay reports ${firstPage.totalPages} pages, fetching only ${MAX_PAGES}`)
    }
    // 本番で確認した不具合(2026-11-01): akebono-32 のeBayアカウントには他ツールの
    // 出品が10,000件以上あり、Kakehashiの出品1,023件は50ページ目より後ろにいる。
    // 一覧取得そのものは成功する(10,386件)のに照会対象は1件も含まれず、しかも
    // 取得予算を使い切るので個別照会のフォールバックまで飛ばされ、何日も
    // processed:0 が続いていた。無駄だと1ページ目で分かるので、ここで打ち切る。
    if (truncated && options.stopIfExceedsPageCap) {
      return {
        items: [],
        nextPage: null,
        totalPages,
        lastFetchedPage: startPage,
        truncated: true,
        ebayTotalPages: firstPage.totalPages,
        stoppedAtPageCap: true,
      }
    }
    const lastPage = Math.min(totalPages, startPage + pageCount - 1)
    if (lastPage <= startPage) {
      return {
        items: all,
        nextPage: null,
        totalPages,
        lastFetchedPage: startPage,
        truncated,
        ebayTotalPages: firstPage.totalPages,
      }
    }

    // The first response confirms the actual total. Fetch the rest of this
    // bounded range concurrently, then restore page order before returning.
    const pageItems: InventoryListingInput[][] = []
    let nextPage = startPage + 1
    let timedOut = false
    const workerCount = Math.min(concurrency, lastPage - startPage)

    await Promise.all(Array.from({ length: workerCount }, async () => {
      while (nextPage <= lastPage) {
        const page = nextPage++
        try {
          const result = await fetchPageWithRetry(page)
          pageItems[page] = result.items
        } catch (error) {
          // 本番で確認した不具合(2026-10-31): 合計時間の上限に達すると、それまでに
          // 取得できたページまで捨てて例外にしていた。akebono-32 は一覧取得が毎回
          // 40秒を超えるため、9日間すべての実行が「対象526件のうち1件も取得
          // できなかった」で終わり、在庫が10/22から更新されていなかった。
          // 時間切れは取れたところまでで返し、続きは次回に回す。
          if (!isTotalTimeout(error)) throw error
          timedOut = true
          nextPage = lastPage + 1
          return
        }
      }
    }))

    // 取れなかったページがあれば、そのページから次回を再開する。並行取得なので
    // 時間切れの位置より後ろのページが取れていることもあるが、保存は冪等なので
    // そのまま活かす(捨てると進まない)。
    let firstMissingPage: number | null = null
    for (let page = startPage + 1; page <= lastPage; page++) {
      if (pageItems[page]) all.push(...pageItems[page])
      else if (firstMissingPage === null) firstMissingPage = page
    }
    const resumeFrom = firstMissingPage ?? (lastPage < totalPages ? lastPage + 1 : null)

    return {
      items: all,
      nextPage: resumeFrom !== null && resumeFrom <= totalPages ? resumeFrom : null,
      totalPages,
      lastFetchedPage: (firstMissingPage ?? lastPage + 1) - 1,
      // 時間切れで読み切れていないことを呼び出し側に伝える(完了扱いにしない)
      truncated: truncated || timedOut,
      ebayTotalPages: firstPage.totalPages,
    }
  } catch (error) {
    if (!totalController.signal.aborted) totalController.abort(error)
    throw error
  } finally {
    clearTimeout(totalTimeout)
    options.signal?.removeEventListener('abort', abortForCaller)
  }
}

/**
 * Fetch one bounded batch of active listings for resumable manual sync.
 */
export async function fetchActiveListingsBatch(
  tokens: EbayTokenSet,
  startPage: number,
  pageCount: number,
  options: EbayInventoryFetchOptions = {},
): Promise<EbayInventoryBatchResult> {
  return fetchActiveListingRange(tokens, startPage, pageCount, options)
}

/**
 * Fetch all active eBay listings (read-only, up to MAX_PAGES pages).
 */
export async function fetchAllActiveListings(
  tokens: EbayTokenSet,
  options: EbayInventoryFetchOptions = {},
): Promise<InventoryListingInput[]> {
  const result = await fetchActiveListingRange(tokens, 1, MAX_PAGES, options)
  return result.items
}

// ---------------------------------------------------------------------------
// Kakehashiが出品したItemIDだけを個別照会する方式(GetItem)
//
// ユーザー要望・実データで確認した不具合: eBayアカウント上には他ツールで
// 出品中の商品が約1万件あり、GetMyeBaySellingで全active出品を走査する方式
// では上限・実行時間の制約で最後まで走り切れず、Kakehashiで出品した149件が
// 1件も同期できなかった。Kakehashiが把握しているItemIDだけをGetItemで個別に
// 照会すれば、件数はKakehashiの出品数に比例し(数百件程度)、他ツールの出品数
// に左右されない。
// ---------------------------------------------------------------------------

const DEFAULT_GET_ITEM_CONCURRENCY = 4

// GetItemで「そのItemIDの出品が存在しない/参照できない」ことを示すエラー
// コード。終了済み・削除済みの出品として扱い、同期全体は止めない。
const GET_ITEM_NOT_FOUND_ERROR_CODES = new Set(['17', '37', '21916750', '21917182'])

// 本番で確認した不具合(2026-09-26): 手動同期を1日に7回ほど実行した結果、
// 695件×7回 ≒ 4,900回のGetItemでeBayの日次上限に達し、同期が失敗し続けた。
// 上限超過は時間をおけば回復するため、他のエラーと区別できるようにする。
export class EbayCallLimitError extends Error {
  constructor(message: string) {
    super(message)
    this.name = 'EbayCallLimitError'
  }
}

const GET_ITEM_CALL_LIMIT_ERROR_CODES = new Set(['218050', '21917053', '18000'])

function isCallLimitMessage(message: string): boolean {
  return /exceeded usage limit|call limit|exceeded the number of calls/i.test(message)
}

export interface KnownListingFetchResult {
  // 現在もactiveな出品(最新の在庫数・価格で更新する)
  items: InventoryListingInput[]
  // 終了済み・売却済み・存在しない出品(在庫一覧から除外する)
  endedItemIds: string[]
  // ユーザー報告(2026-10-08): 売却済みの商品が1件も記録されていなかった。
  // 終了を検知したときに ListingStatus と QuantitySold を捨てていたため、
  // 売却/取り下げの判定が「前回同期時点の古い在庫数」に頼っていた。
  // 1個だけの出品が売れた場合、最後の記録は在庫1・売却0なので、必ず
  // 「取り下げ」と誤判定される。終了時点の実際の値を持ち帰る。
  endedListings: EndedListingInfo[]
  // 合計時間の上限に達し、最後まで照会できなかった。
  //
  // 本番で確認した不具合(2026-11-01): miyabi-24 は #328 で一覧取得をやめて
  // 個別照会に切り替わったが、618件を60秒で引き切れずに時間切れとなり、
  // 例外が同期全体を落としていた。取得できていた分まで捨てられ、実行記録も
  // 残らなかった(result_summary が空のまま failed)。
  // 一覧取得と同じく、取れたところまでで返して続きは次回に回す。
  truncated?: boolean
  // eBayが出品単位のエラーを返して照会できなかったItemID(終了扱いにはしない)
  failedItemIds?: string[]
}

// 照会した全件がエラーで、これ以上の件数あるときは、出品ではなくアカウント側
// (トークン失効など)の問題とみなして失敗にする。
const ALL_FAILED_THROW_MIN = 5

export interface EndedListingInfo {
  ebayItemId: string
  // eBayが返した終了時の売却数(取得できなかった場合はnull)
  quantitySold: number | null
  listingStatus: string | null
  endTime: string | null
}

export type GetItemParseResult = InventoryListingInput | EndedListingInfo | 'not_found'

export function isEndedListingInfo(value: GetItemParseResult): value is EndedListingInfo {
  return value !== 'not_found' && 'listingStatus' in value && !('title' in value)
}

export function parseGetItemResponse(xml: string, itemId: string): GetItemParseResult {
  const getTag = (src: string, tag: string): string => {
    const m = src.match(new RegExp(`<${tag}[^>]*>([\\s\\S]*?)<\\/${tag}>`, 'i'))
    return m ? m[1].trim() : ''
  }

  const ack = getTag(xml, 'Ack')
  if (ack === 'Failure') {
    const code = getTag(xml, 'ErrorCode')
    if (GET_ITEM_NOT_FOUND_ERROR_CODES.has(code)) return 'not_found'
    const errMsg = getTag(xml, 'LongMessage') || getTag(xml, 'ShortMessage')
    if (GET_ITEM_CALL_LIMIT_ERROR_CODES.has(code) || isCallLimitMessage(errMsg)) {
      throw new EbayCallLimitError(
        'eBayの呼び出し回数の上限に達しました（同期を短時間に繰り返すと発生します）。'
        + '時間をおいてから、または翌日の自動実行をお待ちください。',
      )
    }
    throw new Error(`eBay GetItem error (${itemId}): ${errMsg || `code ${code}`}`)
  }

  const itemBlock = xml.match(/<Item>[\s\S]*?<\/Item>/i)?.[0] ?? ''
  if (!itemBlock) return 'not_found'

  const sellingStatus = itemBlock.match(/<SellingStatus>[\s\S]*?<\/SellingStatus>/i)?.[0] ?? ''
  const listingDetails = itemBlock.match(/<ListingDetails>[\s\S]*?<\/ListingDetails>/i)?.[0] ?? ''
  const pictureDetails = itemBlock.match(/<PictureDetails>[\s\S]*?<\/PictureDetails>/i)?.[0] ?? ''

  const listingStatus = getTag(sellingStatus, 'ListingStatus')
  if (listingStatus && listingStatus !== 'Active') {
    const endedSold = parseFloat(getTag(sellingStatus, 'QuantitySold'))
    return {
      ebayItemId: getTag(itemBlock, 'ItemID') || itemId,
      quantitySold: isFinite(endedSold) ? Math.round(endedSold) : null,
      listingStatus,
      endTime: getTag(listingDetails, 'EndTime') || null,
    }
  }

  const currencyOf = (src: string, tag: string): string => {
    const m = src.match(new RegExp(`<${tag}[^>]*currencyID="([^"]+)"`, 'i'))
    return m ? m[1].trim() : ''
  }
  const currency = currencyOf(sellingStatus, 'CurrentPrice') || getTag(itemBlock, 'Currency')
  const site = resolveListingSite(getTag(itemBlock, 'Site'), currency)

  const parseNum = (s: string): number | null => {
    const n = parseFloat(s)
    return isFinite(n) ? n : null
  }
  // GetItemのQuantityは出品時の総数で、残数は QuantitySold を引いて求める
  // (CSV取込の「Available quantity」やActiveListの残数と同じ意味に揃える)。
  const totalQty = parseNum(getTag(itemBlock, 'Quantity'))
  const soldQty = parseNum(getTag(sellingStatus, 'QuantitySold')) ?? 0
  const available = totalQty != null ? Math.max(0, Math.round(totalQty - soldQty)) : null

  return {
    ebayItemId: getTag(itemBlock, 'ItemID') || itemId,
    customLabel: getTag(itemBlock, 'SKU') || null,
    title: getTag(itemBlock, 'Title'),
    imageUrl: getTag(pictureDetails, 'PictureURL') || null,
    currentPrice: parseNum(getTag(sellingStatus, 'CurrentPrice')),
    quantity: available,
    quantitySold: Math.round(soldQty),
    listingStatus: listingStatus || 'Active',
    startTime: getTag(listingDetails, 'StartTime') || null,
    endTime: getTag(listingDetails, 'EndTime') || null,
    siteId: site?.siteId ?? null,
    currency: site?.currency ?? (currency || null),
  }
}

async function fetchItemById(
  accessToken: string,
  itemId: string,
  timeoutMs: number,
  totalSignal?: AbortSignal,
): Promise<GetItemParseResult> {
  const xml = `<?xml version="1.0" encoding="utf-8"?>
<GetItemRequest xmlns="urn:ebay:apis:eBLBaseComponents">
  <ItemID>${itemId}</ItemID>
  <DetailLevel>ReturnAll</DetailLevel>
  <OutputSelector>Item.ItemID</OutputSelector>
  <OutputSelector>Item.Title</OutputSelector>
  <OutputSelector>Item.SKU</OutputSelector>
  <OutputSelector>Item.Quantity</OutputSelector>
  <OutputSelector>Item.SellingStatus</OutputSelector>
  <OutputSelector>Item.ListingDetails</OutputSelector>
  <OutputSelector>Item.PictureDetails</OutputSelector>
  <OutputSelector>Item.Site</OutputSelector>
  <OutputSelector>Item.Currency</OutputSelector>
</GetItemRequest>`

  const controller = new AbortController()
  let timedOut = false
  const timeout = setTimeout(() => { timedOut = true; controller.abort() }, timeoutMs)
  const abortForTotal = () => controller.abort(totalSignal?.reason)
  totalSignal?.addEventListener('abort', abortForTotal, { once: true })

  try {
    recordEbayCall('GetItem')
    const res = await fetch(EBAY_TRADING_API_URL, {
      method: 'POST',
      headers: {
        'Content-Type': 'text/xml',
        'X-EBAY-API-COMPATIBILITY-LEVEL': '967',
        'X-EBAY-API-CALL-NAME': 'GetItem',
        'X-EBAY-API-IAF-TOKEN': accessToken,
        'X-EBAY-API-SITEID': '0',
      },
      body: xml,
      signal: controller.signal,
    })
    if (!res.ok) throw new Error(`eBay API HTTP error: ${res.status}`)
    return parseGetItemResponse(await res.text(), itemId)
  } catch (error) {
    if (totalSignal?.aborted) {
      throw totalSignal.reason instanceof Error ? totalSignal.reason : new Error('eBay inventory sync timeout')
    }
    if (timedOut) throw new Error(`eBay API timeout: item ${itemId} exceeded ${timeoutMs}ms`)
    throw error
  } finally {
    clearTimeout(timeout)
    totalSignal?.removeEventListener('abort', abortForTotal)
  }
}

/**
 * 指定したItemIDの出品情報をGetItemで個別に取得する。
 * 終了済み・存在しないIDは endedItemIds に振り分け、同期全体は止めない。
 */
export async function fetchListingsByItemIds(
  tokens: EbayTokenSet,
  itemIds: string[],
  options: EbayInventoryFetchOptions = {},
): Promise<KnownListingFetchResult> {
  const uniqueIds = Array.from(new Set(itemIds.map((id) => id.trim()).filter(Boolean)))
  const items: InventoryListingInput[] = []
  const endedItemIds: string[] = []
  const endedListings: EndedListingInfo[] = []
  if (uniqueIds.length === 0) return { items, endedItemIds, endedListings }

  const itemTimeoutMs = options.pageTimeoutMs ?? DEFAULT_PAGE_TIMEOUT_MS
  const totalTimeoutMs = options.totalTimeoutMs ?? DEFAULT_TOTAL_TIMEOUT_MS
  const concurrency = Math.max(1, Math.floor(options.concurrency ?? DEFAULT_GET_ITEM_CONCURRENCY))
  const startedAt = Date.now()
  const totalController = new AbortController()
  const abortForCaller = () => totalController.abort(options.signal?.reason)
  options.signal?.addEventListener('abort', abortForCaller, { once: true })
  const totalTimeout = setTimeout(() => {
    totalController.abort(new Error(`eBay inventory sync timeout: exceeded ${totalTimeoutMs}ms`))
  }, totalTimeoutMs)

  const remainingMs = () => {
    const remaining = totalTimeoutMs - (Date.now() - startedAt)
    if (remaining <= 0) throw new Error(`eBay inventory sync timeout: exceeded ${totalTimeoutMs}ms`)
    return remaining
  }

  const fetchWithRetry = async (itemId: string) => {
    for (let attempt = 1; attempt <= 2; attempt++) {
      try {
        return await fetchItemById(tokens.accessToken, itemId, Math.min(itemTimeoutMs, remainingMs()), totalController.signal)
      } catch (error) {
        const isItemTimeout = error instanceof Error && error.message.startsWith(`eBay API timeout: item ${itemId} `)
        if (!isItemTimeout || attempt === 2 || totalController.signal.aborted) throw error
      }
    }
    throw new Error(`eBay API timeout: item ${itemId}`)
  }

  // 合計時間の上限に達したことを示すエラー。1件ごとの失敗とは区別する。
  const isTotalTimeout = (error: unknown): boolean =>
    error instanceof Error && error.message.startsWith('eBay inventory sync timeout')

  try {
    if (options.signal?.aborted) abortForCaller()
    let next = 0
    let timedOut = false
    const itemErrors: Array<{ itemId: string; error: Error }> = []
    // 結果の順序を照会順に揃えるため、indexで受ける
    const results: Array<GetItemParseResult> = []
    await Promise.all(Array.from({ length: Math.min(concurrency, uniqueIds.length) }, async () => {
      while (next < uniqueIds.length) {
        const index = next++
        try {
          results[index] = await fetchWithRetry(uniqueIds[index])
        } catch (error) {
          // 時間切れは取れたところまでで返す(捨てると1件も進まない)。
          // 呼び出し上限など他の失敗は、これまでどおり呼び出し側へ返す。
          // 本番で確認した不具合(2026-12-12): ポリシー違反で非表示の出品1件の
          // エラーが、セラーの同期全体を失敗させ続けた。出品単位のエラーは
          // その1件だけ飛ばす。
          if (error instanceof Error && error.message.startsWith('eBay GetItem error (')) {
            console.warn('[ebay-inventory] skip item:', error.message)
            itemErrors.push({ itemId: uniqueIds[index], error })
            continue
          }
          if (!isTotalTimeout(error)) throw error
          timedOut = true
          next = uniqueIds.length
          return
        }
      }
    }))
    if (itemErrors.length >= ALL_FAILED_THROW_MIN && results.every(result => result === undefined)) {
      throw itemErrors[0].error
    }
    uniqueIds.forEach((id, index) => {
      const result = results[index]
      // 時間切れで照会まで届かなかったItemID。終了扱いにすると、生きている
      // 出品を在庫一覧から消してしまう。
      if (result === undefined) return
      if (result === 'not_found') {
        endedItemIds.push(id)
        // 存在しないIDは終了理由が分からない
        endedListings.push({ ebayItemId: id, quantitySold: null, listingStatus: null, endTime: null })
      } else if (isEndedListingInfo(result)) {
        endedItemIds.push(id)
        endedListings.push(result)
      }
      else if (result) items.push(result)
    })
    return {
      items, endedItemIds, endedListings, truncated: timedOut,
      ...(itemErrors.length > 0 ? { failedItemIds: itemErrors.map(e => e.itemId) } : {}),
    }
  } catch (error) {
    if (!totalController.signal.aborted) totalController.abort(error)
    throw error
  } finally {
    clearTimeout(totalTimeout)
    options.signal?.removeEventListener('abort', abortForCaller)
  }
}

// ---------------------------------------------------------------------------
// 出品開始日時で絞った新規出品の発見(GetSellerList)
//
// ユーザー要望・実データで確認した不具合: CSVでeBayに出品した11件が、同期の
// 「新しい順400件」の走査に含まれず下書きのまま残った(他ツールの出品が
// 多く押し出される)。GetSellerListはStartTimeFrom/Toで「この期間に出品
// されたもの」だけを全件取得できるため、前回走査した時刻以降の出品を
// 漏れなく確認できる(1ページ200件、期間は最大120日)。
// ---------------------------------------------------------------------------

export const SELLER_LIST_MAX_RANGE_MS = 119 * 24 * 60 * 60 * 1000

/** SKUはユーザーが決めた文字列なので、XMLに入れる前に最低限のエスケープをする */
function escapeXml(value: string): string {
  return value
    .replace(/&/g, '&amp;')
    .replace(/</g, '&lt;')
    .replace(/>/g, '&gt;')
    .replace(/"/g, '&quot;')
    .replace(/'/g, '&apos;')
}

// 1回のGetSellerListに載せるSKUの数。多いほど呼び出し回数は減るが、
// リクエストが大きくなりすぎると弾かれるため控えめにする。
export const SELLER_LIST_SKU_BATCH = 40

export interface SellerListPageResult {
  items: InventoryListingInput[]
  totalPages: number
}

export async function fetchSellerListPage(
  tokens: EbayTokenSet,
  range: { from: Date; to: Date },
  page: number,
  // ユーザー要望(2026-09-26): UK/AUにも出品する。GetSellerListはサイト単位の
  // 文脈で返るため、出品したサイトのSiteIDで呼ばないと発見できない。
  options: {
    timeoutMs?: number
    signal?: AbortSignal
    siteId?: string | null
    // ユーザー要望(2026-11-15): CSVで出品した商品を、期間の総当たりではなく
    // CustomLabel(SKU)で名指しして取り込む。akebono-32 は他ツールの出品が
    // 30万件あり、期間走査では毎回時間切れで到達できなかった。
    // GetSellerList は SKUArray でSKUを指定でき、一致した出品だけが返る。
    skus?: string[]
  } = {},
): Promise<SellerListPageResult> {
  if (!Number.isInteger(page) || page < 1) throw new Error(`Invalid eBay seller list page: ${page}`)
  if (range.to.getTime() - range.from.getTime() > SELLER_LIST_MAX_RANGE_MS) {
    throw new Error('eBay GetSellerList: time range exceeds 120 days')
  }
  const outputSelectors = OUTPUT_SELECTORS
    .map((field) => `  <OutputSelector>${field}</OutputSelector>`)
    .join('\n')
  // 本番で確認した不具合(2026-09-26): akebono-32(UK/AU)の走査が
  // 「seller list page 1 exceeded 10000ms」で毎回タイムアウトし、UKに出品した
  // 127件が在庫管理に入らなかった。商品との紐付けにSKUが必要なため
  // DetailLevel=ReturnAll は維持しつつ、1ページの件数を減らして応答を軽くし、
  // タイムアウトも30秒に伸ばす。
  // SKU指定時も期間指定は必須(eBayの仕様)。一致する出品だけが返るので、
  // 他ツールの出品でページが埋まることがない。
  const skuArray = (options.skus ?? []).length > 0
    ? `  <SKUArray>\n${(options.skus ?? []).map((sku) => `    <SKU>${escapeXml(sku)}</SKU>`).join('\n')}\n  </SKUArray>\n`
    : ''
  const xml = `<?xml version="1.0" encoding="utf-8"?>
<GetSellerListRequest xmlns="urn:ebay:apis:eBLBaseComponents">
  <StartTimeFrom>${range.from.toISOString()}</StartTimeFrom>
  <StartTimeTo>${range.to.toISOString()}</StartTimeTo>
  <Pagination>
    <EntriesPerPage>${SELLER_LIST_PAGE_SIZE}</EntriesPerPage>
    <PageNumber>${page}</PageNumber>
  </Pagination>
${skuArray}  <DetailLevel>ReturnAll</DetailLevel>
${outputSelectors}
</GetSellerListRequest>`

  const timeoutMs = options.timeoutMs ?? SELLER_LIST_PAGE_TIMEOUT_MS
  const controller = new AbortController()
  let timedOut = false
  const timeout = setTimeout(() => { timedOut = true; controller.abort() }, timeoutMs)
  const abortForCaller = () => controller.abort(options.signal?.reason)
  options.signal?.addEventListener('abort', abortForCaller, { once: true })

  try {
    recordEbayCall('GetSellerList')
    const res = await fetch(EBAY_TRADING_API_URL, {
      method: 'POST',
      headers: {
        'Content-Type': 'text/xml',
        'X-EBAY-API-COMPATIBILITY-LEVEL': '967',
        'X-EBAY-API-CALL-NAME': 'GetSellerList',
        'X-EBAY-API-IAF-TOKEN': tokens.accessToken,
        'X-EBAY-API-SITEID': tradingSiteIdFor(options.siteId),
      },
      body: xml,
      signal: controller.signal,
    })
    if (!res.ok) throw new Error(`eBay API HTTP error: ${res.status}`)
    const parsed = parseGetMyeBaySellingResponse(await res.text())
    return { items: parsed.items, totalPages: parsed.totalPages }
  } catch (error) {
    if (options.signal?.aborted) {
      throw options.signal.reason instanceof Error ? options.signal.reason : new Error('eBay inventory sync timeout')
    }
    if (timedOut) throw new Error(`eBay API timeout: seller list page ${page} exceeded ${timeoutMs}ms`)
    throw error
  } finally {
    clearTimeout(timeout)
    options.signal?.removeEventListener('abort', abortForCaller)
  }
}

export interface SellerListScanResult {
  items: InventoryListingInput[]
  // 全ページを読み切れなかった(時間切れ)
  truncated: boolean
  pagesFetched: number
  totalPages: number
}

/**
 * 期間内に出品開始されたものを1ページ目から順に読み、時間切れなら truncated=true で返す。
 */
export async function scanSellerListByStartTime(
  tokens: EbayTokenSet,
  range: { from: Date; to: Date },
  options: { timeBudgetMs: number; pageTimeoutMs?: number; signal?: AbortSignal; maxPages?: number; siteId?: string | null },
): Promise<SellerListScanResult> {
  const startedAt = Date.now()
  const items: InventoryListingInput[] = []
  const maxPages = options.maxPages ?? MAX_PAGES
  let totalPages = 1
  let page = 1
  for (; page <= totalPages && page <= maxPages; page++) {
    const remaining = options.timeBudgetMs - (Date.now() - startedAt)
    // 本番で確認した不具合(2026-09-27): 残り時間が1.3秒しかない状態でリクエスト
    // を出して「page 5 exceeded 1294ms」で失敗し、走査全体が中断していた。
    // 1ページ読み切れない残り時間なら、失敗させず truncated で打ち切る。
    if (remaining <= SELLER_LIST_MIN_PAGE_MS) break
    const result = await fetchSellerListPage(tokens, range, page, {
      timeoutMs: Math.min(options.pageTimeoutMs ?? SELLER_LIST_PAGE_TIMEOUT_MS, remaining),
      signal: options.signal,
      siteId: options.siteId,
    })
    items.push(...result.items)
    totalPages = Math.max(1, result.totalPages)
  }
  const pagesFetched = page - 1
  return { items, truncated: pagesFetched < totalPages, pagesFetched, totalPages }
}

/**
 * CustomLabel(SKU)を名指しして出品を取り込む。
 *
 * ユーザー要望(2026-11-15): CSV出品した809件が在庫管理に入らず、取り込みに
 * Active listingsレポートのアップロードが必要だった。原因は期間走査が
 * akebono-32 の他ツール出品(約30万件)で毎回時間切れになること。
 * SKUで絞れば一致した出品だけが返るので、件数に関係なく取り込める。
 *
 * eBayの仕様上、SKU指定でも期間(最大120日)の指定が必要なため、呼び出し側が
 * 期間を渡す。見つからなかったSKUは呼び出し側で次の期間を試せるように返す。
 */
export async function scanSellerListBySkus(
  tokens: EbayTokenSet,
  skus: string[],
  range: { from: Date; to: Date },
  options: {
    timeBudgetMs: number
    pageTimeoutMs?: number
    signal?: AbortSignal
    siteId?: string | null
    batchSize?: number
  },
): Promise<{ items: InventoryListingInput[]; skusQueried: string[]; truncated: boolean; calls: number }> {
  const startedAt = Date.now()
  const batchSize = options.batchSize ?? SELLER_LIST_SKU_BATCH
  const items: InventoryListingInput[] = []
  const skusQueried: string[] = []
  let truncated = false
  let calls = 0

  for (let index = 0; index < skus.length; index += batchSize) {
    const remaining = options.timeBudgetMs - (Date.now() - startedAt)
    // 1回分も読めない残り時間なら、失敗させずに打ち切る(次回の同期で続きを読む)
    if (remaining <= SELLER_LIST_MIN_PAGE_MS) { truncated = true; break }
    const batch = skus.slice(index, index + batchSize)
    let page = 1
    let totalPages = 1
    for (; page <= totalPages && page <= MAX_PAGES; page++) {
      const pageRemaining = options.timeBudgetMs - (Date.now() - startedAt)
      if (pageRemaining <= SELLER_LIST_MIN_PAGE_MS) { truncated = true; break }
      calls += 1
      const result = await fetchSellerListPage(tokens, range, page, {
        timeoutMs: Math.min(options.pageTimeoutMs ?? SELLER_LIST_PAGE_TIMEOUT_MS, pageRemaining),
        signal: options.signal,
        siteId: options.siteId,
        skus: batch,
      })
      items.push(...result.items)
      totalPages = Math.max(1, result.totalPages)
    }
    skusQueried.push(...batch)
    if (truncated) break
  }

  return { items, skusQueried, truncated, calls }
}
