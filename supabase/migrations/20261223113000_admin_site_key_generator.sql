-- Allow the signed-in bootstrap administrator to rotate the one-time device activation key.
-- The current key is required as proof; only its SHA-256 hash is stored.
create or replace function public.admin_rotate_activation_key(p_current_code text, p_new_code_hash text)
returns boolean
language plpgsql
security definer
set search_path to 'public','extensions'
as $$
declare
  current_hash text;
  consumed timestamptz;
begin
  if auth.uid() is null
     or p_current_code is null
     or length(p_current_code) <> 64
     or p_new_code_hash is null
     or p_new_code_hash !~ '^[a-f0-9]{64}$' then
    return false;
  end if;

  select code_hash, consumed_at
    into current_hash, consumed
    from public.admin_device_activation
   where id = 1
   for update;

  if not found or consumed is not null then
    return false;
  end if;

  if current_hash <> encode(extensions.digest(convert_to(p_current_code, 'UTF8'), 'sha256'), 'hex') then
    return false;
  end if;

  update public.admin_device_activation
     set code_hash = p_new_code_hash,
         consumed_at = null
   where id = 1;

  return true;
end;
$$;

revoke all on function public.admin_rotate_activation_key(text,text) from public, anon;
grant execute on function public.admin_rotate_activation_key(text,text) to authenticated;
