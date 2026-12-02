import { NextRequest, NextResponse } from 'next/server'
import { createClient as createServiceClient } from '@supabase/supabase-js'
import { runQuickSupplierCheck } from '@/lib/inventory-quick-check'

// ユーザー要望(出品1,000件超への備え): メルカリ等(Yahoo!フリマ以外)の仕入先も
// 15分ごとに確認して、売り切れを早く検知する。日次の在庫管理(1回約65件)だけでは
// 1,000件の一巡に2週間以上かかるため。
// Yahoo!フリマは専用の flea-check(12件/15分)が担当するので対象外。
// 仕入先URLが無い商品(source_site='ebay')も対象外。
//
// 実測(2026-12-02): 1回40件・予算40秒で、実際に確認できるのは平均29件(残りは
// 時間切れで次回へ)。メルカリ・ヤフオク4,378件の一巡に約33〜37時間かかり、
// 仕入先が買えなくなってから取り下げるまでに最大その時間がかかっていた。
// VercelをProにして関数の上限が300秒になったので、1回100件・予算150秒に広げる
// (一巡は約11時間になる見込み)。メルカリへのアクセスが約3.5倍になるので、
// まず控えめにし、429が増えないか見ながら上げる。429は売り切れ扱いにせず
// 次回に回すので、制限されても誤って取り下げることはない。
export const maxDuration = 300

const BATCH = 100
const TIME_BUDGET_MS = 150_000
const EXCLUDED_SITES = ['yahoo_flea', 'ebay']

export async function GET(req: NextRequest) {
  const authHeader = req.headers.get('authorization')
  if (authHeader !== `Bearer ${process.env.CRON_SECRET}`) {
    return NextResponse.json({ error: 'Unauthorized' }, { status: 401 })
  }
  const db = createServiceClient(process.env.NEXT_PUBLIC_SUPABASE_URL!, process.env.SUPABASE_SERVICE_ROLE_KEY!)
  const results = await runQuickSupplierCheck(db, {
    batchSize: BATCH,
    timeBudgetMs: TIME_BUDGET_MS,
    runType: 'supplier_quick_check',
    excludeSourceSites: EXCLUDED_SITES,
    lastAtColumn: 'supplier_quick_check_last_at',
  })
  return NextResponse.json({ ok: true, results })
}
