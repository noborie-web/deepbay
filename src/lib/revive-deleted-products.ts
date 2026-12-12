import type { SupabaseClient } from '@supabase/supabase-js'

// 出品中のラベルが指す商品が削除されていた場合に、控え(deleted_products)から戻す。
// 失敗しても取り込み・同期は続ける(戻せないだけで、従来どおり未紐付けになる)。
export async function reviveDeletedProducts(db: SupabaseClient, userId: string, ids: string[]): Promise<void> {
  if (ids.length === 0) return
  try {
    const { error } = await db.rpc('kakehashi_revive_deleted_products', { p_user: userId, p_ids: ids })
    if (error) console.error('revive deleted products failed:', error.message)
  } catch (error) {
    console.error('revive deleted products failed:', error instanceof Error ? error.message : error)
  }
}
