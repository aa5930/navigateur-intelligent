-- Persisted, centrally managed map coordinates and arrival radii.
create table if not exists public.map_points (
  id uuid primary key default gen_random_uuid(),
  name text not null,
  kind text not null check (kind in ('Dépôt','Chargement','Livraison')),
  latitude double precision not null check (latitude between -90 and 90),
  longitude double precision not null check (longitude between -180 and 180),
  radius_m integer not null default 100 check (radius_m between 10 and 20000),
  updated_at timestamptz not null default now(),
  unique (kind, name)
);
alter table public.map_points enable row level security;
grant select on public.map_points to anon, authenticated;
grant insert, update, delete on public.map_points to authenticated;
drop policy if exists "map points readable by all" on public.map_points;
create policy "map points readable by all" on public.map_points
  for select to anon, authenticated using (true);
drop policy if exists "map points editable by admins" on public.map_points;
create policy "map points editable by admins" on public.map_points
  for all to authenticated
  using ((auth.jwt() -> 'app_metadata' ->> 'role') = 'admin')
  with check ((auth.jwt() -> 'app_metadata' ->> 'role') = 'admin');
