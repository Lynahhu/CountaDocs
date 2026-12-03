-- Store each user's permanent QR code directly alongside their access code in workspace_codes
alter table public.workspace_codes
  add column if not exists qr_code text;
