import { scrapeUrl } from '@/lib/scrapers'
import { extractBrandsSafely, generateDescriptionsSafely, translateDescriptionsWithFailures, translateTitlesWithFailures } from '@/lib/translate'
import { checkTranslatedDescription } from '@/lib/description-translation'
import { fetchUsdJpyRate } from '@/lib/exchange-rate'
import { adjustedJpyRate, loadPricingModel } from '@/lib/inventory-pricing'
import { calcProfit, DEFAULT_AUTO_PRICING, validateProfitParams } from '@/lib/pricing'
import { matchesVeroBrandInTitle } from '@/lib/product-exclusion'
import { buildExtractionName } from '@/lib/extraction-name'
import { buildExtractionMemo, yahooCategoryLabel } from '@/lib/extraction-memo'
import { fetchMercariCategoryLabel } from '@/lib/mercari-category-label'

interface AutoPricingSetting {
  profit_rate?: number | string | null
  ebay_fee_rate?: number | string | null
  shipping_cost_jpy?: number | string | null
  fixed_cost_usd?: number | string | null
}

function settingNumber(value: number | string | null | undefined, fallback: number): number {
  if (value === null || value === undefined || value === '') return fallback
  const parsed = Number(value)
  return Number.isFinite(parsed) ? parsed : fallback
}

export function calculateAutomaticEbayPrice(
  purchasePriceJpy: number | null,
  jpyPerUsd: number | null,
  setting?: AutoPricingSetting | null,
): number | null {
  if (purchasePriceJpy === null || purchasePriceJpy <= 0 || jpyPerUsd === null) return null

  const ebayFeeRate = settingNumber(setting?.ebay_fee_rate, DEFAULT_AUTO_PRICING.ebayFeeRate)
  const targetProfitRate = settingNumber(setting?.profit_rate, DEFAULT_AUTO_PRICING.profitRate)
  const shippingCostJpy = settingNumber(setting?.shipping_cost_jpy, DEFAULT_AUTO_PRICING.shippingCostJpy)
  const fixedCostUsd = settingNumber(setting?.fixed_cost_usd, DEFAULT_AUTO_PRICING.fixedCostUsd)
  const params = {
    purchasePriceJpy,
    jpyPerUsd,
    ebayFeeRate,
    targetProfitRate,
    shippingUsd: shippingCostJpy / jpyPerUsd,
    fixedCostUsd,
  }
  if (validateProfitParams(params)) return null
  return calcProfit(params).salePriceUsd
}

export type ExtractionRunResult =
  // 分割実行(Amazon)では、チャンクごとの除外内訳を呼び出し側で足し合わせる
  | { status: 'completed'; exclusionSummary: Record<string, unknown>; savedCount: number }
  | { status: 'excluded' }
  | { status: 'failed'; errorMessage: string }

export interface RunScrapeOptions {
  // ユーザー要望(2026-10-12): Amazon.co.jpを仕入先にする。AmazonはSP-APIで
  // 取るため、URLからスクレイピングする経路を通らない。取得済みの商品を
  // 直接渡せるようにして、以降(翻訳・価格計算・除外・重複判定)は
  // 既存の仕入先とまったく同じ処理に合流させる。
  presetProducts?: Awaited<ReturnType<typeof scrapeUrl>>
  // 仕入先ごとの追加の内訳。Amazonでは「新品の出品が無い」「FBAが無い」
  // 「価格を取得できなかった」など、抽出パイプラインに入る前に落ちた分を
  // ここで渡して除外詳細に残す(渡さなければ従来どおり)。
  extraExclusionSummary?: Record<string, unknown>

  // この時刻(epoch ms)までに必ず完了させる。実行環境の上限(Vercel Hobbyは
  // 300秒)で強制終了されると catch も走らず、商品0件のまま「処理中」で
  // 残ってしまうため、呼び出し側が上限より手前の時刻を渡す。
  deadlineAt?: number

  // ユーザー要望(2026-10-14): Amazon抽出の300件上限を上げる。1回の実行時間
  // (Vercel Hobbyは300秒)には収まらないため、ASINを分割して複数回の実行で
  // 1つの抽出を仕上げる。最後のチャンク以外は「完了」にせず、抽出回数も
  // 数えない(1つの抽出につき1回だけ数える)。
  finalize?: boolean
  // 進捗を 0-100 ではなく、この範囲に割り当てる(チャンクをまたいで
  // 進捗バーが戻らないようにする)
  progressRange?: { from: number; to: number }
  // これまでのチャンクの除外内訳。最後のチャンクでまとめて書き込む
  previousExclusionSummary?: Record<string, unknown>

  // ユーザー要望(2026-11-15): カメラの抽出では Canon / Nikon を通したい。
  // 危険単語はユーザーごとの一覧(4,164語)で全抽出に一律適用されるため、
  // カメラでは389件中136件が除外されていた。この2語はVeROの対象ではない。
  // 一覧そのものを触らず、この抽出だけ除外しない単語を指定できるようにする。
  // 画面からの「Canon, Nikon」のような入力もそのまま受け取れるようにする
  dangerWordExceptions?: string[] | string

  // ユーザー要望(2026-11-15): 例外を1語ずつ挙げるのが現実的でない抽出
  // (カメラでは190件中132件がブランド名で落ちた)のために、この抽出だけ
  // 危険単語の除外そのものを止める。一覧も一括編集設定も変更しない。
  dangerWordExcludeDisabled?: boolean
}

/** 危険単語の例外。前後の空白を落とし、小文字で比較できる形にそろえる */
export function normalizeDangerWordExceptions(value: unknown): string[] {
  // 本番で確認した不具合(2026-11-15): 「canon nikon」とスペース区切りで
  // 入力したところ、丸ごと1語として扱われ、どの危険単語にも一致せず
  // 例外が効いていなかった。区切りは空白・カンマ・読点・改行のいずれでもよい
  // ことにする(危険単語に空白を含む語は無いため、空白で切って困らない)。
  const raw = Array.isArray(value)
    ? value
    : typeof value === 'string' ? value.split(/[\s,、]+/) : []
  const words = raw
    .map((word) => String(word).trim().toLowerCase())
    .filter((word) => word !== '')
  return Array.from(new Set(words))
}

// 重複チェック・商品のinsert・完了記録のために残しておく時間。
// AI処理はこの分を残して打ち切る。
const FINALIZE_RESERVE_MS = 25_000
// ページ取得(スクレイピング)に使える割合。これを超えたら残りのAI処理を
// 諦めてでも、取得済みの商品を保存して完了させる。
const SCRAPE_BUDGET_RATE = 0.6

