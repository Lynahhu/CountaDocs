do $$
declare
  request_client_type text;
  client_id_type text;
begin
  if to_regclass('public.accountant_document_requests') is null then
    return;
  end if;

  select data_type
  into request_client_type
  from information_schema.columns
  where table_schema = 'public'
    and table_name = 'accountant_document_requests'
    and column_name = 'client_id';

  select data_type
  into client_id_type
  from information_schema.columns
  where table_schema = 'public'
    and table_name = 'clients'
    and column_name = 'id';

  if request_client_type = client_id_type then
    return;
  end if;

  if request_client_type = 'integer' and client_id_type = 'uuid' then
    if exists (
      select 1
      from public.accountant_document_requests
      where client_id is not null
    ) then
      raise exception 'accountant_document_requests.client_id contains legacy integer IDs that cannot be mapped safely to UUID clients';
    end if;

    alter table public.accountant_document_requests
      drop constraint if exists accountant_document_requests_client_scope_fkey;
    alter table public.accountant_document_requests
      alter column client_id type uuid using null::uuid;
  else
    raise exception 'accountant_document_requests.client_id type (%) does not match clients.id type (%)',
      request_client_type,
      client_id_type;
  end if;
end;
$$;

create unique index if not exists clients_manager_id_id_uidx
  on public.clients (manager_id, id);

do $$
begin
  if to_regclass('public.accountant_document_requests') is null then
    return;
  end if;

  if not exists (
    select 1
    from pg_constraint
    where conname = 'accountant_document_requests_client_scope_fkey'
      and conrelid = 'public.accountant_document_requests'::regclass
  ) then
    alter table public.accountant_document_requests
      add constraint accountant_document_requests_client_scope_fkey
      foreign key (manager_id, client_id)
      references public.clients (manager_id, id)
      on delete set null (client_id);
  end if;
end;
$$;
