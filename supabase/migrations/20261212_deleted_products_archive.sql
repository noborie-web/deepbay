-- 削除した商品の控え(2026-12-12)。
-- 出品後に商品が削除されると、ラベル(kakehashi_<商品ID>)から仕入先が分からなくなり、
-- 在庫チェックもできなくなる事故が繰り返し起きた。どの経路で削除しても行全体を残す。
create table if not exists public.deleted_products (
  id uuid primary key,
  user_id uuid not null,
  data jsonb not null,
  deleted_at timestamptz not null default now()
);
alter table public.deleted_products enable row level security;

create or replace function public.kakehashi_archive_deleted_product()
returns trigger language plpgsql security definer set search_path = public as $$
begin
  insert into deleted_products (id, user_id, data)
  values (old.id, old.user_id, to_jsonb(old))
  on conflict (id) do update set data = excluded.data, deleted_at = now();
  return old;
end $$;

drop trigger if exists products_archive_on_delete on public.products;
create trigger products_archive_on_delete before delete on public.products
  for each row execute function public.kakehashi_archive_deleted_product();

-- 出品中のラベルが指す商品が削除済みなら、控えから戻す(抽出には属さない)。
create or replace function public.kakehashi_revive_deleted_products(p_user uuid, p_ids uuid[])
returns integer language plpgsql security definer set search_path = public as $$
declare n integer;
begin
  insert into products
  select (jsonb_populate_record(null::products, d.data || jsonb_build_object(
    'extraction_id', null,
    'listing_csv_exported_at', coalesce(d.data->>'listing_csv_exported_at', now()::text),
    'updated_at', now()))).*
  from deleted_products d
  where d.user_id = p_user and d.id = any(p_ids)
  on conflict (id) do nothing;
  get diagnostics n = row_count;
  return n;
end $$;

revoke all on function public.kakehashi_archive_deleted_product() from public, anon, authenticated;
revoke all on function public.kakehashi_revive_deleted_products(uuid, uuid[]) from public, anon, authenticated;
grant execute on function public.kakehashi_revive_deleted_products(uuid, uuid[]) to service_role;