/**
 * 分割実行(Amazon)で、チャンクごとの除外内訳を足し合わせる。
 * 数は合計し、真偽値はどれかが true なら true、配列(落ちたASIN等)は連結する。
 */
export function mergeExclusionSummaries(
  previous: Record<string, unknown> | undefined,
  current: Record<string, unknown>,
): Record<string, unknown> {
  if (!previous) return current
  const merged: Record<string, unknown> = { ...previous }
  for (const [key, value] of Object.entries(current)) {
    const before = merged[key]
    if (typeof value === 'number' && typeof before === 'number') merged[key] = before + value
    else if (typeof value === 'boolean' && typeof before === 'boolean') merged[key] = before || value
    else if (Array.isArray(value) && Array.isArray(before)) merged[key] = [...before, ...value]
    else merged[key] = value
  }
  return merged
}

/**
 * 抽出時点の情報だけでは足りず、商品ページからの補完が要るか。
 *
 * 説明文が無い、または写真が1枚しか無いものは検索結果の情報しか持っていない。
 * サイトごとに決め打ちすると、新しい仕入先を足したときに同じ取りこぼしが起きる。
 */
export function needsDetailEnrichment(
  scraped: { description?: string | null; images?: string[] | null },
): boolean {
  if (!scraped.description?.trim()) return true
  return (scraped.images?.length ?? 0) <= 1
}

