alter table public.profiles
  add column if not exists email text;

update public.profiles as profile
set email = lower(auth_user.email)
from auth.users as auth_user
where auth_user.id = profile.id
  and profile.email is distinct from lower(auth_user.email);

create unique index if not exists profiles_email_lower_uidx
  on public.profiles (lower(email))
  where email is not null;

alter table public.workspace_members
  drop constraint if exists workspace_members_user_id_key;

create index if not exists workspace_members_user_joined_idx
  on public.workspace_members (user_id, joined_at desc);

alter table public.workspace_subscriptions
  add column if not exists manager_id uuid references public.managers(user_id) on delete cascade;

update public.workspace_subscriptions as subscription
set manager_id = manager.user_id
from public.managers as manager
join auth.users as auth_user on auth_user.id = manager.user_id
where subscription.manager_id is null
  and subscription.email is not null
  and lower(subscription.email) = lower(auth_user.email);

create index if not exists workspace_subscriptions_manager_active_expiry_idx
  on public.workspace_subscriptions (manager_id, is_active, expires_at desc, created_at desc);

drop policy if exists "Users can view subscriptions matching their email" on public.workspace_subscriptions;
revoke all on public.workspace_subscriptions from public, anon, authenticated;
grant all on public.workspace_subscriptions to service_role;

create or replace function public.claim_manager_workspace_subscription(
  p_user_id uuid,
  p_email text,
  p_claim_token_hash text
)
returns table(plan text, expires_at timestamptz)
language plpgsql
security definer
set search_path = ''
as $$
declare
  account_email text;
  verified_at timestamptz;
  subscription public.workspace_subscriptions%rowtype;
begin
  if p_user_id is null or p_claim_token_hash !~ '^[0-9a-f]{64}$' then
    raise exception 'A verified manager and valid checkout claim are required';
  end if;

  select lower(auth_user.email), auth_user.email_confirmed_at
    into account_email, verified_at
  from auth.users as auth_user
  where auth_user.id = p_user_id;

  if account_email is null
    or verified_at is null
    or account_email <> lower(btrim(p_email))
    or not exists (
      select 1
      from public.manager_email_allowlist as allowlist
      where allowlist.email = account_email
    ) then
    raise exception 'A verified manager account is required';
  end if;

  select * into subscription
  from public.workspace_subscriptions
  where claim_token_hash = p_claim_token_hash
  for update;

  if subscription.checkout_id is null
    or not subscription.is_active
    or subscription.expires_at <= now()
    or (subscription.email is not null and lower(subscription.email) <> account_email)
    or (subscription.manager_id is not null and subscription.manager_id <> p_user_id) then
    raise exception 'The checkout is invalid, expired, or already claimed';
  end if;

  update public.workspace_subscriptions
  set email = account_email,
      manager_id = p_user_id
  where checkout_id = subscription.checkout_id;

  return query
  select subscription.plan, subscription.expires_at;
end;
$$;

revoke all on function public.claim_manager_workspace_subscription(uuid, text, text) from public, anon, authenticated;
grant execute on function public.claim_manager_workspace_subscription(uuid, text, text) to service_role;

create or replace function public.has_active_workspace_team_plan(p_manager_id uuid)
returns boolean
language sql
stable
security definer
set search_path = ''
as $$
  select exists (
    select 1
    from public.workspace_subscriptions as subscription
    where subscription.manager_id = p_manager_id
      and subscription.plan = 'pro'
      and subscription.is_active
      and subscription.expires_at > now()
  );
$$;

revoke all on function public.has_active_workspace_team_plan(uuid) from public, anon, authenticated;

create or replace function public.is_workspace_member(p_manager_id uuid)
returns boolean
language sql
stable
security definer
set search_path = ''
as $$
  select (select auth.uid()) is not null
    and (select public.has_active_workspace_team_plan(p_manager_id))
    and (
      (
        p_manager_id = (select auth.uid())
        and (select public.is_authorized_manager())
      )
      or exists (
        select 1
        from public.workspace_members as member
        where member.manager_id = p_manager_id
          and member.user_id = (select auth.uid())
      )
    );
