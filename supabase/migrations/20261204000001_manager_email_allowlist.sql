create table if not exists public.manager_email_allowlist (
  email text primary key check (email = lower(btrim(email))),
  created_at timestamptz not null default now(),
  added_by uuid references auth.users(id) on delete set null
);

create table if not exists public.platform_admin_emails (
  email text primary key check (email = lower(btrim(email))),
  created_at timestamptz not null default now()
);

create table if not exists public.manager_auth_sessions (
  session_id uuid primary key,
  user_id uuid not null,
  created_at timestamptz not null default now(),
  expires_at timestamptz not null default (now() + interval '30 days'),
  revoked_at timestamptz,
  revoked_by uuid,
  check (expires_at > created_at)
);

create index if not exists manager_auth_sessions_active_by_user
  on public.manager_auth_sessions (user_id, expires_at)
  where revoked_at is null;

alter table public.manager_email_allowlist enable row level security;
alter table public.platform_admin_emails enable row level security;
alter table public.manager_auth_sessions enable row level security;

revoke all on public.manager_email_allowlist, public.platform_admin_emails, public.manager_auth_sessions from public, anon, authenticated;
grant all on public.manager_email_allowlist, public.platform_admin_emails, public.manager_auth_sessions to service_role;

create or replace function public.is_platform_admin()
returns boolean
language sql
stable
security definer
set search_path = ''
as $$
  select exists (
    select 1
    from public.platform_admin_emails as admin
    where admin.email = lower(coalesce((select auth.jwt() ->> 'email'), ''))
  );
$$;

revoke all on function public.is_platform_admin() from public, anon;
grant execute on function public.is_platform_admin() to authenticated;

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
          and manager_session.expires_at > now()
      )
      and not exists (
        select 1
        from public.platform_admin_emails as admin
        where admin.email = allowed.email
      )
  );
$$;

revoke all on function public.is_authorized_manager() from public, anon;
grant execute on function public.is_authorized_manager() to authenticated;

create or replace function public.is_client_member(p_client_id integer)
returns boolean
language sql
stable
security definer
set search_path = ''
as $$
  select not public.is_platform_admin()
    and exists (
      select 1
      from public.client_members as member
      where member.client_id = p_client_id
        and member.user_id = (select auth.uid())
    );
$$;

revoke all on function public.is_client_member(integer) from public, anon;
grant execute on function public.is_client_member(integer) to authenticated;

create or replace function public.manages_client(p_client_id integer)
returns boolean
language sql
stable
security definer
set search_path = ''
as $$
  select (select public.is_authorized_manager())
    and exists (
      select 1
      from public.clients as client
      where client.id = p_client_id
        and client.manager_id = (select auth.uid())
    );
$$;

