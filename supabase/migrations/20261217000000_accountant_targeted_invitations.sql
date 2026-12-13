alter table public.manager_accountant_invitations
  add column if not exists invitee_email text,
  add column if not exists redeemed_by uuid references auth.users(id) on delete set null;

create index if not exists manager_accountant_invitations_target_email_idx
  on public.manager_accountant_invitations (manager_id, invitee_email, expires_at desc)
  where invitee_email is not null and revoked_at is null;

update public.manager_accountant_invitations
set revoked_at = now()
where invitee_email is null
  and revoked_at is null
  and uses_count < max_uses
  and expires_at > now();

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

  if invitation.id is null
    or invitation.manager_id = p_user_id
    or invitation.invitee_email is null
    or lower(btrim(invitation.invitee_email)) <> account_email
    or invitation.revoked_at is not null
    or invitation.expires_at <= now() then
    raise exception 'Invitation is invalid, expired, or assigned to another account';
  end if;

  select profile.role into account_role
  from public.profiles as profile
  where profile.id = p_user_id;
  if account_role is not null and account_role not in ('manager', 'accountant') then
    raise exception 'This account is not eligible to join this workspace';
  end if;

  if not (select public.has_active_workspace_team_plan(invitation.manager_id)) then
    raise exception 'The manager subscription does not include team access';
  end if;

  if invitation.redeemed_by is not null and invitation.redeemed_by <> p_user_id then
    raise exception 'Invitation has already been used by another account';
  end if;

  if invitation.uses_count >= invitation.max_uses then
    if invitation.redeemed_by = p_user_id and exists (
      select 1
      from public.workspace_members as member
      where member.user_id = p_user_id
        and member.manager_id = invitation.manager_id
    ) then
      return invitation.manager_id;
    end if;
    raise exception 'Invitation is invalid, expired, or fully used';
  end if;

  if exists (
    select 1
    from public.workspace_members as member
    where member.user_id = p_user_id
      and member.manager_id = invitation.manager_id
  ) then
    update public.manager_accountant_invitations
    set uses_count = uses_count + 1,
        redeemed_by = p_user_id
    where id = invitation.id;
    return invitation.manager_id;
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
  set uses_count = uses_count + 1,
      redeemed_by = p_user_id
  where id = invitation.id;

  return invitation.manager_id;
end;
$$;

revoke all on function public.redeem_manager_accountant_invitation(uuid, text) from public, anon, authenticated;
grant execute on function public.redeem_manager_accountant_invitation(uuid, text) to service_role;