$$;

revoke all on function public.is_workspace_member(uuid) from public, anon;
grant execute on function public.is_workspace_member(uuid) to authenticated, service_role;

drop policy if exists "Workspace members view own membership" on public.workspace_members;
create policy "Workspace members view own membership"
  on public.workspace_members
  for select
  to authenticated
  using ((select public.is_workspace_member(manager_id)));

drop policy if exists "Users read their own workspace notifications" on public.workspace_notifications;
create policy "Users read their own workspace notifications"
  on public.workspace_notifications
  for select
  to authenticated
  using (
    recipient_id = (select auth.uid())
    and (select public.is_workspace_member(manager_id))
  );

drop policy if exists "Users update read state on their own notifications" on public.workspace_notifications;
create policy "Users update read state on their own notifications"
  on public.workspace_notifications
  for update
  to authenticated
  using (
    recipient_id = (select auth.uid())
    and (select public.is_workspace_member(manager_id))
  )
  with check (
    recipient_id = (select auth.uid())
    and (select public.is_workspace_member(manager_id))
  );

drop function if exists public.register_manager_account(uuid, text);

create or replace function public.register_manager_account(
  p_user_id uuid,
  p_email text,
  p_checkout_token_hash text
)
returns boolean
language plpgsql
security definer
set search_path = ''
as $$
declare
  account_email text;
  verified_at timestamptz;
  account_name text;
  account_role text;
begin
  if p_user_id is null
    or p_checkout_token_hash !~ '^[0-9a-f]{64}$' then
    raise exception 'A verified user and paid manager subscription are required';
  end if;
  perform pg_catalog.pg_advisory_xact_lock(
    pg_catalog.hashtextextended(p_user_id::text, 0)
  );

  select lower(auth_user.email), auth_user.email_confirmed_at,
    coalesce(
      nullif(btrim(auth_user.raw_user_meta_data ->> 'full_name'), ''),
      nullif(btrim(auth_user.raw_user_meta_data ->> 'name'), ''),
      ''
    )
  into account_email, verified_at, account_name
  from auth.users as auth_user
  where auth_user.id = p_user_id;

  if account_email is null
    or verified_at is null
    or account_email <> lower(btrim(p_email)) then
    raise exception 'A verified matching email account is required';
  end if;

  if not exists (
    select 1
    from public.workspace_subscriptions as subscription
    where subscription.claim_token_hash = p_checkout_token_hash
      and subscription.is_active
      and subscription.expires_at > now()
      and (subscription.email is null or lower(subscription.email) = account_email)
  ) then
    raise exception 'A verified manager subscription is required';
  end if;

  if exists (
    select 1 from public.workspace_members as member
    where member.user_id = p_user_id
  ) then
    raise exception 'This account already belongs to a workspace';
  end if;

  select profile.role into account_role
  from public.profiles as profile
  where profile.id = p_user_id;
  if account_role = 'accountant' then
    raise exception 'Accountants cannot create manager workspaces';
  end if;

  insert into public.manager_email_allowlist (email)
  values (account_email)
  on conflict (email) do nothing;

  insert into public.profiles (id, full_name, role, email)
  values (p_user_id, account_name, 'manager', account_email)
  on conflict (id) do update
  set full_name = case
        when public.profiles.full_name = '' then excluded.full_name
        else public.profiles.full_name
      end,
      email = excluded.email,
      role = 'manager',
      updated_at = now();

  return true;
end;
$$;

revoke all on function public.register_manager_account(uuid, text, text) from public, anon, authenticated;
grant execute on function public.register_manager_account(uuid, text, text) to service_role;

create or replace function public.register_accountant_account(
  p_user_id uuid,
  p_email text
)
returns boolean
language plpgsql
security definer
set search_path = ''
as $$
declare
  account_email text;
  verified_at timestamptz;
  account_name text;
  account_role text;
