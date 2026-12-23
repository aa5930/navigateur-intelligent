-- One-time enrollment of the first administrator browser/device.
create table if not exists public.admin_device_activation (
  id smallint primary key check (id = 1),
  code_hash text not null,
  consumed_at timestamptz
);
insert into public.admin_device_activation(id, code_hash)
values (1, 'd130109d60b136c7701c3648b03d1cde824b81fad4317a814813ad3d9fcb9472')
on conflict (id) do nothing;

create table if not exists public.admin_devices (
  token_hash text primary key,
  user_id uuid not null references auth.users(id) on delete cascade,
  device_name text not null,
  created_at timestamptz not null default now(),
  last_used_at timestamptz not null default now(),
  revoked_at timestamptz
);
alter table public.admin_devices enable row level security;
revoke all on public.admin_devices from public, anon, authenticated;
alter table public.admin_device_activation enable row level security;
revoke all on public.admin_device_activation from public, anon, authenticated;

create or replace function public.admin_enroll_device(p_activation_code text, p_token_hash text, p_device_name text)
returns boolean language plpgsql security definer set search_path to 'public','extensions'
as $$
declare consumed timestamptz;
begin
  if auth.uid() is null or p_activation_code is null or length(p_activation_code) > 200
     or p_token_hash !~ '^[a-f0-9]{64}$' or length(trim(coalesce(p_device_name,''))) = 0 then
    return false;
  end if;
  select consumed_at into consumed from public.admin_device_activation
    where id=1 and code_hash=encode(extensions.digest(convert_to(p_activation_code,'UTF8'),'sha256'),'hex')
    for update;
  if not found or consumed is not null then return false; end if;
  update public.admin_device_activation set consumed_at=now() where id=1;
  insert into public.admin_devices(token_hash,user_id,device_name)
    values(p_token_hash,auth.uid(),left(trim(p_device_name),80));
  return true;
end; $$;

create or replace function public.admin_device_check(p_token text)
returns boolean language plpgsql security definer set search_path to 'public','extensions'
as $$
declare affected bigint;
begin
  if auth.uid() is null or p_token is null or length(p_token)>200 then return false; end if;
  update public.admin_devices set last_used_at=now()
    where token_hash=encode(extensions.digest(convert_to(p_token,'UTF8'),'sha256'),'hex')
      and user_id=auth.uid() and revoked_at is null;
  get diagnostics affected = row_count;
  return affected > 0;
end; $$;

create or replace function public.admin_device_list_map_points(p_token text)
returns setof public.map_points language plpgsql security definer set search_path to 'public','extensions'
as $$
begin
  if not public.admin_device_check(p_token) then raise exception 'Appareil administrateur non autorisé'; end if;
  return query select * from public.map_points order by kind,name;
end; $$;

create or replace function public.admin_device_upsert_map_point(
 p_token text,p_id uuid,p_name text,p_kind text,p_latitude double precision,p_longitude double precision,p_radius_m integer)
returns public.map_points language plpgsql security definer set search_path to 'public','extensions'
as $$
declare result public.map_points;
begin
 if not public.admin_device_check(p_token) then raise exception 'Appareil administrateur non autorisé'; end if;
 if p_name is null or length(trim(p_name))=0 or p_kind not in ('Dépôt','Chargement','Livraison')
   or p_latitude not between -90 and 90 or p_longitude not between -180 and 180
   or p_radius_m not between 10 and 20000 then raise exception 'Données du point invalides'; end if;
 if p_id is null then
  insert into public.map_points(name,kind,latitude,longitude,radius_m,updated_at)
  values(trim(p_name),p_kind,p_latitude,p_longitude,p_radius_m,now())
  on conflict(kind,name) do update set latitude=excluded.latitude,longitude=excluded.longitude,radius_m=excluded.radius_m,updated_at=now()
  returning * into result;
 else
  update public.map_points set name=trim(p_name),kind=p_kind,latitude=p_latitude,longitude=p_longitude,radius_m=p_radius_m,updated_at=now()
  where id=p_id returning * into result;
  if result.id is null then raise exception 'Point introuvable'; end if;
 end if;
 return result;
end; $$;

create or replace function public.admin_device_delete_map_point(p_token text,p_id uuid)
returns boolean language plpgsql security definer set search_path to 'public','extensions'
as $$
begin
 if not public.admin_device_check(p_token) then raise exception 'Appareil administrateur non autorisé'; end if;
 delete from public.map_points where id=p_id;
 return found;
end; $$;

revoke all on function public.admin_enroll_device(text,text,text) from public,anon;
revoke all on function public.admin_device_check(text) from public,anon;
revoke all on function public.admin_device_list_map_points(text) from public,anon;
revoke all on function public.admin_device_upsert_map_point(text,uuid,text,text,double precision,double precision,integer) from public,anon;
revoke all on function public.admin_device_delete_map_point(text,uuid) from public,anon;
grant execute on function public.admin_enroll_device(text,text,text) to authenticated;
grant execute on function public.admin_device_check(text) to authenticated;
grant execute on function public.admin_device_list_map_points(text) to authenticated;
grant execute on function public.admin_device_upsert_map_point(text,uuid,text,text,double precision,double precision,integer) to authenticated;
grant execute on function public.admin_device_delete_map_point(text,uuid) to authenticated;

-- Disable password-only RPC access so the administrator editor cannot be used from an unregistered browser.
revoke all on function public.admin_login(text,text) from public,anon,authenticated;
revoke all on function public.admin_list_map_points(text,text) from public,anon,authenticated;
revoke all on function public.admin_upsert_map_point(text,text,uuid,text,text,double precision,double precision,integer) from public,anon,authenticated;
revoke all on function public.admin_delete_map_point(text,text,uuid) from public,anon,authenticated;
