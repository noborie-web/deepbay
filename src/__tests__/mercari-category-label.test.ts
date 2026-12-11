import { describe, expect, it } from 'vitest'
import { categoryIdFromUrl, categoryLabelFromItem } from '@/lib/mercari-category-label'
import { buildExtractionMemo, yahooCategoryLabel } from '@/lib/extraction-memo'

const item = {
  item_category_ntiers: { id: 7188, name: 'ソフト', parent_category_name: 'スーパーファミコン' },
  parent_categories_ntiers: [{ id: 76, name: 'テレビゲーム' }, { id: 7187, name: 'スーパーファミコン' }],
}
const url = 'https://jp.mercari.com/search?category_id=7188&price_min=5000'

describe('メルカリのカテゴリ名をメモに入れる', () => {
  it('機種まで分かる名前にする', () => {
    expect(categoryLabelFromItem(item, '7188')).toBe('スーパーファミコン ソフト')
    expect(categoryLabelFromItem(item, '7187')).toBe('スーパーファミコン')
    expect(categoryLabelFromItem(item, '9999')).toBeNull()
  })

  it('カテゴリが1つの検索だけを対象にする', () => {
    expect(categoryIdFromUrl(url)).toBe('7188')
    expect(categoryIdFromUrl('https://jp.mercari.com/search?category_id=1%2C2')).toBeNull()
    expect(categoryIdFromUrl('https://auctions.yahoo.co.jp/search?category_id=1')).toBeNull()
  })

  it('メモの先頭に置く', () => {
    expect(buildExtractionMemo(url, 'スーパーファミコン ソフト')).toBe('スーパーファミコン ソフト / ¥5,000〜')
    expect(buildExtractionMemo(url, null)).toBe('¥5,000〜')
  })
})

describe('ヤフオク・Yahoo!フリマのカテゴリ名', () => {
  const auction = 'https://auctions.yahoo.co.jp/category/list/123/'
  const flea = 'https://paypayfleamarket.yahoo.co.jp/search?categoryIds=1,2'
  const product = (host: string, ...categoryPath: string[]) => ({ sourceUrl: `https://${host}/x`, categoryPath })

  it('末尾2階層を名前にし、混ざったフリマの商品は見ない', () => {
    const label = yahooCategoryLabel(auction, [
      product('auctions.yahoo.co.jp', 'ゲーム', 'スーパーファミコン', 'ソフト'),
      product('paypayfleamarket.yahoo.co.jp', 'その他'),
    ])
    expect(label).toBe('スーパーファミコン ソフト')
    expect(buildExtractionMemo(auction, label)).toBe('スーパーファミコン ソフト')
  })

  it('上の階層で検索したときは共通する階層まで', () => {
    expect(yahooCategoryLabel(flea, [
      product('paypayfleamarket.yahoo.co.jp', 'ゲーム', 'テレビゲーム', 'A'),
      product('paypayfleamarket.yahoo.co.jp', 'ゲーム', 'テレビゲーム', 'B'),
    ])).toBe('ゲーム テレビゲーム')
  })

  it('ゲームソフトは機種名が分かる形にする', () => {
    expect(yahooCategoryLabel(auction, [
      product('auctions.yahoo.co.jp', 'テレビゲーム', 'スーパーファミコン', 'タイトル'),
    ])).toBe('スーパーファミコン ソフト')
    expect(yahooCategoryLabel(auction, [
      product('auctions.yahoo.co.jp', 'スーパーファミコン', 'タイトル', 'スポーツ、その他', 'その他'),
    ])).toBe('スーパーファミコン ソフト(スポーツ、その他・その他)')
  })

  it('カテゴリで絞っていない検索には付けない', () => {
    expect(yahooCategoryLabel('https://auctions.yahoo.co.jp/search/search?p=a', [
      product('auctions.yahoo.co.jp', 'ゲーム'),
    ])).toBeNull()
  })
})
