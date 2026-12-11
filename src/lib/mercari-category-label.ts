// ユーザー要望(2026-12-11): カテゴリ検索の抽出は、リスト名もメモも同じ
// 「ソフト」になり区別できない。「スーパーファミコン ソフト」のように
// 機種まで分かるようにしたい。
//
// 検索URLにはカテゴリ番号(category_id)しか無く、公開されている一覧APIは
// 古くて新しい番号(7188 など)を含まない。商品の詳細には番号・名前・親の
// 名前がそろっているので、取得した商品を1件引いて名前にする。
import { generateDPoP, getDPoPContext } from '@/lib/scrapers/mercari-dpop'

const MAX_LOOKUPS = 3

interface Category {
  id?: number | string
  name?: string
  parent_category_name?: string
}

interface ItemCategories {
  item_category_ntiers?: Category
  item_category?: Category
  parent_categories_ntiers?: Category[]
}

export function categoryIdFromUrl(url: string): string | null {
  try {
    const parsed = new URL(url)
    if (!/(^|\.)mercari\.com$/i.test(parsed.hostname)) return null
    const ids = parsed.searchParams.getAll('category_id').flatMap((v) => v.split(',')).filter(Boolean)
    // 複数カテゴリの検索は、1件の商品からは全部の名前が分からないので付けない
    return ids.length === 1 ? ids[0] : null
  } catch {
    return null
  }
}

export function categoryLabelFromItem(item: ItemCategories, categoryId: string): string | null {
  const leaf = item.item_category_ntiers ?? item.item_category
  if (leaf && String(leaf.id) === categoryId) {
    return [leaf.parent_category_name, leaf.name].filter(Boolean).join(' ') || null
  }
  // 上の階層で検索したときは、その階層の名前
  const parent = item.parent_categories_ntiers?.find((c) => String(c.id) === categoryId)
  return parent?.name ?? null
}

export async function fetchMercariCategoryLabel(
  url: string,
  items: Array<{ sourceItemId?: string | null }>,
): Promise<string | null> {
  const categoryId = categoryIdFromUrl(url)
  if (!categoryId) return null
  // メルカリShopsの商品は別のAPIなので使わない
  const itemIds = items.map((i) => i.sourceItemId ?? '').filter((id) => /^m\d+$/.test(id)).slice(0, MAX_LOOKUPS)
  for (const itemId of itemIds) {
    try {
      const endpoint = `https://api.mercari.jp/items/get?id=${itemId}`
      const res = await fetch(endpoint, {
        headers: { 'X-Platform': 'web', DPoP: await generateDPoP(endpoint, 'GET', await getDPoPContext()) },
        signal: AbortSignal.timeout(5000),
      })
      if (!res.ok) continue
      const json = (await res.json()) as { data?: ItemCategories }
      const label = json.data ? categoryLabelFromItem(json.data, categoryId) : null
      if (label) return label
    } catch {
      // メモは補助情報。取れなくても抽出は完了させる。
    }
  }
  return null
}
