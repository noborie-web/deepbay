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

  it('ヤフオクはキーワード・除外・価格・状態を読み取る', () => {
    const url = `https://auctions.yahoo.co.jp/search/search?p=${encodeURIComponent('レア')}&ve=${encodeURIComponent('ジャンク')}&min=5000&max=50000&istatus=1%2C2&fixed=1`
    expect(buildExtractionMemo(url)).toBe('レア / -ジャンク / ¥5,000〜50,000 / 未使用・中古')
  })

  it('Yahoo!フリマはパスのキーワード・価格・状態・売り切れを読み取る', () => {
    const url = `https://paypayfleamarket.yahoo.co.jp/search/${encodeURIComponent('メガドライブ ソフト')}?open=1&minPrice=5000&maxPrice=50000&conditions=NEW,USED20&sold=1`
    expect(buildExtractionMemo(url)).toBe('メガドライブ ソフト / ¥5,000〜50,000 / 新品、未使用・目立った傷や汚れなし / 売り切れ')
  })

  it('対象外のサイト・条件なし・URLでないものは null', () => {
    expect(buildExtractionMemo('https://example.com/search?keyword=a')).toBeNull()
    expect(buildExtractionMemo('https://auctions.yahoo.co.jp/category/list/2084064354?auccat=2084064354')).toBeNull()
    expect(buildExtractionMemo(`${BASE}category_id=139973`)).toBeNull()
    expect(buildExtractionMemo('amazon:asin-list:317')).toBeNull()
  })

  it('長すぎるメモは省略する', () => {
    const memo = buildExtractionMemo(`${BASE}keyword=${'あ'.repeat(200)}`)
    expect(memo?.length).toBe(120)
    expect(memo?.endsWith('…')).toBe(true)
  })
})

describe('フリマのカテゴリ一覧URLのメモ', () => {
  it('/category/ のURLでもカテゴリ名が付く', async () => {
    const { yahooCategoryLabel } = await import('../lib/extraction-memo')
    const label = yahooCategoryLabel('https://paypayfleamarket.yahoo.co.jp/category/2511/2161', [
      { rawData: { categoryPath: ['ゲーム、おもちゃ', 'ゲーム'] } },
    ])
    expect(label).toBe('ゲーム、おもちゃ ゲーム')
  })
})
