-- Allow each manager to have multiple permanent, non-expiring active access codes & QR codes
-- (e.g. one generated per client when clicking Regenerate), while sharing the manager's Public Workspace ID.

-- 1. Allow multiple active rows per manager
drop index if exists public.idx_workspace_codes_active_manager;

-- 2. Allow multiple code rows for the same manager to share the same public_workspace_id (e.g. WS-00001)
alter table public.workspace_codes
  drop constraint if exists workspace_codes_public_workspace_id_key;

drop index if exists public.workspace_codes_public_workspace_id_key;

-- Keep a fast non-unique index for lookups
create index if not exists idx_workspace_codes_public_ws_id
  on public.workspace_codes(public_workspace_id);
