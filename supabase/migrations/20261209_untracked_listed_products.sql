-- 「出品中」なのに在庫管理に行が無い商品(2026-12-09)。
-- 古い出品レポートの取り込みで在庫の行が消えると、商品だけが「出品中」のまま残り、
-- 仕入先チェックも自動取り下げも受けない。同期がSKUで探し直せるよう一覧を返す。
create or replace function public.kakehashi_untracked_listed_products(p_user uuid, p_limit integer)
returns table (id uuid, listed_at timestamptz)
language sql
stable
set search_path = public
as $$
  select p.id, p.listed_at
  from products p
  where p.user_id = p_user
    and p.listing_status = 'listed'
    and p.ebay_item_id is not null
    and p.listed_at is not null
    and not exists (select 1 from inventory_active_listings l where l.product_id = p.id)
  order by p.listed_at desc
  limit greatest(p_limit, 0)
$$;
