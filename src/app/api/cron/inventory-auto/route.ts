// Vercel Cron Job — Hobbyプラン向けに毎日0時UTC（9時台JST）に1回起動
import { NextRequest, NextResponse } from 'next/server'
import { createClient as createServiceClient } from '@supabase/supabase-js'
import { flushEbayCallCounts, remainingEbayCalls } from '@/lib/ebay-call-counter'
import { endItem, reviseInventoryStatusBatch, addFixedPriceItem } from '@/lib/ebay-actions'
import { selectAllRows, selectByIds, selectInChunks } from '@/lib/db-chunk'
import { onlyVerifiedSoldOut } from '@/lib/inventory-listing-filter'
import { resolveInventoryAccessToken, resolveSellerAccountAccessToken } from '@/lib/inventory-auth'
import { listInventorySellerAccounts, sellerAccountLabel, type InventorySellerAccount } from '@/lib/inventory-seller-accounts'
import { resolveDelistEligibility } from '@/lib/inventory-delist'
import { RUN_SLOT_HOURS_JST, isSlotActive, normalizeDailyRunCount, resolveRunSlot, startOfJstDay } from '@/lib/inventory-schedule'
import { summarizeInventoryActionRun } from '@/lib/inventory-run'
import { markListingsDelisted, syncKnownInventoryListings } from '@/lib/inventory-sync'
import { allocateSyncBudgets } from '@/lib/inventory-sync-budget'
import { checkSupplierListings, normalizePriceChangeFilter } from '@/lib/inventory-supplier-check'

// 1回の実行で「①GetItem同期(148件〜)」「②仕入先チェック」「③取り下げ」
// 「④価格改定」を続けて行うため、Vercelのデフォルト上限では途中で
// 打ち切られる。
//
// 2026-11-21: VercelをProにしたので上限が300秒から800秒になった。300秒では
// 工程が入り切らず、下に並んでいる不具合(10/01・10/25・11/01)はいずれも
// 「時間が足りずに後ろの工程が飛ぶ」ことが原因だった。各工程の予算を
// 広げて、在庫が増えても最後まで届くようにする。
export const maxDuration = 800

// 価格改定(eBayへのRevise)に使う時間の上限。同期(約60秒)+仕入先チェック
// (最大120秒)+取り下げの後に残る時間の範囲に収める。

// 本番で確認した不具合(2026-10-01): 在庫が695→895件に増えたことで同期が長引き、
// 実行時間の上限(300秒)に達して仕入先チェック・価格改定が実行されず、記録も
// 残らなかった。各工程の合計を上限より十分手前(800秒に対して約700秒)に収める。
// 本番で確認した不具合(2026-10-31): 2セラーで80秒を分けると1人あたり40秒。
// akebono-32(UK/AU)は一覧取得の1ページが遅く、4回/日×9日間すべてで
// 「exceeded 40000ms」となり在庫が10/22から更新されていなかった。
// 下の「直近に取得済みは書き戻さない」でmiyabi-24の保存時間が大幅に減るので、
// その分を取得に回す(1人あたり60秒)。
const SYNC_FETCH_BUDGET_MS = 300_000
// 一覧取得(GetMyeBaySelling)が使えないセラーが、1回に個別照会(GetItem)して
// よい件数。eBayの1日の上限は5,000回で、最悪4枠すべてで先頭に回っても
// 2,000回に収まる。
const SYNC_MAX_ITEM_LOOKUPS_PER_RUN = 500
// 同期が手を付けずに残す、取り下げ(ReviseInventoryStatus)用の枠。
// 平常は1日128〜400回、多い日でも700回台なので、余裕を見て1,000回。
// 環境変数 EBAY_SYNC_RESERVE_FOR_DELIST で変えられる。
const SYNC_RESERVE_FOR_DELIST = Number(process.env.EBAY_SYNC_RESERVE_FOR_DELIST ?? 1000)
// 本番で起きた事故(2026-10-24): 個別照会が1日3,520回に達して上限を超え、
// 価格改定1,282件のうち954件が失敗した。#328 で一覧取得が使えないセラーを
// 個別照会に回したことで、Kakehashiの管理出品がすべて1件1回の照会になるため、
// 送る前に残量で頭を抑える(maxEbayCallsThisRun)。
//
// 2026-11-08: 枠を呼び出し名ごとに分けた。価格改定(ReviseInventoryStatus)と
// 同期(GetItem)はeBay側でも別枠なので、互いに食い合わせないようにする。
// 本番で確認した問題(2026-11-01): セラーごと7.5秒(15秒÷2)しかなく、1ページ
// 読むのに最低5秒必要(SELLER_LIST_MIN_PAGE_MS)なため、実質1ページ(50件)で
// 打ち切っていた。akebono-32 は UK/AU で分け合うので頻繁に途中で終わり、
// 毎回 discovery_truncated:true だった(カーソルを進めないので取りこぼしては
// いないが、CSV出品を始めた途端に見落とす)。
// #329 で同期の保存処理が約175秒短くなったので、その分を走査に回す。
const SYNC_DISCOVERY_BUDGET_MS = 150_000
const SUPPLIER_CHECK_BUDGET_MS = 150_000

