create function public.photobooth_save_manual_effect(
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
begin
  select id into source_id from public.photobooth_uploads
  where code = p_code and deleted_at is null for update;
  if not found then return jsonb_build_object('found', false); end if;

  select storage_path into previous_path from public.photobooth_generations
  where upload_id = source_id and effect = p_effect for update;

  insert into public.photobooth_generations
    (id, upload_id, upload_code, effect, storage_path, status, claimed_at, ready_at)
  values (p_id, source_id, p_code, p_effect, p_storage_path, 'ready', null, now())
  on conflict (upload_id, effect) do update
    set id = excluded.id, storage_path = excluded.storage_path, status = 'ready',
        claimed_at = null, created_at = now(), ready_at = now();

  return jsonb_build_object('found', true, 'previous_path', previous_path);
end;
$$;

revoke all on function public.photobooth_save_manual_effect(text, smallint, uuid, text) from public, anon, authenticated;
grant execute on function public.photobooth_save_manual_effect(text, smallint, uuid, text) to service_role;
