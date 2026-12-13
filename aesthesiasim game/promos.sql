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

-- ---------- Uploaded product images (Supabase Storage) ----------
-- A public bucket: anyone can view the images, only admins can upload or delete.
insert into storage.buckets (id, name, public, file_size_limit, allowed_mime_types)
values ('promos', 'promos', true, 2097152, array['image/jpeg','image/png','image/webp'])
on conflict (id) do update set public = true, file_size_limit = excluded.file_size_limit, allowed_mime_types = excluded.allowed_mime_types;

drop policy if exists "promos images: admin upload" on storage.objects;
create policy "promos images: admin upload" on storage.objects
  for insert to authenticated with check (bucket_id = 'promos' and public.is_admin());

drop policy if exists "promos images: admin update" on storage.objects;
create policy "promos images: admin update" on storage.objects
  for update to authenticated using (bucket_id = 'promos' and public.is_admin());

drop policy if exists "promos images: admin delete" on storage.objects;
create policy "promos images: admin delete" on storage.objects
  for delete to authenticated using (bucket_id = 'promos' and public.is_admin());
