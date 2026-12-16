create or replace function public.redeem_workspace_accountant_access(p_code text)
returns uuid
language plpgsql
security definer
set search_path = ''
as $$
declare
  normalized text;
  cleaned text;
  formatted text;
  workspace_manager_id uuid;
  account_email text;
begin
  normalized := upper(btrim(coalesce(p_code, '')));
  cleaned := regexp_replace(normalized, '[^A-Z0-9]', '', 'g');
  formatted := case
    when length(cleaned) = 8 then substr(cleaned, 1, 4) || '-' || substr(cleaned, 5, 4)
    else normalized
  end;

  select wc.manager_id into workspace_manager_id
  from public.workspace_codes as wc
  where wc.is_active = true
    and (wc.code = normalized or wc.code = formatted)
  order by wc.created_at desc
  limit 1;

  if workspace_manager_id is null then
    raise exception 'Invalid workspace access code';
  end if;

  select lower(auth_user.email)
  into account_email
  from auth.users as auth_user
  where auth_user.id = (select auth.uid());

  if account_email is null then
    raise exception 'Verified authentication is required';
  end if;

  insert into public.profiles (id, email, role, full_name)
  select (select auth.uid()), account_email, 'accountant', ''
  on conflict (id) do update
  set email = excluded.email,
      role = case
        when public.profiles.role = 'manager' then 'manager'
        else 'accountant'
      end,
      updated_at = now();

  insert into public.workspace_members (manager_id, user_id, role)
  values (workspace_manager_id, (select auth.uid()), 'accountant')
  on conflict (manager_id, user_id) do update
  set role = 'accountant',
      joined_at = public.workspace_members.joined_at;

  return workspace_manager_id;
end;
$$;
