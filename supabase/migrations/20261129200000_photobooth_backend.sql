create sequence if not exists public.photobooth_upload_code_seq
  as integer start with 1 minvalue 1 maxvalue 999 no cycle;

create table if not exists public.photobooth_uploads (
  id uuid primary key default gen_random_uuid(),
  code text not null unique check (code ~ '^[0-9]{3}$' and code <> '000'),
  storage_path text not null unique,
  uploaded_at timestamptz not null default now(),
  deleted_at timestamptz
);

create table if not exists public.photobooth_generations (
  id uuid primary key,
  upload_id uuid not null references public.photobooth_uploads(id),
  upload_code text not null references public.photobooth_uploads(code),
  effect smallint not null check (effect between 1 and 3),
  storage_path text not null unique,
  status text not null check (status in ('working', 'ready')),
  claimed_at timestamptz,
  created_at timestamptz not null default now(),
  ready_at timestamptz,
  unique (upload_id, effect),
  check ((status = 'working' and ready_at is null) or (status = 'ready' and ready_at is not null))
);

create table if not exists public.photobooth_prints (
  id uuid primary key default gen_random_uuid(),
  upload_id uuid not null references public.photobooth_uploads(id),
  effect smallint not null check (effect between 1 and 3),
  code text not null unique check (code ~ '^[ABC][0-9]{3}$'),
  snapshot_path text not null unique,
  uploaded_at timestamptz not null,
  printed boolean not null default false,
  created_at timestamptz not null default now(),
  unique (upload_id, effect)
);

create index if not exists photobooth_uploads_active_code_idx
  on public.photobooth_uploads (code desc) where deleted_at is null;
create index if not exists photobooth_generations_created_idx
  on public.photobooth_generations (created_at desc);
create index if not exists photobooth_prints_queue_idx
  on public.photobooth_prints (uploaded_at desc, code);

alter table public.photobooth_uploads enable row level security;
alter table public.photobooth_generations enable row level security;
alter table public.photobooth_prints enable row level security;

revoke all on public.photobooth_uploads, public.photobooth_generations, public.photobooth_prints from anon, authenticated;
grant all on public.photobooth_uploads, public.photobooth_generations, public.photobooth_prints to service_role;
revoke all on sequence public.photobooth_upload_code_seq from public, anon, authenticated;
grant usage, select on sequence public.photobooth_upload_code_seq to service_role;

create or replace function public.photobooth_print_code(p_code text, p_effect smallint)
returns text
language sql
immutable
set search_path = ''
as $$
  select case p_effect when 1 then 'A' when 2 then 'B' when 3 then 'C' end || p_code
$$;

create or replace function public.photobooth_create_upload(p_storage_path text)
returns jsonb
language plpgsql
security definer
set search_path = ''
as $$
declare
  next_code integer;
  result_code text;
  inserted_at timestamptz;
begin
  next_code := nextval('public.photobooth_upload_code_seq');
  if next_code > 999 then
    return null;
  end if;
  result_code := lpad(next_code::text, 3, '0');
  insert into public.photobooth_uploads (code, storage_path)
  values (result_code, p_storage_path)
  returning uploaded_at into inserted_at;
  return jsonb_build_object('code', result_code, 'uploaded_at', inserted_at);
end;
$$;

create or replace function public.photobooth_claim_generation(
  p_code text,
  p_effect smallint,
  p_create_if_missing boolean,
  p_candidate_id uuid,
  p_candidate_path text
)
returns jsonb
language plpgsql
security definer
set search_path = ''
as $$
declare
  source_row public.photobooth_uploads%rowtype;
  generation_row public.photobooth_generations%rowtype;
  claimed boolean := false;