export async function runScrape(
  userId: string,
  extractionId: string,
  url: string,
  bulkEditSettingId: string | null,
  // eslint-disable-next-line @typescript-eslint/no-explicit-any
  supabase: any,
  options: RunScrapeOptions = {},
): Promise<ExtractionRunResult> {
  const startedAt = Date.now()
  const deadlineAt = options.deadlineAt ?? null
  // AI処理を打ち切る時刻。期限が渡されていなければ打ち切らない(従来動作)。
  const aiDeadlineAt = deadlineAt === null ? null : deadlineAt - FINALIZE_RESERVE_MS
  // 時間切れでAI処理を省略した段数(ユーザーに知らせるため記録する)
  let aiTimeLimited = false
  const giveUpAi = (): boolean => {
    if (aiDeadlineAt === null) return false
    if (Date.now() < aiDeadlineAt) return false
    aiTimeLimited = true
    return true
  }
  const aiBatchOptions = { giveUp: giveUpAi }
  // ページ取得だけで時間を使い切らないようにする(メルカリShops商品は
  // 1件ごとにヘッドレスブラウザを起動するため特に遅い)。
  const scrapeDeadlineAt = deadlineAt === null
    ? null
    : startedAt + Math.max(30_000, (deadlineAt - startedAt) * SCRAPE_BUDGET_RATE)

  // AI処理の段ごとに進捗を進める。90%で止まったまま何分も動かないと
  // 「固まった」と見えるため。
  const progressRange = options.progressRange ?? null
  const setProgress = async (pct: number): Promise<void> => {
    // 分割実行では、このチャンクの進捗を全体の一部に割り当てる
    const mapped = progressRange
      ? Math.round(progressRange.from + (pct / 100) * (progressRange.to - progressRange.from))
      : pct
    const { error } = await supabase.from('extractions').update({ progress: mapped }).eq('id', extractionId)
    if (error) console.warn('[extract] progress update failed:', error.message)
  }

  try {
    const limit = 600

    // 抽出設定を取得
    const [{ data: dangerSellers }, { data: dangerWords }, { data: veroBrandRows }, { data: replaceWords }, { data: extractionSettings }, { data: spotWordRows }, { data: rawBulkEditSetting }, { data: bulkDangerSellerRows }] = await Promise.all([
      supabase.from('danger_sellers').select('seller_url').eq('user_id', userId),
      supabase.from('danger_words').select('word').eq('user_id', userId),
      supabase.from('vero_brands').select('brand').eq('user_id', userId),
      supabase.from('replace_words').select('before_word, after_word').eq('user_id', userId),
      supabase.from('extraction_settings').select('*').eq('user_id', userId).single(),
      supabase.from('spot_words').select('word').eq('user_id', userId),
      bulkEditSettingId
        ? supabase.from('bulk_edit_settings').select('*').eq('id', bulkEditSettingId).single()
        : Promise.resolve({ data: null }),
      bulkEditSettingId
        ? supabase.from('bulk_edit_danger_sellers').select('seller_url').eq('bulk_edit_setting_id', bulkEditSettingId)
        : Promise.resolve({ data: [] }),
    ])

    // 重複判定を出品セラーごとに行うため、この抽出の出品セラーを取得する。
    const { data: extractionRow } = await supabase
      .from('extractions')
      .select('seller_account_id, name, memo')
      .eq('id', extractionId)
      .single()
    const sellerAccountId: string | null = extractionRow?.seller_account_id ?? null
    const existingName: string = (extractionRow?.name as string | null) ?? ''
    const existingMemo: string = (extractionRow?.memo as string | null) ?? ''

    // 「最初に接続したセラー」かどうか(在庫管理の ownsUnassignedProducts と
    // 同じ規約)。出品セラーが設定されていない抽出は従来どおり全商品と比較する。
    let ownsUnassignedProducts = sellerAccountId === null
    if (sellerAccountId !== null) {
      const { data: sellerRows } = await supabase
        .from('seller_accounts')
        .select('id, ebay_connected_at')
        .eq('user_id', userId)
      const firstConnected = ((sellerRows ?? []) as Array<{ id: string; ebay_connected_at: string | null }>)
        .filter((row) => !!row.ebay_connected_at)
        .sort((a, b) => String(a.ebay_connected_at).localeCompare(String(b.ebay_connected_at)))[0]
      ownsUnassignedProducts = firstConnected?.id === sellerAccountId
    }

    // ユーザー要望: 一括編集設定「全体」のON/OFFを切り替えられるように
    // したい(個々の除外項目とは別のマスタースイッチ)。無効化された
    // プロファイルが選択されていても、選択されていない場合と同じ挙動
    // (デフォルト値・グローバル抽出設定)にフォールバックする。
    const bulkEditSetting = rawBulkEditSetting?.is_enabled === false ? null : rawBulkEditSetting

    // ユーザー要望: 除外条件(Vero/危険セラー/危険単語/価格範囲/評価数/
    // 最終更新/発送日数)は、公式ツールのように一括編集設定(プロファイル)
    // ごとに個別に有効・無効を切り替えられるようにしたい。一括編集設定が
    // 指定されている場合はプロファイル側の有効・無効/閾値を使い、指定が
    // 無い抽出(bulkEditSettingIdがnull)では従来通りグローバルな抽出設定
    // (extraction_settings)を使う(常時有効だったVero/危険セラー/危険単語
    // の挙動を変えないため)。
    const veroEnabled: boolean = bulkEditSetting?.vero_exclude_enabled ?? true
    const dangerSellerEnabled: boolean = bulkEditSetting?.danger_seller_exclude_enabled ?? true
    // 「除外しない」を選んだ抽出では、一括編集設定が有効でも危険単語を使わない
    const dangerWordEnabled: boolean =
      (bulkEditSetting?.danger_word_exclude_enabled ?? true) && options.dangerWordExcludeDisabled !== true

    // HTMLテンプレートは抽出時ではなく出力時(CSV/API出品/説明文の差し替え)に
    // 適用する(listingDescription + renderDescriptionTemplate)。抽出時に適用
    // すると ebay_description にHTMLが混ざり、出力時のエスケープでタグが
    // 文字として表示されてしまうため。

    // 危険セラーチェック: 抽出URLが危険セラーと一致する場合はスキップ
    const sellerUrls: string[] = (dangerSellers ?? []).map((s: { seller_url: string }) =>
      s.seller_url.split('?')[0].trim().replace(/\/+$/, ''),
    )
    const normalizedUrl = url.split('?')[0].trim().replace(/\/+$/, '')
    if (sellerUrls.some((s) => normalizedUrl.startsWith(s))) {
      await supabase
        .from('extractions')
        .update({ status: 'excluded', progress: 0, extracted_at: new Date().toISOString() })
        .eq('id', extractionId)
      return { status: 'excluded' }
    }

    const scrapedList = options.presetProducts ?? await scrapeUrl(url, {
      limit,
      // 危険セラーが1件も登録されていなければ、出品者URL取得のための
      // 追加コスト(ラクマ等、検索結果に出品者情報がないサイトでは商品
      // ごとの個別ページアクセスが必要)を払わない。
      fetchSellerInfo: sellerUrls.length > 0,
      // ユーザー要望: ヤフオク検索時にYahoo!フリマも合わせて取得する(抽出設定でON/OFF)
      includeYahooFlea: extractionSettings?.yahoo_auction_include_flea ?? true,
      shouldStop: scrapeDeadlineAt === null ? undefined : () => Date.now() >= scrapeDeadlineAt,
      onPage: async (fetched, total) => {
        const pct = Math.min(Math.round((fetched / total) * 90), 90)
        await supabase
          .from('extractions')
          .update({ progress: pct })
          .eq('id', extractionId)
      },
    })

    // 除外詳細(公式ツールの「抽出結果確認」に相当する内訳)を段階ごとに記録する。
    const detailFetchCount = scrapedList.length

    // 売り切れ除外: スクレイパーが在庫状況を取得できるサイト(現状Mercari)
    // のみ対象。取得できないサイトはavailabilityが未設定('unknown'扱い)
    // となり、判定せず素通りする(誤って除外しないための安全側の設計)。
    const soldOutFilteredList = scrapedList.filter(
      (scraped: { availability?: string }) => scraped.availability !== 'sold_out',
    )
    const soldOutExcluded = scrapedList.length - soldOutFilteredList.length

    // 画像が1枚もない除外: eBay出品時に画像必須のため、画像0枚の商品は
    // そもそも出品できず抽出結果に残す意味がない。
    const noImageFilteredList = soldOutFilteredList.filter(
      (scraped: { images: string[] }) => scraped.images && scraped.images.length > 0,
    )
    const noImageExcluded = soldOutFilteredList.length - noImageFilteredList.length

    // 販売価格が取得できない除外: 価格が無いと利益計算・eBay出品価格を
    // 設定できないため除外する。
    const noPriceFilteredList = noImageFilteredList.filter(
      (scraped: { price: number | null }) => scraped.price !== null && scraped.price !== undefined,
    )
    const noPriceExcluded = noImageFilteredList.length - noPriceFilteredList.length

    // オークション除外
    //
    // ユーザー要望(2026-11-15): メルカリのオークション商品が抽出に混ざって
    // いた。オークションは即決で仕入れられず、入札で値が上がるため、eBayで
    // 売れても赤字・仕入れ不能になりうる(2026-10-20に実際に発生: 仕入
    // ¥39,500に対しeBay売上は約$176)。抽出の時点で落とす。
    // ヤフオクも「即決価格の無いオークション」はここで落ちる(即決価格が
    // あるものは priceType が fixed なので残る)。
    const excludeAuction: boolean = extractionSettings?.exclude_auction ?? true
    const auctionFilteredList = excludeAuction
      ? noPriceFilteredList.filter(
          (scraped: { priceType?: 'fixed' | 'auction' }) => scraped.priceType !== 'auction',
        )
      : noPriceFilteredList
    const auctionExcluded = noPriceFilteredList.length - auctionFilteredList.length

    // 危険単語フィルタ
    //
    // ユーザー要望(2026-11-15): この抽出だけ除外しない単語を指定できる。
    // 危険単語の一覧は全抽出で共有しているので、カメラのときだけ Canon /
    // Nikon を通す、といった使い分けを一覧を触らずに行う。
    const dangerWordExceptions = new Set(normalizeDangerWordExceptions(options.dangerWordExceptions))
    const wordList: string[] = (dangerWords ?? [])
      .map((w: { word: string }) => w.word.toLowerCase())
      .filter((word: string) => !dangerWordExceptions.has(word))
    // ユーザー要望(2026-11-15): カメラの抽出で190件中132件(69%)が危険単語で
    // 落ちたが、どの単語に当たったのかが画面から分からなかった。一覧は4,164語
    // あり、1文字の語(g / _)のような誤登録と「ジャンク」のような正しい除外が
    // 混ざっている。推測で単語を消さずに済むよう、当たった単語と件数を残す。
    const dangerWordHits = new Map<string, number>()
    const filteredList = (!dangerWordEnabled || wordList.length === 0)
      ? auctionFilteredList
      : auctionFilteredList.filter((scraped: { title: string }) => {
          const lower = scraped.title.toLowerCase()
          // 最初に当たった1語だけ数える(1件の商品を重複して数えない)
          const hit = wordList.find((word) => lower.includes(word))
          if (hit === undefined) return true
          dangerWordHits.set(hit, (dangerWordHits.get(hit) ?? 0) + 1)
          return false
        })
    const dangerWordExcluded = auctionFilteredList.length - filteredList.length
    // 件数の多い順。全部出すと長いので上位20語まで。
    const dangerWordTopHits = Array.from(dangerWordHits.entries())
      .sort((a, b) => b[1] - a[1])
      .slice(0, 20)
      .map(([word, count]) => `${word}:${count}`)

    // Vero除外: これまで抽出パイプラインには一切含まれておらず、商品編集
    // 画面の「除外」タブでユーザーが手動で実行した場合しか除外されない
    // 仕様だった(危険単語と違い自動セーフティネットが無かった)。VeRO
    // 侵害はeBayアカウントへの影響が大きいため、危険単語と同様に抽出時に
    // 自動除外する。翻訳前のタイトル(原文)に登録済みブランド名が含まれる
    // かで判定する(手動除外のmatchesVeroBrandと同じ文字列一致ロジックを
    // 共有)。
    const veroBrands: string[] = (veroBrandRows ?? [])
      .map((v: { brand?: unknown }) => typeof v.brand === 'string' ? v.brand : '')
      .filter(Boolean)
    const veroFilteredList = (!veroEnabled || veroBrands.length === 0)
      ? filteredList
      : filteredList.filter((scraped: { title: string }) => !matchesVeroBrandInTitle(scraped.title, veroBrands))
    const veroExcluded = filteredList.length - veroFilteredList.length

    // 個別危険Seller除外: 検索結果内に登録済み危険セラーの商品が混ざっている
    // 場合、その商品だけを除外する(抽出URL自体が危険セラーのページである
    // 場合は上のチェックで既にスキップ済み)。スクレイパーが出品者URLを
    // 取得できるサイトのみ対象(sellerUrlが取得できない場合は判定しない)。
    // ユーザー要望: 公式ツールはこれをグローバル段階(常時適用)として
    // 表示するため、一括編集設定の有無に関わらず常に適用する(段階②の
    // 追加除外は後段でdangerSellerEnabledを使って別途行う)。
    const sellerFilteredList = sellerUrls.length === 0
      ? veroFilteredList
      : veroFilteredList.filter((scraped: { sellerUrl?: string | null }) => {
          if (!scraped.sellerUrl) return true
          const normalizedSellerUrl = scraped.sellerUrl.split('?')[0].trim().replace(/\/+$/, '')
          return !sellerUrls.some((s) => normalizedSellerUrl.startsWith(s))
        })
    const individualDangerSellerExcluded = veroFilteredList.length - sellerFilteredList.length

    // Phase 2: 評価数・発送日数・最終更新月・価格範囲・スポット文字は、
    // これまで商品編集画面の除外パネルを開くたびに閾値をその場で入力する
    // 仕様で、抽出時に自動適用する手段が無かった。抽出設定(サーバー側)に
    // 閾値を保存できるようにし(NULL=無効)、抽出時にも自動適用する。

    // スポット文字除外: 危険単語と同じ一致ロジックだが、独立したリスト
    // (spot_words)を使う。判定対象はタイトル・商品説明のみ(ブランドは
    // 翻訳・出品情報生成より前のこの時点ではまだ付与されていないため対象外)。
    const spotWordList: string[] = (spotWordRows ?? []).map((w: { word: string }) => w.word.toLowerCase())
    const spotCheckTitle: boolean = extractionSettings?.spot_check_title ?? true
    const spotCheckDescription: boolean = extractionSettings?.spot_check_description ?? true
    const spotFilteredList = spotWordList.length === 0
      ? sellerFilteredList
      : sellerFilteredList.filter((scraped: { title: string; description: string }) => {
          const parts: string[] = []
          if (spotCheckTitle) parts.push(scraped.title)
          if (spotCheckDescription) parts.push(scraped.description ?? '')
          const combined = parts.join(' ').toLowerCase()
          return !spotWordList.some((word) => combined.includes(word))
        })
    const spotWordExcluded = sellerFilteredList.length - spotFilteredList.length

    // ユーザー要望: 公式ツールは除外詳細で「グローバル抽出設定による
    // 除外」と「一括編集設定プロファイルによる除外」を2段階・別項目
    // (「(一括編集)◯◯除外」)として表示している。段階①はどのプロファイルを
    // 使っても常に適用される抽出設定(extraction_settings)の閾値、
    // 段階②はさらに選択した一括編集設定プロファイル自身の閾値による
    // 追加の絞り込み。以前は「プロファイルがあれば全面的に置き換え、
    // 無ければグローバル」という択一方式だったが、公式に合わせて両方を
    // 順に適用する方式に変更する。

    // 段階①(グローバル、常時適用): 評価数除外(下限)。取得できない
    // 商品(null)は判定できないため除外しない(安全側)。
    const globalRatingMin: number | null = extractionSettings?.rating_min ?? null
    const ratingFilteredList = globalRatingMin === null
      ? spotFilteredList
      : spotFilteredList.filter((scraped: { sellerRatingCount: number | null }) =>
          scraped.sellerRatingCount === null || scraped.sellerRatingCount >= globalRatingMin,
        )
    const lowRatingExcluded = spotFilteredList.length - ratingFilteredList.length

    // 段階①: 発送日数除外(上限)
    const globalShippingDaysMax: number | null = extractionSettings?.shipping_days_max ?? null
    const shippingFilteredList = globalShippingDaysMax === null
      ? ratingFilteredList
      : ratingFilteredList.filter((scraped: { shippingDays: number | null }) =>
          scraped.shippingDays === null || scraped.shippingDays <= globalShippingDaysMax,
        )
    const slowShippingExcluded = ratingFilteredList.length - shippingFilteredList.length

    // 段階①: 最終更新月除外(出品の最終更新日が指定月数より前なら除外)
    const globalUpdatedMonthsAgo: number | null = extractionSettings?.updated_months_ago ?? null
    const staleFilteredList = globalUpdatedMonthsAgo === null
      ? shippingFilteredList
      : shippingFilteredList.filter((scraped: { sourceUpdatedAt: string | null }) => {
          if (!scraped.sourceUpdatedAt) return true
          const cutoff = new Date()
          cutoff.setMonth(cutoff.getMonth() - globalUpdatedMonthsAgo)
          return new Date(scraped.sourceUpdatedAt) >= cutoff
        })
    const staleExcluded = shippingFilteredList.length - staleFilteredList.length

    // 段階①: 価格範囲除外。元の販売価格(仕入れ値)を対象とする。eBay出品
    // 価格は為替レート取得・一括編集設定適用より後の段階で算出されるため、
    // この時点では未確定であり対象にできない。
    const globalPriceMin: number | null = extractionSettings?.price_min ?? null
    const globalPriceMax: number | null = extractionSettings?.price_max ?? null
    const priceRangeFilteredList = (globalPriceMin === null && globalPriceMax === null)
      ? staleFilteredList
      : staleFilteredList.filter((scraped: { price: number | null }) => {
          const price = scraped.price ?? 0
          if (globalPriceMin !== null && price < globalPriceMin) return false
          if (globalPriceMax !== null && price > globalPriceMax) return false
          return true
        })
    const priceRangeExcluded = staleFilteredList.length - priceRangeFilteredList.length

    // 段階②(一括編集設定プロファイル、追加の絞り込み): プロファイルが
    // 選択されていて、かつ各項目のトグルが有効な場合のみ適用する。公式
    // ツールの並び(売り切れ→危険Seller→発送日数→低評価数→評価数→
    // 最終更新月→価格範囲)に合わせる。段階①で既に除外済みのため通常は
    // 0件になるが、プロファイル側でトグルをOFFにできる点に意味がある。
    const soldOutEnabled: boolean = bulkEditSetting?.sold_out_exclude_enabled ?? true
    const bulkSoldOutFilteredList = soldOutEnabled
      ? priceRangeFilteredList.filter((scraped: { availability?: string }) => scraped.availability !== 'sold_out')
      : priceRangeFilteredList
    const bulkEditSoldOutExcluded = priceRangeFilteredList.length - bulkSoldOutFilteredList.length

    // ユーザー要望: 一括編集設定プロファイルごとに独立した危険セラー
    // リストを持てるようにし、段階②を実際に機能させる(以前はグローバル
    // リストを再チェックするだけで常に0件だった)。
    const bulkSellerUrls: string[] = (bulkDangerSellerRows ?? []).map((s: { seller_url: string }) =>
      s.seller_url.split('?')[0].trim().replace(/\/+$/, ''),
    )
    const bulkSellerFilteredList = (!dangerSellerEnabled || bulkSellerUrls.length === 0)
      ? bulkSoldOutFilteredList
      : bulkSoldOutFilteredList.filter((scraped: { sellerUrl?: string | null }) => {
          if (!scraped.sellerUrl) return true
          const normalizedSellerUrl = scraped.sellerUrl.split('?')[0].trim().replace(/\/+$/, '')
          return !bulkSellerUrls.some((s) => normalizedSellerUrl.startsWith(s))
        })
    const bulkEditDangerSellerExcluded = bulkSoldOutFilteredList.length - bulkSellerFilteredList.length

    const bulkRatingMin: number | null = bulkEditSetting?.rating_exclude_enabled ? bulkEditSetting.rating_min : null
    const bulkRatingFilteredList = bulkRatingMin === null
      ? bulkSellerFilteredList
      : bulkSellerFilteredList.filter((scraped: { sellerRatingCount: number | null }) =>
          scraped.sellerRatingCount === null || scraped.sellerRatingCount >= bulkRatingMin,
        )
    const bulkEditRatingExcluded = bulkSellerFilteredList.length - bulkRatingFilteredList.length

    // 段階②: 低評価数除外(セラーの悪い評価件数が許容数を超えたら除外)。
    // 取得できない商品(null)は判定できないため除外しない(安全側)。
    const bulkLowRatingMax: number | null = bulkEditSetting?.low_rating_exclude_enabled ? bulkEditSetting.low_rating_max : null
    const bulkLowRatingFilteredList = bulkLowRatingMax === null
      ? bulkRatingFilteredList
      : bulkRatingFilteredList.filter((scraped: { sellerBadRatingCount?: number | null }) =>
          scraped.sellerBadRatingCount === null || scraped.sellerBadRatingCount === undefined || scraped.sellerBadRatingCount <= bulkLowRatingMax,
        )
    const bulkEditBadRatingExcluded = bulkRatingFilteredList.length - bulkLowRatingFilteredList.length

    const bulkShippingDaysMax: number | null = bulkEditSetting?.shipping_days_exclude_enabled ? bulkEditSetting.shipping_days_max : null
    const bulkShippingFilteredList = bulkShippingDaysMax === null
      ? bulkLowRatingFilteredList
      : bulkLowRatingFilteredList.filter((scraped: { shippingDays: number | null }) =>
          scraped.shippingDays === null || scraped.shippingDays <= bulkShippingDaysMax,
        )
    const bulkEditShippingDaysExcluded = bulkLowRatingFilteredList.length - bulkShippingFilteredList.length

    const bulkUpdatedMonthsAgo: number | null = bulkEditSetting?.updated_months_exclude_enabled ? bulkEditSetting.updated_months_ago : null
    const bulkStaleFilteredList = bulkUpdatedMonthsAgo === null
      ? bulkShippingFilteredList
      : bulkShippingFilteredList.filter((scraped: { sourceUpdatedAt: string | null }) => {
          if (!scraped.sourceUpdatedAt) return true
          const cutoff = new Date()
          cutoff.setMonth(cutoff.getMonth() - bulkUpdatedMonthsAgo)
          return new Date(scraped.sourceUpdatedAt) >= cutoff
        })
    const bulkEditUpdatedMonthsExcluded = bulkShippingFilteredList.length - bulkStaleFilteredList.length

    const bulkPriceMin: number | null = bulkEditSetting?.price_range_enabled ? bulkEditSetting.price_min : null
    const bulkPriceMax: number | null = bulkEditSetting?.price_range_enabled ? bulkEditSetting.price_max : null
    const bulkPriceRangeFilteredList = (bulkPriceMin === null && bulkPriceMax === null)
      ? bulkStaleFilteredList
      : bulkStaleFilteredList.filter((scraped: { price: number | null }) => {
          const price = scraped.price ?? 0
          if (bulkPriceMin !== null && price < bulkPriceMin) return false
          if (bulkPriceMax !== null && price > bulkPriceMax) return false
          return true
        })
    const bulkEditPriceRangeExcluded = bulkStaleFilteredList.length - bulkPriceRangeFilteredList.length

    // eslint-disable-next-line @typescript-eslint/no-explicit-any
    const setting: any = bulkEditSetting

    // 為替レートは抽出1回につき1度だけ取得する。失敗時は価格未設定で抽出を継続する。
    //
    // 本番で確認した不具合(2026-10-20): 抽出だけレート調整(rate_adjustment_jpy)を
    // 適用していなかった。仕入先チェックとCSV出力は adjustedJpyRate を通すので、
    // 初回の仕入先チェックで「実際には起きていない為替変動」とみなされ、
    // 全商品が約3.3%値上げされていた(US出品1,230件が比率1.033で一致)。
    // 同じ調整を通して、出品時の価格と記録するレートをそろえる。
    let jpyPerUsd: number | null = null
    try {
      const raw = (await fetchUsdJpyRate()).rate
      const pricingModel = await loadPricingModel(supabase, userId)
      jpyPerUsd = pricingModel ? adjustedJpyRate(pricingModel, 'USD', raw, raw) : raw
    } catch (error) {
      console.warn('Exchange rate fetch failed; ebay_price remains unset:', error)
    }

    const replacePairs: { before_word: string; after_word: string }[] = replaceWords ?? []

    function applyReplaces(title: string): string {
      let result = title
      for (const { before_word, after_word } of replacePairs) {
        result = result.split(before_word).join(after_word)
      }
      return result
    }

    // タイトル翻訳: 商品単位でAPI呼び出しをtry/catchし(translateTitlesWithFailures)、
    // 翻訳に失敗した商品だけを除外する(Phase 3: 公式ツールの「タイトル翻訳
    // 失敗除外」に相当)。以前は1件の失敗でも全件が元タイトルへフォール
    // バックし、失敗商品を区別できなかった。
    const titleEngine: string = extractionSettings?.title_engine ?? 'high'
    const titleEnabled: boolean = extractionSettings?.title_enabled ?? true
    const originalTitles = bulkPriceRangeFilteredList.map((s: { title: string }) => s.title)
    let translationResults: { title: string; failed: boolean }[] = originalTitles.map((t: string) => ({ title: t, failed: false }))
    const descriptionEngine: string = extractionSettings?.description_engine ?? 'high'
    const descriptionEnabled: boolean = extractionSettings?.description_enabled ?? true
    const brandEngine: string = extractionSettings?.brand_engine ?? 'high'
    const brandEnabled: boolean = extractionSettings?.brand_enabled ?? true

    // ユーザー要望: 商品説明を英訳し、メルカリ特有・国内向けの文章(ゆうパック/
    // ヤマト等の国内配送、匿名配送、専用、即購入OK、個人名 など)をAIで削除する。
    // 抽出設定の「商品詳細設定」(description_engine / description_enabled)に従う。
    // 翻訳に失敗した商品は除外せず、元の説明文のまま登録する。
    //
    // 説明文の翻訳はタイトル翻訳・ブランド抽出と依存関係が無いので、同時に
    // 走らせる(本番で確認した不具合: 600件規模の抽出でAI処理が直列に積み
    // 上がり、実行時間の上限300秒を超えていた)。タイトル翻訳に失敗した商品の
    // 分も翻訳してしまうが、失敗はごく少数なので無駄は小さい。
    const preAiDescriptions: string[] = bulkPriceRangeFilteredList.map(
      (s: { description: string }) => s.description ?? '',
    )
    const descriptionTranslationPromise: Promise<string[]> = (async () => {
      if (!descriptionEnabled || !process.env.OPENAI_API_KEY) return [...preAiDescriptions]
      try {
        return (await translateDescriptionsWithFailures(preAiDescriptions, descriptionEngine, aiBatchOptions))
          .map((r) => r.description)
      } catch (e) {
        console.error('Description translation failed entirely, using original descriptions:', e)
        return [...preAiDescriptions]
      }
    })()

    if (titleEnabled && process.env.OPENAI_API_KEY) {
      try {
        await setProgress(91)
        translationResults = await translateTitlesWithFailures(originalTitles, titleEngine, aiBatchOptions)
      } catch (e) {
        // 商品単位のtry/catchでも捕捉できないほどの全体エラー(APIキー
        // 不正等)の場合のみ、既存互換で全件を元タイトルにフォールバック
        // する(商品を除外しない)。
        console.error('Translation failed entirely, using original titles:', e)
        translationResults = originalTitles.map((t: string) => ({ title: t, failed: false }))
      }
    }
    const keepIndexes: boolean[] = translationResults.map((r) => !r.failed)
    const translationFilteredList = bulkPriceRangeFilteredList.filter(
      (_: unknown, idx: number) => keepIndexes[idx],
    )
    const translatedTitles = translationResults.filter((r) => !r.failed).map((r) => r.title)
    const translatedTitleFailedExcluded = bulkPriceRangeFilteredList.length - translationFilteredList.length
    const originalDescriptions = preAiDescriptions.filter((_: string, idx: number) => keepIndexes[idx])

    // ユーザー要望: ブランド設定(brand_engine / brand_enabled)。タイトル・説明から
    // メーカー/レーベル名を抽出して eBay の Brand 項目に使う(不明なら未設定)。
    // (翻訳後タイトルと「元の」説明文を使うので、説明文の翻訳完了を待つ必要はない)
    let extractedBrands: Array<string | null> = translationFilteredList.map(() => null)
    if (brandEnabled && process.env.OPENAI_API_KEY) {
      try {
        await setProgress(93)
        extractedBrands = await extractBrandsSafely(
          translationFilteredList.map((s: { title: string; description: string }, idx: number) => ({
            title: translatedTitles[idx] ?? s.title,
            description: originalDescriptions[idx],
          })),
          brandEngine,
          aiBatchOptions,
        )
      } catch (e) {
        console.error('Brand extraction failed entirely:', e)
      }
    }

    await setProgress(95)
    const translatedDescriptions: string[] = (await descriptionTranslationPromise)
      .filter((_: string, idx: number) => keepIndexes[idx])

    // ユーザー要望: 説明文をAIで生成する。'missing' は仕入先から説明文が取れなかった
    // 商品だけ(Yahoo!フリマは商品ページの取得制限で説明文だけ遅れる)、'all' は
    // 全商品について元の説明文も材料にして生成する。生成に失敗した商品は翻訳/元の
    // 説明文のまま。
    // (翻訳モジュールをモックしたテストでも動くよう、モードの正規化はここで行う)
    const aiDescriptionMode: 'off' | 'missing' | 'all' = extractionSettings?.ai_description_mode === 'all' || extractionSettings?.ai_description_mode === 'off'
      ? extractionSettings.ai_description_mode
      : 'missing'
    const aiGeneratedIndexes = new Set<number>()
    // ユーザー指摘: 翻訳結果に「メルカリ便で発送」「匿名配送」等の国内向け文言が
    // 残ることがある。翻訳した説明文をチェックし、残っていた商品は事実ベースの
    // AI生成(元文は材料として渡す)に切り替える(安全網。AI生成OFFでも適用)。
    const leakedIndexes = new Set<number>()
    if (descriptionEnabled && process.env.OPENAI_API_KEY) {
      translatedDescriptions.forEach((text, idx) => {
        if ((originalDescriptions[idx] ?? '').trim() && !checkTranslatedDescription(text).ok) leakedIndexes.add(idx)
      })
    }
    if ((aiDescriptionMode !== 'off' || leakedIndexes.size > 0) && process.env.OPENAI_API_KEY) {
      const targetIndexes = translationFilteredList
        .map((s: { description: string }, idx: number) => idx)
        .filter((idx: number) => (aiDescriptionMode === 'all')
          || (aiDescriptionMode === 'missing' && !(originalDescriptions[idx] ?? '').trim())
          || leakedIndexes.has(idx))
      if (targetIndexes.length > 0) {
        try {
          await setProgress(97)
          const generated = await generateDescriptionsSafely(
            targetIndexes.map((idx: number) => {
              const s = translationFilteredList[idx] as { title: string; condition: string | null; category: string | null; rawData?: Record<string, unknown> | null }
              const raw = s.rawData ?? {}
              return {
                title: s.title,
                condition: s.condition,
                category: s.category,
                brand: extractedBrands[idx] ?? (typeof raw.brand === 'string' ? raw.brand : null),
                hashtags: Array.isArray(raw.hashtags) ? raw.hashtags.filter((t): t is string => typeof t === 'string') : null,
                originalDescription: originalDescriptions[idx],
              }
            }),
            descriptionEngine,
            aiBatchOptions,
          )
          generated.forEach((g, i) => {
            if (g.description) {
              translatedDescriptions[targetIndexes[i]] = g.description
              aiGeneratedIndexes.add(targetIndexes[i])
            }
          })
        } catch (e) {
          console.error('Description generation failed entirely:', e)
        }
      }
    }

    // 重複除外チェック用に既存商品を取得
    const excludeActive: boolean = extractionSettings?.exclude_active_duplicate ?? true
    const excludeTitle: boolean = extractionSettings?.exclude_title_duplicate ?? false
    const excludeTranslated: boolean = extractionSettings?.exclude_translated_duplicate ?? false

    const existingSourceUrls = new Set<string>()
    const existingOriginalTitles = new Set<string>()
    const existingEbayTitles = new Set<string>()

    await setProgress(98)

    if (excludeActive || excludeTitle || excludeTranslated) {
      const selectCols = [
        excludeActive ? 'source_url,listing_status' : '',
        excludeTitle ? 'original_title' : '',
        excludeTranslated ? 'ebay_title' : '',
      ].filter(Boolean).join(',')

      // ユーザー指摘(2026-10-04): miyabi-24(US)で取得したあと、同じURLを
      // akebono-32(UK/AU)で取得すると全件が「タイトル重複除外」になった。
      // 同じ商品をUSとUK/AUの別アカウントに出品するのは正常な運用なので、
      // 重複判定は出品セラーごとに行う(他セラーの商品とは比較しない)。
      // 出品セラー未設定の抽出どうしは、従来どおり互いに比較する。
      const existingQuery = supabase
        .from('products')
        .select(`${selectCols},extractions!inner(seller_account_id)`)
        .eq('user_id', userId)
      const { data: existingProducts, error: existingError } = await (
        sellerAccountId
          ? existingQuery.eq('extractions.seller_account_id', sellerAccountId)
          : existingQuery.is('extractions.seller_account_id', null)
      )
      // 取得に失敗すると「重複なし」として全件通ってしまうため、黙って
      // 握りつぶさずログに残す。
      if (existingError) console.warn('[extract] duplicate check query failed:', existingError.message)

      // 抽出元が残っていない商品(extraction_idがnull。CSV取り込みや抽出削除後の
      // 商品)は、どのセラーのものか記録が無い。在庫管理と同じ規約で
      // 「最初に接続したセラー」のものとして扱う。
      let unassignedProducts: Array<Record<string, unknown>> | null = null
      if (ownsUnassignedProducts) {
        const { data, error } = await supabase
          .from('products')
          .select(selectCols)
          .eq('user_id', userId)
          .is('extraction_id', null)
        if (error) console.warn('[extract] duplicate check query (unassigned) failed:', error.message)
        unassignedProducts = data ?? null
      }

      for (const p of [...(existingProducts ?? []), ...(unassignedProducts ?? [])]) {
        if (excludeActive && p.listing_status === 'listed' && p.source_url) {
          existingSourceUrls.add(p.source_url as string)
        }
        if (excludeTitle && p.original_title) existingOriginalTitles.add(p.original_title as string)
        if (excludeTranslated && p.ebay_title) existingEbayTitles.add(p.ebay_title as string)
      }
    }

    const rows = translationFilteredList.map((scraped: {
      sourceUrl: string; sourceSite: string; sourceItemId: string | null
      title: string; price: number | null; description: string
      images: string[]; condition: string | null
      sellerRatingCount: number | null; shippingDays: number | null; sourceUpdatedAt: string | null
      sellerUrl?: string | null
      // eslint-disable-next-line @typescript-eslint/no-explicit-any
      rawData?: Record<string, any> | null
    }, idx: number) => {
      let ebayTitle = applyReplaces(translatedTitles[idx] ?? scraped.title)
      if (setting) {
        ebayTitle = `${setting.title_prefix}${ebayTitle}${setting.title_suffix}`.slice(0, 80)
      }
      // ユーザー要望: 一括編集設定全体のON/OFFとは別に、「抽出時の価格
      // 自動計算」だけを個別にON/OFFしたい(他の項目は有効のまま)。
      // 無効時はeBay出品価格を自動計算せず未設定のままにする。
      const autoPricingEnabled = setting?.auto_pricing_enabled ?? true
      const ebayPrice = autoPricingEnabled
        ? calculateAutomaticEbayPrice(scraped.price, jpyPerUsd, setting)
        : null
      return {
        user_id: userId,
        extraction_id: extractionId,
        source_url: scraped.sourceUrl,
        source_site: scraped.sourceSite,
        // ユーザー報告(2026-10-20): 仕入先の販売形式を記録していなかったため、
        // 即決で買えないオークションが混ざっても気づけなかった
        // (ヤフオクの全3,125件が既定値 fixed のままだった)。
        ...(() => {
          const priceType = (scraped as { priceType?: 'fixed' | 'auction' }).priceType
          return priceType ? { price_type: priceType } : {}
        })(),
        source_item_id: scraped.sourceItemId,
        original_title: scraped.title,
        original_price: scraped.price,
        original_description: scraped.description,
        original_images: scraped.images,
        original_condition: scraped.condition,
        ebay_title: ebayTitle,
        ebay_price: ebayPrice,
        // 為替変動の検知用に、価格計算に使った為替レートを保存する
        pricing_jpy_per_usd: ebayPrice !== null ? jpyPerUsd : null,
        ebay_brand: extractedBrands[idx] ?? null,
        ebay_description: translatedDescriptions[idx] ?? scraped.description,
        ebay_images: scraped.images,
        listing_status: 'draft' as const,
        seller_rating_count: scraped.sellerRatingCount,
        seller_url: scraped.sellerUrl ?? null,
        shipping_days: scraped.shippingDays,
        source_updated_at: scraped.sourceUpdatedAt,
        raw_source_data: scraped.rawData ?? null,
        ai_description_generated_at: aiGeneratedIndexes.has(idx) ? new Date().toISOString() : null,
        // 抽出中に商品ページの詳細を取れなかった商品は、抽出完了後に
        // /api/extractions/[id]/enrich-details で補完する。
        //
        // ユーザー報告(2026-10-24): メルカリで同じ画像が2枚だけ取得される。
        // 原因はここでサイト名を決め打ちしていたこと。ヤフオク・Yahoo!フリマ
        // 以外は無条件に「取得済み」として保存していたため、検索結果の情報
        // しか無いメルカリ商品が補完されないまま残っていた
        // (実測: メルカリ407件のうち357件(88%)が画像2枚以下、331件(81%)が
        //  説明文なし。ヤフオクは平均5.1枚、Yahoo!フリマは8.5枚)。
        // サイトではなく「詳細が実際に取れたか」で判断する。
        detail_enriched_at: needsDetailEnrichment(scraped)
          ? null
          : new Date().toISOString(),
      }
    })

    // 重複除外フィルタ。判定順(active→タイトル→翻訳後タイトル)は各行で
    // 排他的なので、除外詳細の内訳もこの順で1行1カウントとして集計する。
    let activeDuplicateExcluded = 0
    let titleDuplicateExcluded = 0
    let translatedDuplicateExcluded = 0
    const deduped = rows.filter((row: {
      source_url: string; original_title: string; ebay_title: string
    }) => {
      if (excludeActive && existingSourceUrls.has(row.source_url)) {
        activeDuplicateExcluded += 1
        return false
      }
      if (excludeTitle && existingOriginalTitles.has(row.original_title)) {
        titleDuplicateExcluded += 1
        return false
      }
      if (excludeTranslated && existingEbayTitles.has(row.ebay_title)) {
        translatedDuplicateExcluded += 1
        return false
      }
      return true
    })

    // 100件ずつ分割してinsert
    const chunkSize = 100
    for (let i = 0; i < deduped.length; i += chunkSize) {
      await supabase.from('products').insert(deduped.slice(i, i + chunkSize))
    }

    const exclusionSummary = {
      detail_fetch_count: detailFetchCount,
      sold_out_excluded: soldOutExcluded,
      no_image_excluded: noImageExcluded,
      no_price_excluded: noPriceExcluded,
      auction_excluded: auctionExcluded,
      danger_word_excluded: dangerWordExcluded,
      // 今回だけ除外しなかった単語(あとから「なぜ通ったのか」を追えるように)。
      // 指定が無い回は項目ごと出さない(従来の内訳と同じ形のままにする)。
      ...(options.dangerWordExcludeDisabled === true
        ? { danger_word_exclude_disabled: true }
        : {}),
      ...(dangerWordExceptions.size > 0
        ? { danger_word_exceptions: Array.from(dangerWordExceptions) }
        : {}),
      // どの危険単語で落ちたか(「word:件数」の形、多い順)
      ...(dangerWordTopHits.length > 0 ? { danger_word_hits: dangerWordTopHits } : {}),
      vero_excluded: veroExcluded,
      individual_danger_seller_excluded: individualDangerSellerExcluded,
      spot_word_excluded: spotWordExcluded,
      low_rating_excluded: lowRatingExcluded,
      slow_shipping_excluded: slowShippingExcluded,
      stale_excluded: staleExcluded,
      price_range_excluded: priceRangeExcluded,
      bulk_edit_sold_out_excluded: bulkEditSoldOutExcluded,
      bulk_edit_danger_seller_excluded: bulkEditDangerSellerExcluded,
      bulk_edit_rating_excluded: bulkEditRatingExcluded,
      bulk_edit_shipping_days_excluded: bulkEditShippingDaysExcluded,
      bulk_edit_updated_months_excluded: bulkEditUpdatedMonthsExcluded,
      bulk_edit_price_range_excluded: bulkEditPriceRangeExcluded,
      bulk_edit_bad_rating_excluded: bulkEditBadRatingExcluded,
      translated_title_failed_excluded: translatedTitleFailedExcluded,
      active_duplicate_excluded: activeDuplicateExcluded,
      title_duplicate_excluded: titleDuplicateExcluded,
      translated_duplicate_excluded: translatedDuplicateExcluded,
      completed_count: deduped.length,
      // 時間切れで一部商品のAI処理(タイトル翻訳・説明文・ブランド)を
      // 省略した場合に立つ。商品は破棄せず下書きとして保存する。
      ai_time_limited: aiTimeLimited,
      // 仕入先ごとの追加の内訳(Amazonの取得段階で落ちた分など)
      ...(options.extraExclusionSummary ?? {}),
    }

    // 分割実行では、これまでのチャンクの内訳と足し合わせる
    const mergedSummary = mergeExclusionSummaries(options.previousExclusionSummary, exclusionSummary)

    // 最後のチャンク以外は完了にせず、抽出回数も数えない
    // (1つの抽出につき1回だけ数える)
    if (options.finalize === false) {
      await supabase
        .from('extractions')
        .update({ exclusion_summary: mergedSummary })
        .eq('id', extractionId)
      return { status: 'completed', exclusionSummary: mergedSummary, savedCount: deduped.length }
    }

    // ユーザー要望(2026-10-15): 抽出リスト名を自動で入れる。
    // 既に名前が付いていれば触らない(手で付けた名前を上書きしない)。
    //
    // 本番で確認した不具合(2026-10-16): 保存用の行(deduped)からカテゴリを
    // 読んでいたが、products にカテゴリ列は無いので常に空で、カテゴリ検索では
    // 名前が付かなかった。カテゴリは取得した商品(scrapedList)が持っている。
    const autoName = existingName.trim()
      ? null
      : buildExtractionName(url, scrapedList as Array<{ category?: string | null }>)

    // ユーザー要望(2026-12-09): メモが空なら、メルカリの検索条件を入れる。
    const autoMemo = existingMemo.trim()
      ? null
      : buildExtractionMemo(url, await fetchMercariCategoryLabel(url, scrapedList as Array<{ sourceItemId?: string | null }>)
        ?? yahooCategoryLabel(url, scrapedList as Array<{ sourceUrl?: string; categoryPath?: string[] }>))

    await Promise.all([
      supabase
        .from('extractions')
        .update({
          status: 'completed',
          progress: 100,
          extracted_at: new Date().toISOString(),
          exclusion_summary: mergedSummary,
          ...(autoName ? { name: autoName } : {}),
          ...(autoMemo ? { memo: autoMemo } : {}),
        })
        .eq('id', extractionId),
      supabase.rpc('increment_extraction_used', { user_id: userId }),
    ])
    return { status: 'completed', exclusionSummary: mergedSummary, savedCount: deduped.length }
  } catch (err) {
    const message = (err instanceof Error ? err.message : '不明なエラー').slice(0, 500)
    console.error('Scrape failed:', message)
    await supabase
      .from('extractions')
      .update({ status: 'failed', progress: 0, error_message: message })
      .eq('id', extractionId)
    return { status: 'failed', errorMessage: message }
  }
}
