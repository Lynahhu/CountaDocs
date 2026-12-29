alter table public.managers
  add column if not exists push_enabled boolean not null default true;

alter table public.workspace_members
  add column if not exists push_enabled boolean not null default true;

notify pgrst, 'reload schema';
