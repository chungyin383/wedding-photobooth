create table public.photobooth_effect_settings (
  effect smallint primary key check (effect between 1 and 3),
  model text not null check (length(model) between 1 and 128),
  prompt text not null check (length(btrim(prompt)) between 1 and 4000)
);

alter table public.photobooth_effect_settings enable row level security;

revoke all on public.photobooth_effect_settings from public, anon, authenticated, service_role;
grant select, insert, update on public.photobooth_effect_settings to service_role;
