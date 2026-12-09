import { describe, expect, it } from 'vitest'
import { newestStartTimeMs, rowsListedAfterReport } from '@/lib/inventory-upload-keep'

// 本番で確認した不具合(2026-12-09): 古い出品レポートの取り込みで、
// レポートより後に出品した商品が在庫管理から消えた。

describe('newestStartTimeMs', () => {
  it('一番新しい出品日を返す。日付が無ければ null', () => {
    expect(newestStartTimeMs([
      { startTime: '2026-11-03T10:00:00Z' },
      { startTime: '2026-11-04T08:00:00Z' },
      { startTime: null },
    ])).toBe(Date.parse('2026-11-04T08:00:00Z'))
    expect(newestStartTimeMs([{ startTime: null }, {}])).toBeNull()
  })
})

describe('rowsListedAfterReport', () => {
  const reportNewest = Date.parse('2026-11-04T08:00:00Z')
  const rows = [
    { ebay_item_id: 'A', start_time: '2026-11-07T00:00:00Z' }, // レポート後に出品・未掲載 → 残す
    { ebay_item_id: 'B', start_time: '2026-10-01T00:00:00Z' }, // レポート前・未掲載 → 終了とみなして消す
    { ebay_item_id: 'C', start_time: '2026-11-07T00:00:00Z' }, // レポートに載っている → 入れ直すので残さない
    { ebay_item_id: 'D', start_time: null },                   // 出品日が不明 → 消す(従来どおり)
  ]

  it('レポートに載っていないのにレポートより後に出品された行だけ残す', () => {
    expect(rowsListedAfterReport(rows, new Set(['C']), reportNewest).map((r) => r.ebay_item_id)).toEqual(['A'])
  })

  it('レポートの出品日が分からないときは何も残さない', () => {
    expect(rowsListedAfterReport(rows, new Set(), null)).toEqual([])
  })
})
