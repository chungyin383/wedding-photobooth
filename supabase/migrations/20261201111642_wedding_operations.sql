alter table public.photobooth_effect_settings
  add column quality text not null default 'low' check (quality in ('low', 'medium', 'high'));

alter table public.photobooth_reset_state
  add column upload_mode text not null default 'ai' check (upload_mode in ('ai', 'direct')),
  add column mode_revision integer not null default 0,
  add column receipt_epoch uuid not null default gen_random_uuid(),
  add column has_reset boolean not null default false;

alter table public.photobooth_uploads
  add column submission_id uuid unique,
  drop constraint photobooth_uploads_code_check,
  add constraint photobooth_uploads_code_check check (code ~ '^D?[0-9]{3}$' and right(code, 3) <> '000');

alter table public.photobooth_prints
  drop constraint photobooth_prints_effect_check,
  drop constraint photobooth_prints_code_check,
  add constraint photobooth_prints_code_check check (
    (effect between 1 and 3 and code ~ '^[ABC][0-9]{3}$')
    or (effect = 4 and code ~ '^D[0-9]{3}$')
  );

create sequence public.photobooth_direct_code_seq
  as integer start with 1 minvalue 1 maxvalue 999 no cycle;
revoke all on sequence public.photobooth_direct_code_seq from public, anon, authenticated;

create function public.photobooth_upload_state()
returns jsonb language sql stable security definer set search_path = '' as $$
  select jsonb_build_object('mode', upload_mode, 'revision', mode_revision,
    'epoch', receipt_epoch, 'resetting', pending)
  from public.photobooth_reset_state where singleton
$$;

create function public.photobooth_set_upload_mode(p_mode text, p_revision integer)
returns jsonb language plpgsql security definer set search_path = '' as $$
declare
  state public.photobooth_reset_state%rowtype;
begin
  select * into state from public.photobooth_reset_state where singleton for update;
  if state.pending or p_revision is distinct from state.mode_revision then return null; end if;
  update public.photobooth_reset_state
     set upload_mode = p_mode, mode_revision = mode_revision + 1
   where singleton and upload_mode <> p_mode;
  return public.photobooth_upload_state();
end;
$$;

create function public.photobooth_submit_upload(
  p_storage_path text, p_id uuid, p_epoch uuid, p_revision integer, p_mode text
)
returns jsonb language plpgsql security definer set search_path = '' as $$
declare
  state public.photobooth_reset_state%rowtype;
  prior_code text;
  next_code integer;
  upload_row public.photobooth_uploads%rowtype;
begin
  -- The mode switch and reset take the same lock as this final commit.
  select * into state from public.photobooth_reset_state where singleton for update;
  if state.pending then return jsonb_build_object('status', 'stale'); end if;
  if p_id is null then
    -- An already-open page from before the rollout can upload in the initial AI session.
    if state.mode_revision <> 0 or state.has_reset or state.upload_mode <> 'ai' or p_mode <> 'ai' then
      return jsonb_build_object('status', 'stale');
    end if;
  else
    if p_epoch is distinct from state.receipt_epoch then return jsonb_build_object('status', 'stale'); end if;
    select code into prior_code from public.photobooth_uploads where submission_id = p_id;
    if found then
      return jsonb_build_object('status', 'duplicate', 'code', prior_code, 'epoch', state.receipt_epoch);
    end if;
    if p_revision is distinct from state.mode_revision or p_mode is distinct from state.upload_mode then
      return jsonb_build_object('status', 'stale');
    end if;
  end if;

  begin
    if p_mode = 'direct' then next_code := nextval('public.photobooth_direct_code_seq');
    else next_code := nextval('public.photobooth_upload_code_seq');
    end if;
  exception when sqlstate '2200H' then return jsonb_build_object('status', 'exhausted');
  end;

  insert into public.photobooth_uploads (code, storage_path, submission_id)
    values (case when p_mode = 'direct' then 'D' else '' end || lpad(next_code::text, 3, '0'),
      p_storage_path, p_id)
    returning * into upload_row;
  if p_mode = 'direct' then
    insert into public.photobooth_prints (upload_id, effect, code, snapshot_path, uploaded_at)
      values (upload_row.id, 4, upload_row.code, upload_row.storage_path, upload_row.uploaded_at);
  end if;
  return jsonb_build_object('status', 'created', 'code', upload_row.code, 'epoch', state.receipt_epoch);
