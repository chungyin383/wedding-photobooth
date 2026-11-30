-- PostgREST rejects updates without a WHERE clause, even on a singleton table.
create or replace function public.photobooth_start_reset(p_id uuid)
returns text
language plpgsql
security definer
set search_path = ''
as $$
declare
  state public.photobooth_reset_state%rowtype;
begin
  select * into state from public.photobooth_reset_state for update;
  if p_id = any(state.completed) then return 'completed'; end if;
  if state.owner is not null and state.expires_at > now() then return 'busy'; end if;
  if exists (select 1 from public.photobooth_write_leases where expires_at > now()) then return 'busy'; end if;

  if not state.pending then
    truncate public.photobooth_prints, public.photobooth_generations, public.photobooth_uploads;
    alter sequence public.photobooth_upload_code_seq restart with 1;
  end if;
  update public.photobooth_reset_state
     set pending = true, owner = p_id, expires_at = now() + interval '10 minutes',
         requests = case when p_id = any(requests) then requests else array_append(requests, p_id) end
   where singleton;
  return 'started';
end;
$$;

create or replace function public.photobooth_finish_reset(p_id uuid, p_complete boolean)
returns boolean
language plpgsql
security definer
set search_path = ''
as $$
declare
  current_owner uuid;
begin
  select owner into current_owner from public.photobooth_reset_state for update;
  if current_owner is distinct from p_id then return false; end if;
  if p_complete and exists (select 1 from storage.objects where bucket_id = 'photobooth-private') then
    return false;
  end if;

  update public.photobooth_reset_state
     set pending = not p_complete, owner = null, expires_at = null,
         completed = case when p_complete then completed || requests else completed end,
         requests = case when p_complete then '{}'::uuid[] else requests end
   where singleton;
  return true;
end;
$$;
