-- Ensure regenerating a code can create multiple active codes for one workspace.
drop index if exists public.idx_workspace_codes_active_manager;

alter table public.workspace_codes
  drop constraint if exists workspace_codes_public_workspace_id_key;

drop index if exists public.workspace_codes_public_workspace_id_key;

create index if not exists idx_workspace_codes_public_ws_id
  on public.workspace_codes(public_workspace_id);
