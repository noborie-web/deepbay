import { describe, expect, it } from 'vitest'
import { categoryIdFromUrl, categoryLabelFromItem } from '@/lib/mercari-category-label'
import { buildExtractionMemo } from '@/lib/extraction-memo'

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