// 本番で確認した不具合(2026-10-25): 同期の工程に実時間の上限が無く、1人目の
// セラー(miyabi-24)が1回で269〜284秒を使い切っていた。2人目(akebono-32・399件)
// は実行時間の上限(300秒)で関数が落とされてから順番が来るため、同期されない
// まま25時間が過ぎていた。しかも実行記録を「同期が終わってから」作っていたので、
// 失敗としても残らず、記録上は存在しないまま消えていた。
//
// 同期全体に実時間の締め切りを設け、残り時間が足りなければ次のセラーは
// 開始せずに「時間切れ」として記録する(黙って消えるのをやめる)。
const SYNC_WALL_CLOCK_BUDGET_MS = 550_000
// このくらい残っていないとセラー1件分の同期は実質進まない
const SYNC_SELLER_MIN_WALL_MS = 35_000

// セラーごとにまとめる(トークンがセラー単位のため、1リクエストに混ぜられない)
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

function admin() {
  return createServiceClient(process.env.NEXT_PUBLIC_SUPABASE_URL!, process.env.SUPABASE_SERVICE_ROLE_KEY!)
}

export async function GET(req: NextRequest) {
  // Vercel Cron認証
  const authHeader = req.headers.get('authorization')
  if (authHeader !== `Bearer ${process.env.CRON_SECRET}`) {
    return NextResponse.json({ error: 'Unauthorized' }, { status: 401 })
  }

  const db = admin()

  // 本番で確認した不具合(2026-10-31): 実行記録を「開始時」に作るようにした結果、
  // 実行時間の上限(300秒)で関数が落とされた回は status:'running' の行が残り
  // 続け、3日で8件たまっていた。誰も片付けないので「実行中」のまま永久に
  // 残る。前の回の running は、この回が始まった時点で必ず終わっている。
  {
    // 手動同期の記録も run_type:'sync' で status:'running' を使う(ブラウザから
    // 続きを進める作りなので、途中で止まっているのが正常)。自動実行の目印
    // (result_summary.slot)がある行だけを閉じる。
    const staleBefore = new Date(Date.now() - (maxDuration + 60) * 1000).toISOString()
    const { error } = await db
      .from('inventory_runs')
      .update({
        status: 'failed',
        error_message: '実行時間の上限に達して途中で終了した(記録を後片付け)',
        finished_at: new Date().toISOString(),
      })
      .eq('run_type', 'sync')
      .eq('status', 'running')
      .not('result_summary->>slot', 'is', null)
      .lt('started_at', staleBefore)
    if (error) console.warn('[inventory-auto] 「実行中」のまま残った記録を片付けられませんでした:', error.message)
  }

  // ユーザー要望: 1日最大4回(03/09/15/21 JST)。pg_cron からは ?slot=JST時 で呼ばれ、
  // Vercel cron(朝のみ・時刻不定)からは現在時刻から時間帯を求める。
  const slot = resolveRunSlot(req.nextUrl.searchParams.get('slot'))
  // ユーザー要望: 「全体在庫管理を今すぐ実行」(手動)。対象ユーザーを絞り、
  // 稼働回数の時間帯や二重起動の判定は行わない(force=1)。
  const onlyUserId = req.nextUrl.searchParams.get('user_id')
  const force = req.nextUrl.searchParams.get('force') === '1'

  let settingsQuery = db
    .from('inventory_settings')
    .select('user_id, ebay_token, ebay_refresh_token, ebay_token_expires_at, ebay_auto_sync, auto_delist, auto_revise_price, auto_stack, days_until_delist, delist_by_age_enabled, delist_on_sold_out, price_change_direction, price_change_threshold_rate, delist_on_title_change, delist_on_unverified, unverified_delist_hours, sync_cursor_item_id, payment_profile_name, return_profile_name, shipping_profile_name, daily_run_count, revise_price_schedule')
    .eq('sync_enabled', true)
  if (onlyUserId) settingsQuery = settingsQuery.eq('user_id', onlyUserId)
  // 失敗を黙って「対象0人」にしない。ここが0件になると、全ユーザーの
  // 同期・取り下げ・価格改定がまるごと行われないまま正常終了してしまう。
  const { data: allSettings, error: settingsError } = await settingsQuery
  if (settingsError) throw new Error(`在庫管理の設定を取得できませんでした: ${settingsError.message}`)

  const results: Record<string, unknown>[] = []

  for (const settings of allSettings ?? []) {
    const hasEnabledAction = settings.ebay_auto_sync || settings.auto_delist || settings.auto_revise_price || settings.auto_stack
    const userId = settings.user_id
    const userResult: Record<string, unknown> = { user_id: userId, slot }

    // この時間帯が稼働回数の対象でなければスキップ
    if (!force && !isSlotActive(normalizeDailyRunCount(settings.daily_run_count), slot)) {
      userResult.skipped = 'slot_inactive'
      results.push(userResult)
      continue
    }
    // 同じ時間帯に二重起動しない(Vercel cron と pg_cron の朝の重なり等)。
    // 本番で確認した不具合(2026-09-30): 「90分以内に同期があればスキップ」に
    // 手動同期まで含めていたため、20時台に手動同期を実行したことで21時の
    // 自動実行が丸ごと(同期・仕入先チェック・取り下げ・価格改定とも)
    // スキップされていた。自動実行どうしの重なりだけを見る。
    // ここだけは取得に失敗しても止めない。失敗を「直近の実行なし」とみなすと
    // 実行する側に倒れるので、取りこぼし(実行されない)にはならない。
    const { data: recentRun, error: recentRunError } = await db
      .from('inventory_runs')
      .select('id')
      .eq('user_id', userId)
      .eq('run_type', 'sync')
      .gte('started_at', startOfJstDay(new Date()).toISOString())
      .filter('result_summary->>slot', 'eq', String(slot))
      .limit(1)
      .maybeSingle()
    if (recentRunError) console.warn('[inventory-auto] 直近実行の照会に失敗(実行side に倒す):', recentRunError.message)
    if (recentRun && !force) {
      userResult.skipped = 'recently_ran'
      results.push(userResult)
      continue
    }
    const runSupplierCheck = async () => {
      const startedAt = new Date().toISOString()
      try {
        // ユーザー要望: 「仕入先が売り切れたら即取り下げ」「仕入価格が
        // 上がっていればeBay価格を再計算」は必須。1日50件では148件を
        // 一巡するのに3日かかるため、時間予算(150秒)の範囲で最大500件まで
        // 未チェックが古い順に確認する。
        const supplierCheckResult = await checkSupplierListings(db, userId, 500, {
          timeBudgetMs: SUPPLIER_CHECK_BUDGET_MS,
          priceChangeFilter: normalizePriceChangeFilter(settings),
          delistOnTitleChange: settings.delist_on_title_change ?? true,
          // ユーザー要望(2026-10-08): 仕入先を確認できないまま一定時間が過ぎた
          // 出品は、在庫が無いまま売れてしまうのを防ぐため取り下げ対象にする。
          delistOnUnverified: settings.delist_on_unverified ?? true,
          unverifiedDelistHours: settings.unverified_delist_hours ?? 24,
        })
        userResult.supplier_check = supplierCheckResult
        // ユーザー要望: 「仕入れ価格の高騰に確実に対応」。この結果を
        // inventory_runsに記録しないと、cronのJSONレスポンス以外では
        // 誰も確認できず実質見えない状態になるため、他のアクション
        // (同期・取り下げ・価格改定・積み上げ)と同様に記録する。
        await db.from('inventory_runs').insert({
          user_id: userId,
          run_type: 'supplier_check',
          status: supplierCheckResult.failed > 0 ? 'failed' : 'completed',
          result_summary: supplierCheckResult,
          started_at: startedAt,
          finished_at: new Date().toISOString(),
        })
      } catch (error) {
        const errorMessage = error instanceof Error ? error.message : String(error)
        userResult.supplier_check = { error: errorMessage }
        await db.from('inventory_runs').insert({
          user_id: userId,
          run_type: 'supplier_check',
          status: 'failed',
          error_message: errorMessage,
          started_at: startedAt,
          finished_at: new Date().toISOString(),
        })
      }
    }

    if (!hasEnabledAction) {
      await runSupplierCheck()
      results.push(userResult)
      continue
    }

    // ユーザー要望(2026-09-25): 出品アカウントを複数運用し、それぞれ独立して
    // 在庫管理する。「混在しないよう細心の注意が必要」とのことなので、同期も
    // 取り下げも価格改定も、必ずセラーごとにトークンを分けて実行する。
    let accounts: InventorySellerAccount[] = []
    const tokens = new Map<string, string>()
    const authErrors: Array<{ seller: string; error: string }> = []
    let accessToken: string
    try {
      accounts = await listInventorySellerAccounts(db, userId)
      for (const account of accounts) {
        try {
          tokens.set(account.id, await resolveSellerAccountAccessToken(db, userId, account.id))
        } catch (error) {
          authErrors.push({ seller: sellerAccountLabel(account), error: error instanceof Error ? error.message : String(error) })
        }
      }
      if (authErrors.length > 0) userResult.auth_errors = authErrors
      // 出品アカウントが1件も接続されていない場合だけ、従来の単一トークンで動かす
      accessToken = tokens.size > 0
        ? tokens.values().next().value as string
        : await resolveInventoryAccessToken(db, userId, settings)
    } catch (error) {
      const errorMessage = error instanceof Error ? error.message : String(error)
      userResult.auth = { error: errorMessage }
      const now = new Date().toISOString()
      await db.from('inventory_runs').insert({
        user_id: userId,
        run_type: 'sync',
        status: 'failed',
        error_message: `トークン取得失敗: ${errorMessage}`,
        started_at: now,
        finished_at: now,
      })
      await runSupplierCheck()
      results.push(userResult)
      continue
    }

    // eBay同期を先に実行し、失敗時は古い在庫情報で後続操作を行わない
    // 在庫管理の対象セラー(接続済み)。1件もなければ従来どおり単一セラー扱い。
    // ユーザー要望(2026-09-30): CSV運用のみのセラーは、eBay APIを使う処理
    // (同期・取り下げ・価格改定)の対象から外す。仕入先チェックは引き続き行う。
    const csvOnlySellerIds = new Set(accounts.filter(a => a.inventory_mode === 'csv').map(a => a.id))
    if (csvOnlySellerIds.size > 0) userResult.csv_only_sellers = accounts.filter(a => a.inventory_mode === 'csv').map(a => a.seller_id)
    const syncTargets: Array<InventorySellerAccount | null> = accounts.filter(a => tokens.has(a.id) && a.inventory_mode !== 'csv')
    if (syncTargets.length === 0 && accounts.length === 0) syncTargets.push(null)
    const tokenFor = (account: InventorySellerAccount | null): string =>
      account ? (tokens.get(account.id) as string) : accessToken
    // 出品行のセラーに対応するトークン。セラーが分からない行は、対象セラーが
    // 1件のときだけそのトークンで扱い、複数運用しているときは触らない。
    const resolveListingToken = (sellerAccountId: string | null): string | null => {
      // CSV運用のセラーの出品は、APIで操作しない(CSV出力で反映する)
      if (sellerAccountId && csvOnlySellerIds.has(sellerAccountId)) return null
      if (sellerAccountId) return tokens.get(sellerAccountId) ?? null
      return syncTargets.length === 1 ? tokenFor(syncTargets[0]) : null
    }

    if (settings.ebay_auto_sync) {
      const startedAt = new Date().toISOString()
      // 実行時間(300秒)は全セラーで分け合う。単純に等分すると、出品0件の
      // セラーにも半分取られて既存セラーの一巡が遅くなるため(2026-09-26に
      // 695件が1回で回らなくなった)、出品件数に比例して配る。
      const listingCounts: number[] = []
      for (const account of syncTargets) {
        if (!account) { listingCounts.push(0); continue }
        const { count } = await db
          .from('inventory_active_listings')
          .select('id', { count: 'exact', head: true })
          .eq('user_id', userId)
          .eq('seller_account_id', account.id)
          .not('product_id', 'is', null)
        listingCounts.push(count ?? 0)
      }
      const budgets = allocateSyncBudgets(listingCounts, { maxItems: 800, fetchMs: SYNC_FETCH_BUDGET_MS })
      const share = syncTargets.length
      // 本番で確認した不具合(2026-10-25): 常に同じ順番で回していたため、
      // 時間切れになるのはいつも最後のセラー(akebono-32)だった。時間帯ごとに
      // 先頭を入れ替えて、取りこぼしが1つのセラーに集中しないようにする。
      // ただし「セラー未設定の古い抽出を誰のものとして扱うか」は順番で変えては
      // いけない(実行ごとに持ち主が入れ替わってしまう)ので、元の添字で判定する。
      const plan = syncTargets.map((account, index) => ({ account, budget: budgets[index], ownsUnassigned: index === 0 }))
      const rotation = plan.length > 0 ? RUN_SLOT_HOURS_JST.indexOf(slot) % plan.length : 0
      const orderedPlan = rotation > 0 ? [...plan.slice(rotation), ...plan.slice(0, rotation)] : plan
      const syncDeadline = Date.now() + SYNC_WALL_CLOCK_BUDGET_MS
      const syncResults: Record<string, unknown>[] = []
      try {
        // ユーザー要望: Kakehashiが出品したItemIDだけをGetItemで個別照会する。
        // 件数はKakehashiの出品数に比例するため、他ツールの出品数に左右されない。
        // 本番で確認した不具合(2026-09-22): 453件規模で 同期140秒 + 仕入先チェック120秒 +
        // 取り下げ で300秒に達し、価格改定が実行されなかった。同期はGetItemの並行数を
        // 上げて短縮し、各工程の時間予算を合計で300秒に収める。
        // 出品が1,000件を超えても300秒に収まるよう、1回あたりの照会件数を
        // 上限付きにして、続きは次の実行(3/9/15/21時)から再開する。
        // 本番で確認した不具合(2026-09-27): 1人目のセラーが失敗すると同期全体が
        // 止まり、2人目(akebono-32)の新規出品の発見まで進まなかった。
        // セラーごとに失敗を閉じ込めて、他のセラーは続行する。
        let lastError: string | null = null
        for (const { account, budget, ownsUnassigned } of orderedPlan) {
          const sellerLabel = account?.seller_id ?? 'セラー不明'
          const sellerStartedAt = new Date().toISOString()
          // 残り時間が足りないセラーは開始しない。黙って飛ばすと「同期されて
          // いないこと」に誰も気づけないため、必ず失敗として記録する。
          const remainingWallMs = syncDeadline - Date.now()
          if (remainingWallMs < SYNC_SELLER_MIN_WALL_MS) {
            const message = `${sellerLabel}: 同期の時間切れ(残り${Math.max(0, Math.round(remainingWallMs / 1000))}秒)で開始できなかった`
            lastError = message
            syncResults.push({ seller_id: account?.seller_id ?? null, skipped: 'no_time' })
            await db.from('inventory_runs').insert({
              user_id: userId,
              run_type: 'sync',
              status: 'failed',
              error_message: message,
              result_summary: { slot, seller_id: account?.seller_id ?? null, skipped: 'no_time' },
              started_at: sellerStartedAt,
              finished_at: new Date().toISOString(),
            })
            continue
          }
          // 実行記録を「開始時」に作る。同期の途中で実行時間の上限に達して
          // 関数が落とされても status:'running' の行が残り、消えずに見える。
          const { data: runRow, error: runInsertError } = await db
            .from('inventory_runs')
            .insert({
              user_id: userId,
              run_type: 'sync',
              status: 'running',
              result_summary: { slot, seller_id: account?.seller_id ?? null },
              started_at: sellerStartedAt,
            })
            .select('id')
            .maybeSingle()
          if (runInsertError) console.warn('[inventory-auto] 同期の実行記録を作れませんでした:', runInsertError.message)
          const runId = runRow?.id as string | undefined
          // 開始時の行が作れていればそれを更新し、作れていなければ改めて記録する
          const finishSyncRun = async (row: Record<string, unknown>) => {
            if (runId) await db.from('inventory_runs').update({ ...row, finished_at: new Date().toISOString() }).eq('id', runId)
            else await db.from('inventory_runs').insert({ user_id: userId, run_type: 'sync', started_at: sellerStartedAt, finished_at: new Date().toISOString(), ...row })
          }
          try {
          const syncResult = await syncKnownInventoryListings(db, userId, tokenFor(account), {
            fetchTotalTimeoutMs: budget.fetchTotalTimeoutMs,
            // 新規出品の発見はどのセラーでも必要なので、ここは均等に分ける
            discoveryTimeBudgetMs: Math.floor(SYNC_DISCOVERY_BUDGET_MS / share),
            getItemConcurrency: 8,
            maxItemsPerRun: budget.maxItemsPerRun,
            // 一覧取得が使えないセラー(他ツールの出品でページ上限を超えている
            // アカウント)だけに効く、個別照会の1回あたりの上限。
            // akebono-32 は1,023件で、先頭に回るのは4枠のうち2枠なので
            // 500件/回なら1日で一巡する。eBayの呼び出し実績は1日400〜700回
            // (GetItemは60回以下)で、上限5,000回に対して余裕がある。
            maxItemLookupsPerRun: SYNC_MAX_ITEM_LOOKUPS_PER_RUN,
            // eBayの1日の残り回数。セラーごとに読み直す(直前のセラーが使った
            // 分は flushEbayCallCounts で反映済み)。
            // 本番で確認した不具合(2026-12-28〜29): eBayの1日の枠(5,000回)は
            // GetItem・ReviseInventoryStatus など Trading API の呼び出し全部で
            // 共有されていた(アプリ全体の残りが全呼び出しで同じ値になる)。
            // 同期が残りを使い切ると、売り切れ品の取り下げが枠切れで失敗した
            // (毎日、枠が戻る17時JSTの直前)。取り下げ用に SYNC_RESERVE_FOR_DELIST
            // 回分を必ず残し、同期にはその残りだけを使わせる。
            maxEbayCallsThisRun: await remainingEbayCalls(db, userId, {
              callName: 'GetItem',
              reserved: SYNC_RESERVE_FOR_DELIST,
            }),
            cursorItemId: account ? account.inventory_sync_cursor_item_id : (settings.sync_cursor_item_id ?? null),
            sellerAccountId: account?.id ?? null,
            sellerSiteIds: account?.listing_site_ids ?? null,
            // 本番で起きた事故(2026-10-24): eBayの1日の上限(5,000回)を超え、
            // 価格改定1,282件のうち954件が失敗した。その日の GetItem は3,520回。
            // 手動同期には入っていた「直近に取得済みの出品は再照会しない」が
            // cronには無く、6時間ごとに毎回ぜんぶ引き直していた。
            // 実行枠は6時間おきなので、5時間以内に取得済みのものは飛ばす
            // (手動同期を挟んだときの二重取得も防げる)。
            skipFetchedWithinMs: 5 * 60 * 60 * 1000,
            // 一覧に無かった出品の個別確認は、手動同期と同じ件数に抑える
            maxMissingChecksPerRun: 60,
            // GetMyeBaySelling(1回200件)でまとめて更新し、eBayの呼び出し回数を抑える
            bulkRefresh: true,
            // 出品セラー未設定の古い抽出は、最初に接続したセラーのものとして扱う
            ownsUnassignedProducts: ownsUnassigned,
            // 複数サイトのセラー(akebono-32=UK/AU)は、残り時間を先頭のサイトから
            // 使い切るため後ろのサイトが取得されない。時間帯ごとに先頭を入れ替える。
            siteStartIndex: Math.max(0, RUN_SLOT_HOURS_JST.indexOf(slot)),
          })
          if (account) {
            await db.from('seller_accounts').update({ inventory_sync_cursor_item_id: syncResult.nextCursorItemId }).eq('id', account.id)
          } else {
            await db.from('inventory_settings').update({ sync_cursor_item_id: syncResult.nextCursorItemId }).eq('user_id', userId)
          }
          const summary = {
            // 自動実行の目印。二重起動の判定にも使う(手動同期と区別する)
            slot,
            seller_id: account?.seller_id ?? null,
            discovered: syncResult.discovered, ended: syncResult.ended, discovery_truncated: syncResult.discoveryTruncated,
            // 走査がどれだけ足りなかったかを残す。真偽値だけだと、読み切れた回と
            // 途中で終わった回の区別はつくが、量が分からず原因を誤認する。
            discovery_pages: syncResult.discoveryPagesFetched ?? null,
            discovery_total_pages: syncResult.discoveryTotalPages ?? null,
            discovery_error: syncResult.discoveryError ?? null,
            call_limited: syncResult.callLimited ?? false,
            bulk_items: syncResult.bulkItems ?? null,
            bulk_complete: syncResult.bulkComplete ?? null,
            bulk_error: syncResult.bulkError ?? null,
            // 一覧取得を見送った理由。黙って個別照会に落ちると、なぜ呼び出し
            // 回数の内訳が変わったのか後から分からなくなる。
            bulk_skipped: syncResult.bulkSkipped ?? null,
            // eBayの1日の残り回数に収めるため照会件数を減らした回
            call_budget_limited: syncResult.callBudgetLimited ?? false,
            processed: syncResult.processed, remaining: syncResult.nextCursorItemId ? syncResult.total - syncResult.processed : 0,
          }
          syncResults.push({ ...summary, total: syncResult.total, matched: syncResult.matched, unmanaged: syncResult.unmanaged })
          // 本番で確認した不具合(2026-10-22): 一覧取得が毎回時間切れし、残り時間が
          // 足りず個別照会も走らず、1件も更新できないまま status:'completed' で
          // 終わっていた。akebono-32 の479件が3日間更新されないまま誰も気づけ
          // なかったので、「対象があるのに1件も取れなかった」は失敗として残す。
          const fetchedNothing = syncResult.total > 0 && syncResult.matched === 0
          await flushEbayCallCounts(db, userId)
          await finishSyncRun({
            status: fetchedNothing ? 'failed' : 'completed',
            error_message: fetchedNothing
              ? `${sellerLabel}: 対象${syncResult.total}件のうち1件も取得できなかった${syncResult.bulkError ? ` (${syncResult.bulkError})` : ''}`
              : null,
            items_total: syncResult.total,
            items_matched: syncResult.matched,
            result_summary: summary,
          })
          } catch (error) {
            const message = error instanceof Error ? error.message : String(error)
            lastError = message
            syncResults.push({ seller_id: account?.seller_id ?? null, error: message })
            await finishSyncRun({
              status: 'failed',
              error_message: `${sellerLabel}: ${message}`,
              result_summary: { slot, seller_id: account?.seller_id ?? null, error: message },
            })
          }
        }
        userResult.sync = syncResults.length === 1 ? syncResults[0] : { sellers: syncResults }
        // すべてのセラーで失敗したときだけ、後続の操作を古い在庫情報で行わない
        if (lastError && syncResults.every(r => 'error' in r)) throw new Error(lastError)
      } catch (error) {
        const errorMessage = error instanceof Error ? error.message : String(error)
        userResult.sync = { error: errorMessage }
        await db.from('inventory_runs').insert({
          user_id: userId,
          run_type: 'sync',
          status: 'failed',
          error_message: errorMessage,
          started_at: startedAt,
          finished_at: new Date().toISOString(),
        })
        await runSupplierCheck()
        results.push(userResult)
        continue
      }
    }

    await flushEbayCallCounts(db, userId)

    // eBay同期後に仕入れ元を確認し、売り切れ・削除をquantity=0へ反映する。
    // この直後の既存取り下げ処理が同じcron実行内で対象を検出する。
    await runSupplierCheck()

    // 取り下げ
    // ユーザー要望: 「売り切れ即取り下げ」ONなら在庫0だけを条件にし、
    // OFFなら「在庫0 かつ N日経過」(N日経過取り下げがOFFなら行わない)。
    const delistEligibility = resolveDelistEligibility(settings)
    if (settings.auto_delist && delistEligibility.enabled) {
      // ユーザー要望: 他ツールで在庫管理中の出品を誤って取り下げないよう、
      // Kakehashiの商品に紐付いている出品だけを対象にする。
      // 取り下げ済み(delisted_at あり)は毎日繰り返さない。
      // 上限なしで引くと既定1,000行で黙って切られ、超過分が取り下げられない
      const listings = await selectAllRows<{
        ebay_item_id: string; product_id: string | null
        seller_account_id: string | null; site_id: string | null
      }>(() => {
        let delistQuery = onlyVerifiedSoldOut(db
          .from('inventory_active_listings')
          .select('ebay_item_id, product_id, seller_account_id, site_id')
          .eq('user_id', userId)
          .not('product_id', 'is', null)
          .eq('quantity', 0)
          .is('delisted_at', null))
        if (delistEligibility.cutoffIso) delistQuery = delistQuery.lte('start_time', delistEligibility.cutoffIso)
        return delistQuery.order('ebay_item_id')
      })

      const delistResults = []
      const quantityZeroEntries: Array<{ itemId: string; quantity: number; siteId: string | null; sellerAccountId: string | null }> = []
      // 出品したセラーのトークンで、そのサイトのSiteIDで呼ぶ。どのセラーの
      // 出品か分からない行は触らない(他アカウントの出品を取り下げないため)。
      let delistSkippedUnknownSeller = 0
      for (const l of listings) {
        const token = resolveListingToken(l.seller_account_id as string | null)
        if (!token) { delistSkippedUnknownSeller++; continue }
        const siteId = (l.site_id as string | null) ?? 'US'
        if (l.product_id) quantityZeroEntries.push({ itemId: l.ebay_item_id as string, quantity: 0, siteId, sellerAccountId: (l.seller_account_id as string | null) ?? null })
        else delistResults.push(await endItem(token, l.ebay_item_id, siteId))
      }
      // 4件ずつまとめて在庫0にする(件数が多くても時間内に終わるように)。
      // セラーが違うとトークンが違うため、セラー単位で送る。
      for (const [accountId, entries] of groupEntriesBySeller(quantityZeroEntries)) {
        const token = resolveListingToken(accountId)
        if (!token) continue
        delistResults.push(...(await reviseInventoryStatusBatch(token, entries)).results)
      }
      // 実行履歴のCSV出力用に1件ごとの結果を残す
      const delistItems = delistResults.map(r => ({
        ebay_item_id: r.itemId,
        action: quantityZeroEntries.some(e => e.itemId === r.itemId) ? 'Revise' : 'End',
        reason: 'sold_out',
        success: r.success,
        error: r.error ?? null,
      }))
      try {
        await markListingsDelisted(db, userId, delistResults.filter(r => r.success).map(r => r.itemId))
      } catch {
        // 記録の失敗で取り下げ結果自体は変わらないため続行する
      }
      userResult.delist = { total: delistResults.length, succeeded: delistResults.filter(r => r.success).length, immediate: delistEligibility.immediate, skipped_unknown_seller: delistSkippedUnknownSeller, items: delistItems }
      const delistRun = summarizeInventoryActionRun(delistResults)

      await db.from('inventory_runs').insert({
        user_id: userId, run_type: 'auto_delist', status: delistRun.status,
        error_message: delistRun.errorMessage,
        result_summary: userResult.delist,
        started_at: new Date().toISOString(), finished_at: new Date().toISOString(),
      })
    // ignore log errors
    }

    // 価格改定は別のcron(/api/cron/revise-price)が行う。
    //
    // 本番で確認した不具合(2026-10-23): ここに置いていたときは、上の
    // 同期・仕入先チェック・取り下げで236〜275秒(実測4回)を使い切り、
    // 300秒の上限に当たって記録を書く前に強制終了していた。
    // 「価格改定を自動実行する」をONにしても auto_revise_price の記録が
    // 1件も残らず、設定を見ても原因が分からない形だった。
    // 工程の順番を入れ替えても時間の押し付け合いになるだけなので分離した。

    // 積み上げ
    if (settings.auto_stack && settings.payment_profile_name && settings.shipping_profile_name && settings.return_profile_name) {
      const stackingItems = await selectAllRows<{ ebay_item_id: string; new_source_url: string | null }>(() => db
        .from('inventory_stacking')
        .select('ebay_item_id, new_source_url')
        .eq('user_id', userId)
        .eq('is_excluded', false)
        .not('new_source_url', 'is', null)
        .order('ebay_item_id'))

      const ebayItemIds = stackingItems.map(s => s.ebay_item_id)
      // ItemIDを100件超まとめて .in() に渡すとURLが長すぎて400になる
      const listings = await selectInChunks<{
        ebay_item_id: string; title: string | null
        current_price: number | null; product_id: string | null
      }>(() => db
        .from('inventory_active_listings')
        .select('ebay_item_id, title, current_price, product_id')
        .eq('user_id', userId)
        .eq('quantity', 0), 'ebay_item_id', ebayItemIds)

      const listingMap = new Map(listings.map(l => [l.ebay_item_id, l]))
      const productIds = listings.filter(l => l.product_id).map(l => l.product_id as string)
      const productMap = new Map<string, { ebay_category_id: string | null; ebay_title: string | null; ebay_price: number | null; description: string | null }>()
      if (productIds.length > 0) {
        const products = await selectByIds<{ id: string; ebay_category_id: string | null; ebay_title: string | null; ebay_price: number | null; description: string | null }>(
          db, 'products', 'id, ebay_category_id, ebay_title, ebay_price, description', productIds,
        )
        for (const p of products) productMap.set(p.id, p)
      }

      const stackResults = []
      for (const s of stackingItems) {
        const listing = listingMap.get(s.ebay_item_id)
        if (!listing) continue
        const product = listing.product_id ? productMap.get(listing.product_id) : null
        const r = await addFixedPriceItem(accessToken, {
          title: product?.ebay_title ?? listing.title ?? '',
          price: product?.ebay_price ?? listing.current_price ?? 0,
          categoryId: product?.ebay_category_id ?? '1',
          description: product?.description ?? '',
          pictureUrls: [],
          sku: `stack_${s.ebay_item_id}_${Date.now()}`,
          paymentProfileName: settings.payment_profile_name,
          returnProfileName: settings.return_profile_name,
          shippingProfileName: settings.shipping_profile_name,
        })
        stackResults.push(r)
        if (r.success) {
          await db.from('inventory_stacking')
            .update({ new_source_url: null, note: `stacked:${r.itemId}`, updated_at: new Date().toISOString() })
            .eq('user_id', userId).eq('ebay_item_id', s.ebay_item_id)
        }
      }
      userResult.stack = { total: stackResults.length, succeeded: stackResults.filter(r => r.success).length }
      const stackRun = summarizeInventoryActionRun(stackResults)

      await db.from('inventory_runs').insert({
        user_id: userId, run_type: 'auto_stack', status: stackRun.status,
        error_message: stackRun.errorMessage,
        result_summary: userResult.stack,
        started_at: new Date().toISOString(), finished_at: new Date().toISOString(),
      })
    // ignore log errors
    }

    // eBayの呼び出し回数を記録する(利用状況の表示に使う)
    await flushEbayCallCounts(db, userId)
    results.push(userResult)
  }

  return NextResponse.json({ ok: true, processed: results.length, results })
}