begin
  select * into source_row
  from public.photobooth_uploads
  where code = p_code and deleted_at is null
  for update;
  if not found then
    return jsonb_build_object('found', false);
  end if;

  select * into generation_row
  from public.photobooth_generations
  where upload_id = source_row.id and effect = p_effect
  for update;

  if found then
    if generation_row.status = 'working'
      and generation_row.claimed_at < now() - interval '2 minutes' then
      update public.photobooth_generations
      set id = p_candidate_id, storage_path = p_candidate_path, claimed_at = now()
      where id = generation_row.id
      returning * into generation_row;
      claimed := true;
    elsif generation_row.status = 'working' and generation_row.claimed_at is null then
      update public.photobooth_generations
      set id = p_candidate_id, storage_path = p_candidate_path, claimed_at = now()
      where id = generation_row.id
      returning * into generation_row;
      claimed := true;
    end if;
  elsif p_create_if_missing then
    insert into public.photobooth_generations
      (id, upload_id, upload_code, effect, storage_path, status, claimed_at)
    values
      (p_candidate_id, source_row.id, source_row.code, p_effect, p_candidate_path, 'working', now())
    returning * into generation_row;
    claimed := true;
  else
    return jsonb_build_object('found', false);
  end if;

  return jsonb_build_object(
    'found', true,
    'claimed', claimed,
    'upload_storage_path', source_row.storage_path,
    'generation', jsonb_build_object(
      'id', generation_row.id,
      'storage_path', generation_row.storage_path,
      'status', generation_row.status,
      'claimed_at', generation_row.claimed_at,
      'ready_at', generation_row.ready_at
    )
  );
end;
$$;

create or replace function public.photobooth_complete_generation(p_id uuid)
returns jsonb
language plpgsql
security definer
set search_path = ''
as $$
declare
  result public.photobooth_generations%rowtype;
begin
  update public.photobooth_generations
  set status = 'ready', claimed_at = null, ready_at = now() + interval '30 seconds'
  where id = p_id and status = 'working'
  returning * into result;
  if not found then return null; end if;
  return jsonb_build_object(
    'id', result.id, 'storage_path', result.storage_path, 'status', result.status,
    'claimed_at', result.claimed_at, 'ready_at', result.ready_at
  );
end;
$$;

create or replace function public.photobooth_fail_generation(p_id uuid)
returns boolean
language plpgsql
security definer
set search_path = ''
as $$
begin
  delete from public.photobooth_generations where id = p_id and status = 'working';
  return found;
end;
$$;

create or replace function public.photobooth_get_generation(p_code text, p_effect smallint)
returns jsonb
language sql
security definer
set search_path = ''
as $$
  select jsonb_build_object(
    'found', true,
    'generation', jsonb_build_object(
      'id', g.id, 'storage_path', g.storage_path, 'status', g.status,
      'claimed_at', g.claimed_at, 'ready_at', g.ready_at
    )
  )
  from public.photobooth_generations g
  join public.photobooth_uploads u on u.id = g.upload_id
  where u.code = p_code and u.deleted_at is null and g.effect = p_effect
$$;

create or replace function public.photobooth_confirm_print(
  p_code text,
  p_effect smallint,
  p_generation_id uuid,
  p_snapshot_path text
)
returns jsonb
language plpgsql
security definer
set search_path = ''
as $$
declare
  source_row public.photobooth_uploads%rowtype;
  generation_row public.photobooth_generations%rowtype;
  inserted_row public.photobooth_prints%rowtype;
begin
  select * into source_row
  from public.photobooth_uploads
  where code = p_code and deleted_at is null
  for update;
  if not found then return jsonb_build_object('found', false); end if;

  select * into generation_row
  from public.photobooth_generations
  where upload_id = source_row.id and effect = p_effect
  for update;
  if not found or generation_row.id <> p_generation_id
    or generation_row.status <> 'ready' or generation_row.ready_at > now() then
    return jsonb_build_object('found', false);
  end if;

  insert into public.photobooth_prints (upload_id, effect, code, snapshot_path, uploaded_at)
  values (
    source_row.id, p_effect, public.photobooth_print_code(source_row.code, p_effect),
    p_snapshot_path, source_row.uploaded_at
  )
  on conflict (upload_id, effect) do nothing
  returning * into inserted_row;

  if found then
    return jsonb_build_object('found', true, 'inserted', true, 'code', inserted_row.code);
  end if;
  return jsonb_build_object(
    'found', true, 'inserted', false,
    'code', public.photobooth_print_code(source_row.code, p_effect)
  );
