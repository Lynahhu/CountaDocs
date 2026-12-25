-- Keep Public Workspace IDs sequential and allow the numeric portion to grow
-- beyond five digits (for example, WS-99999 -> WS-100000).
create or replace function public.format_public_workspace_id(sequence_number bigint)
returns text
language sql
immutable
strict
parallel safe
as $$
  select 'WS-' || case
    when sequence_number < 100000 then lpad(sequence_number::text, 5, '0')
    else sequence_number::text
  end;
$$;

create or replace function public.assign_public_workspace_id()
returns trigger
language plpgsql
security definer
set search_path = ''
as $$
declare
  existing_public_id text;
  next_num bigint;
begin
  if new.public_workspace_id is null then
    select wc.public_workspace_id
    into existing_public_id
    from public.workspace_codes as wc
    where wc.manager_id = new.manager_id
      and wc.public_workspace_id is not null
    order by wc.created_at asc
    limit 1;

    if existing_public_id is not null then
      new.public_workspace_id := existing_public_id;
    else
      next_num := nextval('public.workspace_public_id_seq');
      new.public_workspace_id := public.format_public_workspace_id(next_num);
    end if;
  end if;
  return new;
end;
$$;

revoke all on function public.format_public_workspace_id(bigint) from public, anon, authenticated;
revoke all on function public.assign_public_workspace_id() from public, anon, authenticated;

drop trigger if exists workspace_codes_assign_public_id on public.workspace_codes;
create trigger workspace_codes_assign_public_id
  before insert on public.workspace_codes
  for each row execute function public.assign_public_workspace_id();

notify pgrst, 'reload schema';
