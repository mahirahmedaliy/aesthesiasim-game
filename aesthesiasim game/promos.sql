-- ============================================================
-- "Other products" banner on the main menu
-- Run once in Supabase → SQL Editor. Safe to run again.
-- Everyone can read the visible items; only admins can add,
-- edit, hide or delete them (from the in-game Admin dashboard).
-- ============================================================
create table if not exists public.promos (
  id          bigint generated always as identity primary key,
  title       text not null check (char_length(title) between 1 and 80),
  body        text check (char_length(body) <= 200),
  image_url   text check (image_url is null or image_url ~* '^https://'),
  link_url    text check (link_url  is null or link_url  ~* '^https://'),
  active      boolean not null default true,
  sort        integer not null default 0,
  created_at  timestamptz not null default now()
);

alter table public.promos enable row level security;
grant select on public.promos to anon, authenticated;
grant insert, update, delete on public.promos to authenticated;   -- the policies below let only admins through

drop policy if exists "promos: read visible or admin" on public.promos;
create policy "promos: read visible or admin" on public.promos
  for select using (active or public.is_admin());

drop policy if exists "promos: admin insert" on public.promos;
create policy "promos: admin insert" on public.promos
  for insert with check (public.is_admin());

drop policy if exists "promos: admin update" on public.promos;
create policy "promos: admin update" on public.promos
  for update using (public.is_admin()) with check (public.is_admin());

drop policy if exists "promos: admin delete" on public.promos;
create policy "promos: admin delete" on public.promos
  for delete using (public.is_admin());
