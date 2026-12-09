import { describe, expect, it } from 'vitest'
import { buildExtractionMemo } from '@/lib/extraction-memo'

// ユーザー要望(2026-12-09): メモにメルカリの検索条件を自動で入れる。
const BASE = 'https://jp.mercari.com/search?'

describe('buildExtractionMemo', () => {
  it('キーワード・除外・価格・状態・送料を読み取る', () => {
    const url = `${BASE}keyword=${encodeURIComponent('メガドライブ ソフト')}&exclude_keyword=${encodeURIComponent('まとめ売り セット')}&price_min=5000&price_max=50000&item_condition_id=3,4&shipping_payer_id=1&status=on_sale`
    expect(buildExtractionMemo(url)).toBe(
      'メガドライブ ソフト / -まとめ売り セット / ¥5,000〜50,000 / 目立った傷や汚れなし・やや傷や汚れあり / 送料込み(出品者負担)',
    )
  })

  it('販売中のみ(既定)は書かず、売り切れを含むときは書く', () => {
    expect(buildExtractionMemo(`${BASE}keyword=a&status=on_sale`)).toBe('a')
    expect(buildExtractionMemo(`${BASE}keyword=a&status=on_sale&status=sold_out`)).toBe('a / 売り切れ')
  })

  it('価格は片側だけでも書く', () => {
    expect(buildExtractionMemo(`${BASE}keyword=a&price_min=3000`)).toBe('a / ¥3,000〜')
    expect(buildExtractionMemo(`${BASE}keyword=a&price_max=9000`)).toBe('a / 〜¥9,000')
  })

  it('メルカリ以外・条件なし・URLでないものは null', () => {
    expect(buildExtractionMemo('https://auctions.yahoo.co.jp/search/search?p=a')).toBeNull()
    expect(buildExtractionMemo(`${BASE}category_id=139973`)).toBeNull()
    expect(buildExtractionMemo('amazon:asin-list:317')).toBeNull()
  })

  it('長すぎるメモは省略する', () => {
    const memo = buildExtractionMemo(`${BASE}keyword=${'あ'.repeat(200)}`)
    expect(memo?.length).toBe(120)
    expect(memo?.endsWith('…')).toBe(true)
  })
})
