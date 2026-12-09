// 本番で確認した不具合(2026-12-09): 11/16に取り込んだ出品レポートCSVは、
// 11/4時点のものとほぼ同じ件数(3,592件)で、11/5〜11/14に出品した商品が
// 載っていなかった。取り込みは「セラー×サイトの在庫を全部消して、CSVにある
// 分だけ入れ直す」方式なので、載っていない出品は黙って在庫管理から消え、
// その商品は「出品中」のまま仕入先チェックも自動取り下げも受けなくなった
// (売れた商品の在庫が切れても気づけなかった)。
//
// レポートの最新の出品日より後に出品されたものは、そのレポートが作られた
// 時点で存在しなかった可能性が高い。消さずに残す。

export function newestStartTimeMs(listings: Array<{ startTime?: string | null }>): number | null {
  let newest: number | null = null
  for (const listing of listings) {
    const ms = listing.startTime ? Date.parse(listing.startTime) : NaN
    if (Number.isFinite(ms) && (newest === null || ms > newest)) newest = ms
  }
  return newest
}

/** レポートに載っていない既存の行のうち、レポートより後に出品されたもの */
export function rowsListedAfterReport<Row extends { ebay_item_id: string | null; start_time: string | null }>(
  existing: Row[],
  reportItemIds: Set<string>,
  reportNewestStartMs: number | null,
): Row[] {
  if (reportNewestStartMs === null) return []
  return existing.filter((row) => {
    if (!row.ebay_item_id || reportItemIds.has(String(row.ebay_item_id))) return false
    const startMs = row.start_time ? Date.parse(row.start_time) : NaN
    return Number.isFinite(startMs) && startMs > reportNewestStartMs
  })
}
