create index if not exists tour_stops_tour_user_idx
  on public.tour_stops (tour_id, user_id);
create index if not exists tour_stops_user_idx
  on public.tour_stops (user_id);

create or replace function public.set_tours_updated_at()
returns trigger
language plpgsql
set search_path = ''
as $$
begin
  new.updated_at = now();
  return new;
end;
$$;

drop trigger if exists set_tours_updated_at on public.tours;
create trigger set_tours_updated_at
before update on public.tours
for each row execute function public.set_tours_updated_at();