revoke all on function public.manages_client(integer) from public, anon;
grant execute on function public.manages_client(integer) to authenticated;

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
            'message', 'This manager session is invalid or has expired.'
          )
        );
      end if;

      select exists (
        select 1
        from public.manager_auth_sessions as manager_session
        where manager_session.session_id = session_id_claim::uuid
          and manager_session.user_id = user_id_claim::uuid
          and manager_session.revoked_at is null
          and manager_session.expires_at > now()
      )
      into manager_session_active;

      if not manager_session_active then
        return jsonb_build_object(
          'error',
          jsonb_build_object(
            'http_code', 403,
            'message', 'This manager session has expired or was revoked.'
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

create or replace function public.bootstrap_initial_manager_admin(p_email text)
returns boolean
language plpgsql
security definer
set search_path = ''
as $$
declare
  normalized_email text := lower(btrim(coalesce(p_email, '')));
begin
  if normalized_email !~ '^[^[:space:]@]+@[^[:space:]@]+\.[^[:space:]@]{2,}$' then
    raise exception 'A valid email address is required';
  end if;

  perform pg_advisory_xact_lock(713942, 1);

  if exists (select 1 from public.manager_email_allowlist)
    or exists (select 1 from public.platform_admin_emails) then
    return false;
  end if;

  insert into public.platform_admin_emails (email)
  values (normalized_email);

  return true;
end;
$$;

revoke all on function public.bootstrap_initial_manager_admin(text) from public, anon, authenticated;
grant execute on function public.bootstrap_initial_manager_admin(text) to service_role;

drop policy if exists "managers delete own clients" on public.clients;
create policy "managers delete own clients"
  on public.clients
  for delete
  to authenticated
  using (
    manager_id = (select auth.uid())
    and (select public.is_authorized_manager())
  );

drop policy if exists "managers insert own clients" on public.clients;
create policy "managers insert own clients"
  on public.clients
  for insert
  to authenticated
  with check (
    manager_id = (select auth.uid())
    and (select public.is_authorized_manager())
  );

drop policy if exists "managers read own clients" on public.clients;
create policy "managers read own clients"
  on public.clients
  for select
  to authenticated
  using (
    manager_id = (select auth.uid())
    and (select public.is_authorized_manager())
  );

drop policy if exists "managers update own clients" on public.clients;
create policy "managers update own clients"
  on public.clients
  for update
  to authenticated
  using (
    manager_id = (select auth.uid())
    and (select public.is_authorized_manager())
  )
  with check (
    manager_id = (select auth.uid())
    and (select public.is_authorized_manager())
  );

drop policy if exists "members read their client" on public.clients;
create policy "members read their client"
  on public.clients
  for select
  to authenticated
  using (public.is_client_member(id));

drop policy if exists "members read own membership" on public.client_members;
create policy "members read own membership"
  on public.client_members
  for select
  to authenticated
  using (
    user_id = (select auth.uid())
    and not (select public.is_platform_admin())
  );

drop policy if exists "own sound preference" on public.client_notification_preferences;
create policy "own sound preference"
  on public.client_notification_preferences
  for all
  to authenticated
  using (
    user_id = (select auth.uid())
    and not (select public.is_platform_admin())
  )
  with check (
    user_id = (select auth.uid())
    and not (select public.is_platform_admin())
  );

drop policy if exists "own push tokens" on public.client_push_tokens;
create policy "own push tokens"
  on public.client_push_tokens
  for select
  to authenticated
  using (
    user_id = (select auth.uid())
    and not (select public.is_platform_admin())
  );

drop policy if exists "members and managers read documents" on public.client_documents;
create policy "members and managers read documents"
  on public.client_documents
  for select
  to authenticated
  using (
    (select public.is_client_member(client_id))
    or (select public.manages_client(client_id))
  );

drop policy if exists "members add documents" on public.client_documents;
create policy "members add documents"
  on public.client_documents
  for insert
  to authenticated
  with check (
    uploaded_by = (select auth.uid())
    and (
      (select public.is_client_member(client_id))
      or (select public.manages_client(client_id))
    )
  );

drop policy if exists "managers delete documents" on public.client_documents;
create policy "managers delete documents"
  on public.client_documents
  for delete
  to authenticated
  using ((select public.manages_client(client_id)));

drop policy if exists "members and managers read client folder" on storage.objects;
create policy "members and managers read client folder"
  on storage.objects
  for select
  to authenticated
  using (
    bucket_id = 'client-documents'
    and (
      (select public.is_client_member(public.folder_client_id(name)))
      or (select public.manages_client(public.folder_client_id(name)))
    )
  );

drop policy if exists "members upload to own client folder" on storage.objects;
create policy "members upload to own client folder"
  on storage.objects
  for insert
  to authenticated
  with check (
    bucket_id = 'client-documents'
    and (
      (select public.is_client_member(public.folder_client_id(name)))
      or (select public.manages_client(public.folder_client_id(name)))
    )
  );

drop policy if exists "managers delete client files" on storage.objects;
create policy "managers delete client files"
  on storage.objects
  for delete
  to authenticated
  using (
    bucket_id = 'client-documents'
    and (select public.manages_client(public.folder_client_id(name)))
  );

drop policy if exists "uploader deletes own file" on storage.objects;
create policy "uploader deletes own file"
  on storage.objects
  for delete
  to authenticated
  using (
    bucket_id = 'client-documents'
    and owner = (select auth.uid())
    and (select public.is_client_member(public.folder_client_id(name)))
  );

drop policy if exists "members and managers read messages" on public.client_messages;
create policy "members and managers read messages"
  on public.client_messages
  for select
  to authenticated
  using (
    (select public.is_client_member(client_id))
    or (select public.manages_client(client_id))
  );

drop policy if exists "managers send messages" on public.client_messages;
create policy "managers send messages"
  on public.client_messages
  for insert
  to authenticated
  with check (
    sender_role = 'manager'
    and sender_id = (select auth.uid())
    and (select public.manages_client(client_id))
  );

drop policy if exists "members send messages" on public.client_messages;
create policy "members send messages"
  on public.client_messages
  for insert
  to authenticated
  with check (
    sender_role = 'client'
    and sender_id = (select auth.uid())
    and (select public.is_client_member(client_id))
  );

drop policy if exists "Allow authenticated users full access to client_messages" on public.client_messages;

drop policy if exists "Workspace members update client message read status" on public.client_messages;
create policy "Workspace members update client message read status"
  on public.client_messages
  for update
  to authenticated
  using (
    (select public.is_client_member(client_id))
    or (select public.manages_client(client_id))
  )
  with check (
    (select public.is_client_member(client_id))
    or (select public.manages_client(client_id))
  );

drop policy if exists "Managers edit their own client messages" on public.client_messages;
create policy "Managers edit their own client messages"
  on public.client_messages
  for update
  to authenticated
  using (
    (select public.manages_client(client_id))
    and sender_id = (select auth.uid())
    and sender_role = 'manager'
  )
  with check (
    (select public.manages_client(client_id))
    and sender_id = (select auth.uid())
    and sender_role = 'manager'
  );

drop policy if exists "Managers delete their own client messages" on public.client_messages;
create policy "Managers delete their own client messages"
  on public.client_messages
  for delete
  to authenticated
  using (
    (select public.manages_client(client_id))
    and sender_id = (select auth.uid())
    and sender_role = 'manager'
  );

create or replace function public.enforce_client_message_update_permissions()
returns trigger
language plpgsql
security definer
set search_path = ''
as $$
begin
  if (select auth.role()) = 'service_role' then
    return new;
  end if;

  if (select public.manages_client(old.client_id)) then
    if new.client_id is distinct from old.client_id
      or new.sender_id is distinct from old.sender_id
      or new.sender_role is distinct from old.sender_role
      or new.created_at is distinct from old.created_at
      or new.client_read_at is distinct from old.client_read_at
      or new.reply_to_message_id is distinct from old.reply_to_message_id
      or new.forwarded_from_message_id is distinct from old.forwarded_from_message_id
    then
      raise exception 'Managers cannot change message ownership or conversation references';
    end if;

    if new.body is distinct from old.body
      and (old.sender_id is distinct from (select auth.uid()) or old.sender_role <> 'manager')
    then
      raise exception 'Managers can only edit their own messages';
    end if;

    return new;
  end if;

  if (select public.is_client_member(old.client_id)) then
    if new.client_id is distinct from old.client_id
      or new.sender_id is distinct from old.sender_id
      or new.sender_role is distinct from old.sender_role
      or new.body is distinct from old.body
      or new.created_at is distinct from old.created_at
      or new.manager_read_at is distinct from old.manager_read_at
      or new.pinned_at is distinct from old.pinned_at
      or new.reply_to_message_id is distinct from old.reply_to_message_id
      or new.forwarded_from_message_id is distinct from old.forwarded_from_message_id
    then
      raise exception 'Client members can only update client read status';
    end if;

    if new.client_read_at is distinct from old.client_read_at
      and old.sender_id = (select auth.uid())
    then
      raise exception 'Client members cannot mark their own messages as read';
    end if;

    return new;
  end if;

  raise exception 'Not authorized to update this conversation';
end;
$$;

revoke all on function public.enforce_client_message_update_permissions() from public, anon, authenticated;

drop trigger if exists client_messages_enforce_update_permissions on public.client_messages;
create trigger client_messages_enforce_update_permissions
  before update on public.client_messages
  for each row execute function public.enforce_client_message_update_permissions();

create or replace function public.mark_client_messages_read(p_client_id integer)
returns void
language plpgsql
security definer
set search_path = ''
as $$
declare
  manager_user_id uuid;
begin
  select client.manager_id
  into manager_user_id
  from public.clients as client
  where client.id = p_client_id;

  if manager_user_id is null then
    raise exception 'Client workspace not found';
  end if;

  if manager_user_id = (select auth.uid())
    and (select public.is_authorized_manager()) then
    update public.client_messages
    set manager_read_at = now()
    where client_id = p_client_id
      and sender_id <> (select auth.uid())
      and manager_read_at is null;
  elsif (select public.is_client_member(p_client_id)) then
    update public.client_messages
    set client_read_at = now()
    where client_id = p_client_id
      and sender_id <> (select auth.uid())
      and client_read_at is null;
  else
    raise exception 'Not authorized to read this conversation';
  end if;
end;
$$;

revoke all on function public.mark_client_messages_read(integer) from public, anon;
grant execute on function public.mark_client_messages_read(integer) to authenticated;

create or replace function public.set_client_message_pinned(
  p_message_id uuid,
  p_pinned boolean
)
returns timestamptz
language plpgsql
security definer
set search_path = ''
as $$
declare
  message_is_managed boolean;
  updated_pinned_at timestamptz;
begin
  select public.manages_client(message.client_id)
  into message_is_managed
  from public.client_messages as message
  where message.id = p_message_id;

  if coalesce(message_is_managed, false) is not true then
    raise exception 'Not authorized to pin this message';
  end if;

  update public.client_messages as message
  set pinned_at = case
    when p_pinned then coalesce(message.pinned_at, now())
    else null
  end
  where message.id = p_message_id
  returning message.pinned_at into updated_pinned_at;

  return updated_pinned_at;
end;
$$;

revoke all on function public.set_client_message_pinned(uuid, boolean) from public, anon;
grant execute on function public.set_client_message_pinned(uuid, boolean) to authenticated;

create or replace function public.validate_client_message_references()
returns trigger
language plpgsql
set search_path = ''
as $$
declare
  referenced_client_id integer;
begin
  if new.reply_to_message_id is not null then
    select message.client_id
    into referenced_client_id
    from public.client_messages as message
    where message.id = new.reply_to_message_id;

    if referenced_client_id is distinct from new.client_id then
      raise exception 'Reply target must belong to the same conversation';
    end if;
  end if;

  if new.forwarded_from_message_id is not null then
    if new.sender_role <> 'manager'
      or new.sender_id is distinct from (select auth.uid())
      or not (select public.manages_client(new.client_id))
      or not exists (
        select 1
        from public.client_messages as source_message
        where source_message.id = new.forwarded_from_message_id
          and (select public.manages_client(source_message.client_id))
      )
    then
      raise exception 'Forward source must be in a conversation managed by the sender';
    end if;
  end if;

  return new;
end;
$$;

revoke all on function public.validate_client_message_references() from public, anon, authenticated;

drop trigger if exists client_messages_validate_references on public.client_messages;
create trigger client_messages_validate_references
  before insert on public.client_messages
  for each row execute function public.validate_client_message_references();

drop policy if exists "Managers can view own codes" on public.workspace_codes;
create policy "Managers can view own codes"
  on public.workspace_codes
  for select
  to authenticated
  using (
    manager_id = (select auth.uid())
    and (select public.is_authorized_manager())
  );

drop policy if exists "Managers can create own codes" on public.workspace_codes;
create policy "Managers can create own codes"
  on public.workspace_codes
  for insert
  to authenticated
  with check (
    manager_id = (select auth.uid())
    and (select public.is_authorized_manager())
  );

drop policy if exists "Managers can update own codes" on public.workspace_codes;
create policy "Managers can update own codes"
  on public.workspace_codes
  for update
  to authenticated
  using (
    manager_id = (select auth.uid())
    and (select public.is_authorized_manager())
  )
  with check (
    manager_id = (select auth.uid())
    and (select public.is_authorized_manager())
  );

drop policy if exists "Users can view subscriptions matching their email" on public.workspace_subscriptions;
create policy "Users can view subscriptions matching their email"
  on public.workspace_subscriptions
  for select
  to authenticated
  using (
    (select public.is_authorized_manager())
    and lower(email) = lower(coalesce((select auth.jwt() ->> 'email'), ''))
  );

drop policy if exists "members read notifications" on public.client_notifications;
create policy "members read notifications"
  on public.client_notifications
  for select
  to authenticated
  using (
    (select public.is_client_member(client_id))
    or (select public.manages_client(client_id))
  );

drop policy if exists "Managers view notifications they sent" on public.client_notifications;
create policy "Managers view notifications they sent"
  on public.client_notifications
  for select
  to authenticated
  using (
    created_by = (select auth.uid())
    and (select public.is_authorized_manager())
  );

notify pgrst, 'reload schema';
