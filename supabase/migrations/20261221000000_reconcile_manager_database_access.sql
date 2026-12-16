update public.profiles as profile
set email = lower(auth_user.email)
from auth.users as auth_user
where auth_user.id = profile.id
  and profile.email is distinct from lower(auth_user.email);

insert into public.manager_email_allowlist (email)
select distinct lower(profile.email)
from public.profiles profile
where profile.role = 'manager'
  and profile.email is not null
  and btrim(profile.email) <> ''
on conflict (email) do nothing;

insert into public.managers (user_id, name)
select profile.id,
       coalesce(nullif(btrim(profile.full_name), ''), 'Manager workspace')
from public.profiles profile
where profile.role = 'manager'
on conflict (user_id) do update
set name = case
  when public.managers.name = '' then excluded.name
  else public.managers.name
end;

insert into public.manager_email_allowlist (email)
select distinct lower(auth_user.email)
from auth.users auth_user
join public.managers manager on manager.user_id = auth_user.id
where auth_user.email is not null
on conflict (email) do nothing;

update public.workspace_subscriptions subscription
set manager_id = auth_user.id,
    email = lower(auth_user.email)
from auth.users auth_user
join public.profiles profile on profile.id = auth_user.id
where profile.role = 'manager'
  and subscription.manager_id is null
  and subscription.email is not null
  and lower(subscription.email) = lower(auth_user.email);
