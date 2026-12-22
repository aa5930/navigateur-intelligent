-- Opportunistically upgrade legacy salted SHA-512 admin password hashes to bcrypt.
-- Existing passwords are not reset: the upgrade occurs only after a successful login.
create or replace function public.admin_login(p_username text, p_password text)
returns boolean
language plpgsql
security definer
set search_path to 'public', 'extensions'
as $function$
declare
  normalized_username text;
  attempts public.admin_login_attempts%rowtype;
  credentials_valid boolean;
begin
  normalized_username := lower(trim(coalesce(p_username, '')));
  if normalized_username = '' or length(normalized_username) > 128
     or p_password is null or length(p_password) = 0 or length(p_password) > 1024 then
    return false;
  end if;

  insert into public.admin_login_attempts(username)
  values (normalized_username)
  on conflict (username) do nothing;

  select * into attempts
  from public.admin_login_attempts
  where username = normalized_username
  for update;

  if attempts.locked_until is not null and attempts.locked_until > now() then
    return false;
  end if;

  if attempts.window_started_at < now() - interval '15 minutes' then
    update public.admin_login_attempts
    set window_started_at = now(), attempt_count = 0, locked_until = null
    where username = normalized_username;
    attempts.attempt_count := 0;
  end if;

  select exists (
    select 1
    from public.map_point_admin_credentials c
    where lower(c.username) = normalized_username
      and (
        (c.password_hash like '$2%' and c.password_hash = extensions.crypt(p_password, c.password_hash))
        or
        (c.password_hash not like '$2%' and encode(extensions.digest(convert_to(p_password || c.password_salt, 'UTF8'), 'sha512'), 'hex') = c.password_hash)
      )
  ) into credentials_valid;

  if credentials_valid then
    -- bcrypt accepts at most 72 bytes; longer passwords retain their legacy verifier.
    if octet_length(p_password) <= 72 then
      update public.map_point_admin_credentials
      set password_hash = extensions.crypt(p_password, extensions.gen_salt('bf', 12)),
          password_salt = null
      where lower(username) = normalized_username
        and password_hash not like '$2%';
    end if;
    update public.admin_login_attempts
    set window_started_at = now(), attempt_count = 0, locked_until = null
    where username = normalized_username;
    return true;
  end if;

  update public.admin_login_attempts
  set attempt_count = attempt_count + 1,
      locked_until = case when attempt_count + 1 >= 5 then now() + interval '15 minutes' else locked_until end
  where username = normalized_username;
  return false;
end;
$function$;