end;
$$;

create or replace function public.photobooth_start_reset(p_id uuid)
returns text language plpgsql security definer set search_path = '' as $$
declare
  state public.photobooth_reset_state%rowtype;
begin
  select * into state from public.photobooth_reset_state where singleton for update;
  if p_id = any(state.completed) then return 'completed'; end if;
  if state.owner is not null and state.expires_at > now() then return 'busy'; end if;
  if exists (select 1 from public.photobooth_write_leases where expires_at > now()) then return 'busy'; end if;

  if not state.pending then
    truncate public.photobooth_prints, public.photobooth_generations, public.photobooth_uploads;
    alter sequence public.photobooth_upload_code_seq restart with 1;
    alter sequence public.photobooth_direct_code_seq restart with 1;
  end if;
  update public.photobooth_reset_state
     set pending = true, owner = p_id, expires_at = now() + interval '10 minutes',
         receipt_epoch = case when state.pending then receipt_epoch else gen_random_uuid() end,
         has_reset = true,
         requests = case when p_id = any(requests) then requests else array_append(requests, p_id) end
   where singleton;
  return 'started';
end;
$$;

-- Direct print jobs share the original object's immutable snapshot.
create or replace function public.photobooth_delete_upload(p_code text)
returns jsonb language plpgsql security definer set search_path = '' as $$
declare
  result_path text;
begin
  update public.photobooth_uploads
     set deleted_at = now()
   where code = p_code and deleted_at is null
   returning storage_path into result_path;
  if not found then return jsonb_build_object('found', false); end if;
  return jsonb_build_object('found', true, 'storage_path',
    case when left(p_code, 1) <> 'D' then result_path end);
end;
$$;

create function public.photobooth_usage()
returns jsonb language sql stable security definer set search_path = '' as $$
  select jsonb_build_object(
    'databaseBytes', pg_database_size(current_database()),
    'storageBytes', coalesce((select sum((metadata->>'size')::bigint)
      from storage.objects where bucket_id = 'photobooth-private'), 0),
    'unknownObjectSizes', (select count(*) from storage.objects
      where bucket_id = 'photobooth-private' and metadata->>'size' is null),
    'originals', (select count(*) from public.photobooth_uploads where deleted_at is null),
    'generated', (select count(*) from public.photobooth_generations where status = 'ready'),
    'prints', (select count(*) from public.photobooth_prints)
  )
$$;

create function public.photobooth_export_manifest()
returns jsonb language sql stable security definer set search_path = '' as $$
  select coalesce(jsonb_agg(jsonb_build_object('kind', files.kind, 'id', files.id,
    'code', files.code, 'size', (objects.metadata->>'size')::bigint) order by files.kind, files.code), '[]'::jsonb)
  from (
    select 'originals' as kind, id, code, storage_path as path
    from public.photobooth_uploads where deleted_at is null
    union all
    select 'generated', id, public.photobooth_print_code(upload_code, effect), storage_path
    from public.photobooth_generations where status = 'ready' and ready_at <= now()
    union all
    select 'prints', id, code, snapshot_path from public.photobooth_prints
  ) files
  left join storage.objects objects on objects.bucket_id = 'photobooth-private' and objects.name = files.path
$$;

revoke all on function public.photobooth_upload_state(), public.photobooth_set_upload_mode(text, integer),
  public.photobooth_submit_upload(text, uuid, uuid, integer, text), public.photobooth_usage(),
  public.photobooth_export_manifest() from public, anon, authenticated;
grant execute on function public.photobooth_upload_state(), public.photobooth_set_upload_mode(text, integer),
  public.photobooth_submit_upload(text, uuid, uuid, integer, text), public.photobooth_usage(),
  public.photobooth_export_manifest() to service_role;

-- Allow the higher-quality upstream deadline plus time to persist its result.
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
      and generation_row.claimed_at < now() - interval '150 seconds' then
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