begin
  if p_user_id is null then
    raise exception 'A verified user account is required';
  end if;
  perform pg_catalog.pg_advisory_xact_lock(
    pg_catalog.hashtextextended(p_user_id::text, 0)
  );

  select lower(auth_user.email), auth_user.email_confirmed_at,
    coalesce(
      nullif(btrim(auth_user.raw_user_meta_data ->> 'full_name'), ''),
      nullif(btrim(auth_user.raw_user_meta_data ->> 'name'), ''),
      ''
    )
  into account_email, verified_at, account_name
  from auth.users as auth_user
  where auth_user.id = p_user_id;

  if account_email is null
    or verified_at is null
    or account_email <> lower(btrim(p_email)) then
    raise exception 'A verified matching email account is required';
  end if;

  if exists (
    select 1 from public.managers as manager
    where manager.user_id = p_user_id
  ) or exists (
    select 1 from public.manager_email_allowlist as allowlist
    where allowlist.email = account_email
  ) then
    raise exception 'Manager accounts cannot register as accountants';
  end if;

  select profile.role into account_role
  from public.profiles as profile
  where profile.id = p_user_id;
  if account_role is not null and account_role <> 'accountant' then
    raise exception 'This account is already registered as a manager';
  end if;

  insert into public.profiles (id, full_name, role, email)
  values (p_user_id, account_name, 'accountant', account_email)
  on conflict (id) do update
  set email = excluded.email,
      updated_at = now();

  return true;
end;
$$;

revoke all on function public.register_accountant_account(uuid, text) from public, anon, authenticated;
grant execute on function public.register_accountant_account(uuid, text) to service_role;

create or replace function public.redeem_manager_accountant_invitation(
  p_user_id uuid,
  p_token_hash text
)
returns uuid
language plpgsql
security definer
set search_path = ''
as $$
declare
  invitation public.manager_accountant_invitations%rowtype;
  account_email text;
  email_confirmed_at timestamptz;
  account_role text;
begin
  if p_user_id is null or p_token_hash !~ '^[0-9a-f]{64}$' then
    raise exception 'Invitation is invalid or expired';
  end if;
  perform pg_catalog.pg_advisory_xact_lock(
    pg_catalog.hashtextextended(p_user_id::text, 0)
  );

  select lower(auth_user.email), auth_user.email_confirmed_at
    into account_email, email_confirmed_at
  from auth.users as auth_user
  where auth_user.id = p_user_id;

  if account_email is null or email_confirmed_at is null then
    raise exception 'Verify your email before joining a workspace';
  end if;

  select * into invitation
  from public.manager_accountant_invitations
  where token_hash = p_token_hash
  for update;

  if invitation.id is null then
    raise exception 'Invitation is invalid or expired';
  end if;

  if invitation.manager_id = p_user_id then
    raise exception 'The workspace manager cannot join their own workspace as an accountant';
  end if;

  if exists (
    select 1
    from public.workspace_members as member
    where member.user_id = p_user_id
      and member.manager_id = invitation.manager_id
  ) then
    return invitation.manager_id;
  end if;

  select profile.role into account_role
  from public.profiles as profile
  where profile.id = p_user_id;
  if account_role is not null and account_role not in ('manager', 'accountant') then
    raise exception 'This account is not eligible to join this workspace';
  end if;

  if invitation.revoked_at is not null
    or invitation.expires_at <= now()
    or invitation.uses_count >= invitation.max_uses then
    raise exception 'Invitation is invalid, expired, or fully used';
  end if;

  if not (select public.has_active_workspace_team_plan(invitation.manager_id)) then
    raise exception 'The manager subscription does not include team access';
  end if;

  insert into public.profiles (id, full_name, role, email)
  select p_user_id,
    coalesce(
      nullif(btrim(auth_user.raw_user_meta_data ->> 'full_name'), ''),
      nullif(btrim(auth_user.raw_user_meta_data ->> 'name'), ''),
      ''
    ),
    'accountant',
    account_email
  from auth.users as auth_user
  where auth_user.id = p_user_id
  on conflict (id) do update
  set email = excluded.email,
      updated_at = now();

  insert into public.workspace_members (manager_id, user_id, role)
  values (invitation.manager_id, p_user_id, 'accountant');

  update public.manager_accountant_invitations
  set uses_count = uses_count + 1
  where id = invitation.id;

  return invitation.manager_id;
