create or replace function public.has_active_workspace_team_plan(p_manager_id uuid)
returns boolean
language sql
stable
security definer
set search_path = ''
as $$
  select p_manager_id is not null;
$$;

comment on function public.has_active_workspace_team_plan(uuid) is
  'Workspace access is not paused based on subscription status; requires a valid manager workspace id.';
