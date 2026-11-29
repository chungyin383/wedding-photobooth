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
  begin
    next_code := nextval('public.photobooth_upload_code_seq');
  exception when sqlstate '2200H' then
    return null;
  end;
  result_code := lpad(next_code::text, 3, '0');
  insert into public.photobooth_uploads (code, storage_path)
  values (result_code, p_storage_path)
  returning uploaded_at into inserted_at;
  return jsonb_build_object('code', result_code, 'uploaded_at', inserted_at);
end;
$$;
