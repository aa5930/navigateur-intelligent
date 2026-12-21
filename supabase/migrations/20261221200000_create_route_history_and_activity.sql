create table if not exists public.tours (
  id uuid primary key default gen_random_uuid(),
  user_id uuid not null references auth.users(id) on delete cascade,
  title text not null default 'Tournée',
  plan_day text,
  departure_time text,
  source_text text,
  status text not null default 'draft' check (status in ('draft','in_progress','completed','cancelled')),
  created_at timestamptz not null default now(),
  updated_at timestamptz not null default now(),
  unique (id, user_id)
);

create table if not exists public.tour_stops (
  id uuid primary key default gen_random_uuid(),
  tour_id uuid not null,
  user_id uuid not null references auth.users(id) on delete cascade,
  position integer not null check (position >= 0),
  kind text not null check (kind in ('Chargement','Livraison','Retour au dépôt','Étape')),
  place text not null,
  detail text,
  completed_at timestamptz,
  created_at timestamptz not null default now(),
  constraint tour_stops_tour_owner_fk
    foreign key (tour_id, user_id)
    references public.tours(id, user_id) on delete cascade,
  unique (tour_id, position)
);

create table if not exists public.activity_events (
  id uuid primary key default gen_random_uuid(),
  user_id uuid not null references auth.users(id) on delete cascade,
  event_type text not null check (event_type in ('login','tour_created','tour_completed')),
  metadata jsonb not null default '{}'::jsonb,
  created_at timestamptz not null default now()
);

create index if not exists tours_user_created_idx on public.tours (user_id, created_at desc);
create index if not exists tour_stops_tour_position_idx on public.tour_stops (tour_id, position);
create index if not exists tour_stops_tour_user_idx on public.tour_stops (tour_id, user_id);
create index if not exists tour_stops_user_idx on public.tour_stops (user_id);
create index if not exists activity_events_user_created_idx on public.activity_events (user_id, created_at desc);

alter table public.tours enable row level security;
alter table public.tour_stops enable row level security;
alter table public.activity_events enable row level security;

create policy "Users can read their own tours" on public.tours
  for select to authenticated using ((select auth.uid()) = user_id);
create policy "Users can create their own tours" on public.tours
  for insert to authenticated with check ((select auth.uid()) = user_id);
create policy "Users can update their own tours" on public.tours
  for update to authenticated using ((select auth.uid()) = user_id)
  with check ((select auth.uid()) = user_id);
create policy "Users can delete their own tours" on public.tours
  for delete to authenticated using ((select auth.uid()) = user_id);

create policy "Users can read their own tour stops" on public.tour_stops
  for select to authenticated using ((select auth.uid()) = user_id);
create policy "Users can create their own tour stops" on public.tour_stops
  for insert to authenticated with check ((select auth.uid()) = user_id);
create policy "Users can update their own tour stops" on public.tour_stops
  for update to authenticated using ((select auth.uid()) = user_id)
  with check ((select auth.uid()) = user_id);
create policy "Users can delete their own tour stops" on public.tour_stops
  for delete to authenticated using ((select auth.uid()) = user_id);

create policy "Users can read their own activity" on public.activity_events
  for select to authenticated using ((select auth.uid()) = user_id);
create policy "Users can record their own activity" on public.activity_events
  for insert to authenticated with check ((select auth.uid()) = user_id);

grant select, insert, update, delete on public.tours to authenticated;
grant select, insert, update, delete on public.tour_stops to authenticated;
grant select, insert on public.activity_events to authenticated;

create or replace function public.set_tours_updated_at()
returns trigger language plpgsql set search_path = ''
as $$
begin
  new.updated_at = now();
  return new;
end;
$$;

create trigger set_tours_updated_at
before update on public.tours
for each row execute function public.set_tours_updated_at();