end;
$$;

revoke all on function public.redeem_manager_accountant_invitation(uuid, text) from public, anon, authenticated;
grant execute on function public.redeem_manager_accountant_invitation(uuid, text) to service_role;

create or replace function public.restrict_manager_email_access(event jsonb)
returns jsonb
language plpgsql
stable
security definer
set search_path = ''
as $$
declare
  authentication_method text := coalesce(event ->> 'authentication_method', '');
  email_claim text := lower(coalesce(event -> 'claims' ->> 'email', ''));
  session_id_claim text := coalesce(event -> 'claims' ->> 'session_id', '');
  user_id_claim text := coalesce(event -> 'claims' ->> 'sub', '');
  claims jsonb := event -> 'claims';
  app_metadata jsonb := coalesce(event -> 'claims' -> 'app_metadata', '{}'::jsonb);
  is_manager boolean;
  is_admin boolean;
  manager_session_active boolean;
begin
  select exists (
    select 1 from public.manager_email_allowlist as allowlist
    where allowlist.email = email_claim
  ) and not exists (
    select 1 from public.platform_admin_emails as admin
    where admin.email = email_claim
  ) into is_manager;

  select exists (
    select 1 from public.platform_admin_emails as admin
    where admin.email = email_claim
  ) into is_admin;

  if authentication_method in ('otp', 'magiclink', 'email/signup') then
    if jsonb_typeof(app_metadata) <> 'object' then
      app_metadata := '{}'::jsonb;
    end if;
    app_metadata := app_metadata - 'manager_access' - 'platform_admin';
    if is_admin then
      app_metadata := app_metadata || jsonb_build_object('platform_admin', true);
    elsif is_manager then
      app_metadata := app_metadata || jsonb_build_object('manager_access', true);
    end if;
    claims := jsonb_set(claims, '{app_metadata}', app_metadata, true);
    return jsonb_set(event, '{claims}', claims, true);
  end if;

  if authentication_method = 'token_refresh' then
    if app_metadata ->> 'platform_admin' = 'true' and not is_admin then
      return jsonb_build_object(
        'error',
        jsonb_build_object(
          'http_code', 403,
          'message', 'This email is no longer authorized for platform administration.'
        )
      );
    end if;

    if app_metadata ->> 'manager_access' = 'true' and not is_manager and not is_admin then
      return jsonb_build_object(
        'error',
        jsonb_build_object(
          'http_code', 403,
          'message', 'This email is no longer authorized for manager access.'
        )
      );
    end if;

    if is_manager then
      if session_id_claim !~* '^[0-9a-f]{8}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{12}$'
        or user_id_claim !~* '^[0-9a-f]{8}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{12}$'
      then
        return jsonb_build_object(
          'error',
          jsonb_build_object('http_code', 403, 'message', 'This manager session is invalid or was revoked.')
        );
      end if;

      select exists (
        select 1
        from public.manager_auth_sessions as manager_session
        where manager_session.session_id = session_id_claim::uuid
          and manager_session.user_id = user_id_claim::uuid
          and manager_session.revoked_at is null
      ) into manager_session_active;

      if not manager_session_active then
        return jsonb_build_object(
          'error',
          jsonb_build_object('http_code', 403, 'message', 'This manager session was revoked.')
        );
      end if;
    end if;

    if is_admin or is_manager then
      if jsonb_typeof(app_metadata) <> 'object' then
        app_metadata := '{}'::jsonb;
      end if;
      app_metadata := app_metadata - 'manager_access' - 'platform_admin';
      if is_admin then
        app_metadata := app_metadata || jsonb_build_object('platform_admin', true);
      else
        app_metadata := app_metadata || jsonb_build_object('manager_access', true);
      end if;
      claims := jsonb_set(claims, '{app_metadata}', app_metadata, true);
      return jsonb_set(event, '{claims}', claims, true);
    end if;
  end if;

  return event;
end;
$$;

revoke all on function public.restrict_manager_email_access(jsonb) from public, anon, authenticated;
grant execute on function public.restrict_manager_email_access(jsonb) to supabase_auth_admin;
