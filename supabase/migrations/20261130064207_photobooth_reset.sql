create table public.photobooth_write_leases (
  id uuid primary key,
  expires_at timestamptz not null
);

create table public.photobooth_reset_state (
  singleton boolean primary key default true check (singleton),
  pending boolean not null default false,
  owner uuid,
  expires_at timestamptz,
  requests uuid[] not null default '{}',
  completed uuid[] not null default '{}'
);

alter table public.photobooth_write_leases enable row level security;
alter table public.photobooth_reset_state enable row level security;
revoke all on public.photobooth_write_leases, public.photobooth_reset_state from public, anon, authenticated;
insert into public.photobooth_reset_state default values;

-- Leases outlive the maximum Edge Function wall-clock lifetime. A terminated
-- request stops blocking maintenance when its lease expires.
create function public.photobooth_begin_write(p_id uuid)
returns boolean
language plpgsql
security definer
set search_path = ''
as $$
declare
  resetting boolean;
begin
  select pending into resetting from public.photobooth_reset_state for update;
  if resetting then return false; end if;

  delete from public.photobooth_write_leases where expires_at <= now();
  insert into public.photobooth_write_leases values (p_id, now() + interval '10 minutes');
  return true;
end;
$$;

create function public.photobooth_end_write(p_id uuid)
returns void
language sql
security definer
set search_path = ''
as $$
  delete from public.photobooth_write_leases where id = p_id;
$$;

create function public.photobooth_start_reset(p_id uuid)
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
         requests = case when p_id = any(requests) then requests else array_append(requests, p_id) end;
  return 'started';
end;
$$;

create function public.photobooth_reset_files(p_id uuid)
returns jsonb
language sql
security definer
set search_path = ''
as $$
  select case when exists (select 1 from public.photobooth_reset_state where owner = p_id and expires_at > now())
    then coalesce((
      select jsonb_agg(file.name)
      from (
        select name from storage.objects where bucket_id = 'photobooth-private' order by name limit 100
      ) as file
    ), '[]'::jsonb)
    else null end;
$$;

create function public.photobooth_finish_reset(p_id uuid, p_complete boolean)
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
         requests = case when p_complete then '{}'::uuid[] else requests end;
  return true;
end;
$$;

revoke all on function public.photobooth_begin_write(uuid), public.photobooth_end_write(uuid),
  public.photobooth_start_reset(uuid), public.photobooth_reset_files(uuid),
  public.photobooth_finish_reset(uuid, boolean) from public, anon, authenticated;
grant execute on function public.photobooth_begin_write(uuid), public.photobooth_end_write(uuid),
  public.photobooth_start_reset(uuid), public.photobooth_reset_files(uuid),
  public.photobooth_finish_reset(uuid, boolean) to service_role;