end;
$$;

create or replace function public.photobooth_set_printed(p_code text, p_printed boolean)
returns jsonb
language plpgsql
security definer
set search_path = ''
as $$
declare
  result boolean;
begin
  update public.photobooth_prints set printed = p_printed where code = p_code returning printed into result;
  if not found then return jsonb_build_object('found', false); end if;
  return jsonb_build_object('found', true, 'printed', result);
end;
$$;

create or replace function public.photobooth_delete_upload(p_code text)
returns jsonb
language plpgsql
security definer
set search_path = ''
as $$
declare
  result_path text;
begin
  update public.photobooth_uploads
  set deleted_at = now()
  where code = p_code and deleted_at is null
  returning storage_path into result_path;
  if not found then return jsonb_build_object('found', false); end if;
  return jsonb_build_object('found', true, 'storage_path', result_path);
end;
$$;

create or replace function public.photobooth_delete_generation(p_code text, p_effect smallint)
returns jsonb
language plpgsql
security definer
set search_path = ''
as $$
declare
  result_path text;
begin
  delete from public.photobooth_generations
  where upload_code = p_code and effect = p_effect
  returning storage_path into result_path;
  if not found then return jsonb_build_object('found', false); end if;
  return jsonb_build_object('found', true, 'storage_path', result_path);
end;
$$;

create or replace function public.photobooth_protect_print_snapshot()
returns trigger
language plpgsql
set search_path = ''
as $$
begin
  if new.id is distinct from old.id
    or new.upload_id is distinct from old.upload_id
    or new.effect is distinct from old.effect
    or new.code is distinct from old.code
    or new.snapshot_path is distinct from old.snapshot_path
    or new.uploaded_at is distinct from old.uploaded_at then
    raise exception 'print snapshots are immutable';
  end if;
  return new;
end;
$$;

drop trigger if exists photobooth_print_snapshot_immutable on public.photobooth_prints;
create trigger photobooth_print_snapshot_immutable
before update on public.photobooth_prints
for each row execute function public.photobooth_protect_print_snapshot();

revoke all on function public.photobooth_print_code(text, smallint) from public, anon, authenticated;
revoke all on function public.photobooth_create_upload(text) from public, anon, authenticated;
revoke all on function public.photobooth_claim_generation(text, smallint, boolean, uuid, text) from public, anon, authenticated;
revoke all on function public.photobooth_complete_generation(uuid) from public, anon, authenticated;
revoke all on function public.photobooth_fail_generation(uuid) from public, anon, authenticated;
revoke all on function public.photobooth_get_generation(text, smallint) from public, anon, authenticated;
revoke all on function public.photobooth_confirm_print(text, smallint, uuid, text) from public, anon, authenticated;
revoke all on function public.photobooth_set_printed(text, boolean) from public, anon, authenticated;
revoke all on function public.photobooth_delete_upload(text) from public, anon, authenticated;
revoke all on function public.photobooth_delete_generation(text, smallint) from public, anon, authenticated;
grant execute on function public.photobooth_create_upload(text) to service_role;
grant execute on function public.photobooth_claim_generation(text, smallint, boolean, uuid, text) to service_role;
grant execute on function public.photobooth_complete_generation(uuid) to service_role;
grant execute on function public.photobooth_fail_generation(uuid) to service_role;
grant execute on function public.photobooth_get_generation(text, smallint) to service_role;
grant execute on function public.photobooth_confirm_print(text, smallint, uuid, text) to service_role;
grant execute on function public.photobooth_set_printed(text, boolean) to service_role;
grant execute on function public.photobooth_delete_upload(text) to service_role;
grant execute on function public.photobooth_delete_generation(text, smallint) to service_role;

insert into storage.buckets (id, name, public, file_size_limit, allowed_mime_types)
values ('photobooth-private', 'photobooth-private', false, 4194304, array['image/jpeg'])
on conflict (id) do update
set public = false, file_size_limit = 4194304, allowed_mime_types = array['image/jpeg'];
