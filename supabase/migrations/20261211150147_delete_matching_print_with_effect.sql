-- Only an explicit effect deletion removes the matching print.
-- Return both private file paths for cleanup through the Storage API.
create or replace function public.photobooth_delete_generation(p_code text, p_effect smallint)
returns jsonb language plpgsql security definer set search_path = '' as $$
declare
  source_id uuid;
  result_path text;
  print_path text;
begin
  delete from public.photobooth_generations
    where upload_code = p_code and effect = p_effect
    returning upload_id, storage_path into source_id, result_path;
  if not found then return jsonb_build_object('found', false); end if;

  delete from public.photobooth_prints
    where upload_id = source_id and effect = p_effect
    returning snapshot_path into print_path;
  return jsonb_build_object('found', true, 'storage_path', result_path, 'snapshot_path', print_path);
end;
$$;
