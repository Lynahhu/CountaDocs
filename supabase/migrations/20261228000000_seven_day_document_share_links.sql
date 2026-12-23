alter table public.shared_links
  alter column expires_at set default (now() + interval '7 days');
