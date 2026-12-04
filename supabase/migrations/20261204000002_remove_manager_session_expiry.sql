alter table public.manager_auth_sessions
  alter column expires_at drop not null,
  alter column expires_at drop default;

update public.manager_auth_sessions
set expires_at = null;

create or replace function public.is_authorized_manager()
returns boolean
language sql
stable
security definer
set search_path = ''
as $$
  select exists (
    select 1
    from public.manager_email_allowlist as allowed
    where allowed.email = lower(coalesce((select auth.jwt() ->> 'email'), ''))
      and exists (
        select 1
        from public.manager_auth_sessions as manager_session
        where manager_session.session_id = nullif((select auth.jwt() ->> 'session_id'), '')::uuid
          and manager_session.user_id = (select auth.uid())
          and manager_session.revoked_at is null
      )
      and not exists (
        select 1
        from public.platform_admin_emails as admin
        where admin.email = allowed.email
      )
  );
$$;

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
    select 1
    from public.manager_email_allowlist as allowlist
    where allowlist.email = email_claim
  ) and not exists (
    select 1
    from public.platform_admin_emails as admin
    where admin.email = email_claim
  )
  into is_manager;

  select exists (
    select 1
    from public.platform_admin_emails as admin
    where admin.email = email_claim
  )
  into is_admin;

  if authentication_method in ('otp', 'magiclink', 'email/signup') then
    if not is_manager and not is_admin then
      return jsonb_build_object(
        'error',
        jsonb_build_object(
          'http_code', 403,
          'message', 'This email is not authorized for manager access.'
        )
      );
    end if;

    if jsonb_typeof(app_metadata) <> 'object' then
      app_metadata := '{}'::jsonb;
    end if;
    if is_admin then
      app_metadata := (app_metadata - 'manager_access') || jsonb_build_object('platform_admin', true);
    else
      app_metadata := (app_metadata - 'platform_admin') || jsonb_build_object('manager_access', true);
    end if;
    claims := jsonb_set(
      claims,
      '{app_metadata}',
      app_metadata,
      true
    );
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

    if is_manager then
      if session_id_claim !~* '^[0-9a-f]{8}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{12}$'
        or user_id_claim !~* '^[0-9a-f]{8}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{12}$'
      then
        return jsonb_build_object(
          'error',
          jsonb_build_object(
            'http_code', 403,
            'message', 'This manager session is invalid or was revoked.'
          )
        );
      end if;

      select exists (
        select 1
        from public.manager_auth_sessions as manager_session
        where manager_session.session_id = session_id_claim::uuid
          and manager_session.user_id = user_id_claim::uuid
          and manager_session.revoked_at is null
      )
      into manager_session_active;

      if not manager_session_active then
        return jsonb_build_object(
          'error',
          jsonb_build_object(
            'http_code', 403,
            'message', 'This manager session was revoked.'
          )
        );
      end if;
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

    if is_admin or is_manager then
      if jsonb_typeof(app_metadata) <> 'object' then
        app_metadata := '{}'::jsonb;
      end if;
      if is_admin then
        app_metadata := (app_metadata - 'manager_access') || jsonb_build_object('platform_admin', true);
      else
        app_metadata := (app_metadata - 'platform_admin') || jsonb_build_object('manager_access', true);
      end if;
      claims := jsonb_set(
        claims,
        '{app_metadata}',
        app_metadata,
        true
      );
      return jsonb_set(event, '{claims}', claims, true);
    end if;
  end if;

  return event;
end;
$$;

revoke all on function public.restrict_manager_email_access(jsonb) from public, anon, authenticated;
grant execute on function public.restrict_manager_email_access(jsonb) to supabase_auth_admin;
