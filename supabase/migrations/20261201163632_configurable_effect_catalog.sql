alter table public.photobooth_effect_settings
  drop constraint photobooth_effect_settings_effect_check,
  add constraint photobooth_effect_settings_effect_check check (effect between 1 and 26 and effect <> 24),
  add column name text check (char_length(btrim(name)) between 1 and 40),
  add column active boolean not null default true;

update public.photobooth_effect_settings set name = '效果 ' || chr(64 + effect);
insert into public.photobooth_effect_settings (effect, name, model, prompt) values
  (1, '效果 A', 'gpt-image-2.5-flare', 'Render the photo as a hand-painted watercolor illustration on textured paper, with soft edges and warm colors. Preserve the number of people, their likenesses, poses, clothing, and framing. Keep the composition landscape, with the subjects away from the edges for a print crop. Do not add text or extra people.'),
  (2, '效果 B', 'gpt-image-2.5-flare', 'Render the photo as a colorful retro pop-art print with bold outlines, halftone shading, and a limited palette. Preserve the number of people, their likenesses, poses, clothing, and framing. Keep the composition landscape, with the subjects away from the edges for a print crop. Do not add text or extra people.'),
  (3, '效果 C', 'gpt-image-2.5-flare', 'Render the photo as an editorial black-and-white film photograph, with soft lighting, subtle grain, and rich tonal detail. Preserve the number of people, their likenesses, poses, clothing, and framing. Keep the composition landscape, with the subjects away from the edges for a print crop. Do not add text or extra people.')
on conflict (effect) do nothing;

alter table public.photobooth_effect_settings alter column name set not null;

alter table public.photobooth_generations
  drop constraint photobooth_generations_effect_check,
  add constraint photobooth_generations_effect_check check (effect between 1 and 26 and effect <> 24);

-- Move old direct receipts out of the AI code range without changing photo or job IDs.
alter table public.photobooth_uploads drop constraint photobooth_uploads_code_check;
alter table public.photobooth_prints drop constraint photobooth_prints_code_check;
update public.photobooth_uploads set code = 'X' || right(code, 3) where code ~ '^D[0-9]{3}$';
do $$
begin
  -- Only the code and effect ID move. The stored snapshot and print status stay intact.
  alter table public.photobooth_prints disable trigger photobooth_print_snapshot_immutable;
  update public.photobooth_prints set effect = 24, code = 'X' || right(code, 3) where effect = 4;
  alter table public.photobooth_prints enable trigger photobooth_print_snapshot_immutable;
end;
$$;
alter table public.photobooth_uploads add constraint photobooth_uploads_code_check
  check (code ~ '^X?[0-9]{3}$' and right(code, 3) <> '000');
alter table public.photobooth_prints add constraint photobooth_prints_code_check
  check (effect between 1 and 26 and code ~ '^[A-Z][0-9]{3}$' and left(code, 1) = chr(64 + effect));

create or replace function public.photobooth_print_code(p_code text, p_effect smallint)
returns text language sql immutable set search_path = '' as $$
  select case when p_effect between 1 and 26 and p_effect <> 24 then chr(64 + p_effect) end || p_code
$$;

create function public.photobooth_add_effect(p_name text, p_model text, p_prompt text, p_quality text)
returns jsonb language plpgsql security invoker set search_path = '' as $$
declare
  next_effect smallint;
  created public.photobooth_effect_settings%rowtype;
begin
  lock table public.photobooth_effect_settings in share row exclusive mode;
  select min(candidate)::smallint into next_effect
  from generate_series(1, 26) candidate
  where candidate <> 24 and not exists (
    select 1 from public.photobooth_effect_settings where effect = candidate
  );
  if next_effect is null then return null; end if;
  insert into public.photobooth_effect_settings (effect, name, model, prompt, quality)
  values (next_effect, p_name, p_model, p_prompt, p_quality) returning * into created;
  return to_jsonb(created);
end;
$$;

create function public.photobooth_available_effects(p_code text)
returns jsonb language sql stable security invoker set search_path = '' as $$
  select coalesce(jsonb_agg(jsonb_build_object('effect', e.effect, 'name', e.name) order by e.effect), '[]'::jsonb)
  from public.photobooth_effect_settings e
  where e.active or exists (
    select 1 from public.photobooth_generations g
    where g.effect = e.effect and g.upload_code = p_code and g.status = 'ready' and g.ready_at <= now()
  )
$$;

revoke all on function public.photobooth_add_effect(text, text, text, text),
  public.photobooth_available_effects(text) from public, anon, authenticated;
grant execute on function public.photobooth_add_effect(text, text, text, text),
  public.photobooth_available_effects(text) to service_role;

create or replace function public.photobooth_submit_upload(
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
    values (case when p_mode = 'direct' then 'X' else '' end || lpad(next_code::text, 3, '0'),
      p_storage_path, p_id)
    returning * into upload_row;
  if p_mode = 'direct' then
    insert into public.photobooth_prints (upload_id, effect, code, snapshot_path, uploaded_at)
      values (upload_row.id, 24, upload_row.code, upload_row.storage_path, upload_row.uploaded_at);
  end if;
  return jsonb_build_object('status', 'created', 'code', upload_row.code, 'epoch', state.receipt_epoch);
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
    case when left(p_code, 1) <> 'X' then result_path end);
end;
$$;

create or replace function public.photobooth_save_manual_effect(
  p_code text, p_effect smallint, p_id uuid, p_storage_path text
)
returns jsonb
language plpgsql
security invoker
set search_path = ''
as $$
declare
  source_id uuid;
  previous_path text;
  is_active boolean;
begin
  select id into source_id from public.photobooth_uploads
  where code = p_code and deleted_at is null for update;
  if not found then return jsonb_build_object('found', false); end if;

  select storage_path into previous_path from public.photobooth_generations
  where upload_id = source_id and effect = p_effect for update;

  select active into is_active from public.photobooth_effect_settings
  where effect = p_effect for share;
  if is_active is null or (not is_active and previous_path is null) then
    return jsonb_build_object('found', false, 'unavailable', true);
  end if;

  insert into public.photobooth_generations
    (id, upload_id, upload_code, effect, storage_path, status, claimed_at, ready_at)
  values (p_id, source_id, p_code, p_effect, p_storage_path, 'ready', null, now())
  on conflict (upload_id, effect) do update
    set id = excluded.id, storage_path = excluded.storage_path, status = 'ready',
        claimed_at = null, created_at = now(), ready_at = now();

  return jsonb_build_object('found', true, 'previous_path', previous_path);
end;
$$;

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
  is_active boolean;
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

  -- A shared row lock orders a new claim against an admin status change.
  select active into is_active from public.photobooth_effect_settings
  where effect = p_effect for share;
  if is_active is distinct from true and (
    generation_row.id is null or (generation_row.status = 'working'
      and (generation_row.claimed_at is null or generation_row.claimed_at < now() - interval '150 seconds'))
  ) then
    return jsonb_build_object('found', false, 'unavailable', true);
  end if;

  if generation_row.id is not null then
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

