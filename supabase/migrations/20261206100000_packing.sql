-- Packing lists. A family keeps a template (what it always brings, grouped by category); every trip gets a list per family:
-- the template plus what the AI found missing. The family's members tick things off together.
create function public.is_family_accepted(fid uuid) returns boolean
language sql stable security definer set search_path = '' as $$
  select exists (select 1 from public.family_members where family_id = fid and user_id = auth.uid() and status = 'accepted')
$$;
revoke all on function public.is_family_accepted(uuid) from public, anon;
grant execute on function public.is_family_accepted(uuid) to authenticated;

create table public.family_packing (
  id         uuid primary key default gen_random_uuid(),
  family_id  uuid not null references public.families (id) on delete cascade,
  category   text not null check (char_length(btrim(category)) between 1 and 40),
  label      text not null check (char_length(btrim(label)) between 1 and 80),
  sort       int not null default 0,
  created_at timestamptz not null default now(),
  unique (family_id, category, label)
);
create index family_packing_family on public.family_packing (family_id);

create table public.trip_packing (
  id         uuid primary key default gen_random_uuid(),
  trip_id    uuid not null references public.trips (id) on delete cascade,
  family_id  uuid not null references public.families (id) on delete cascade,
  category   text not null check (char_length(btrim(category)) between 1 and 40),
  label      text not null check (char_length(btrim(label)) between 1 and 80),
  source     text not null default 'manual' check (source in ('template', 'ai', 'manual')),
  checked    boolean not null default false,
  checked_by uuid references public.profiles (id) on delete set null,
  sort       int not null default 0,
  created_at timestamptz not null default now(),
  unique (trip_id, family_id, category, label)
);
create index trip_packing_trip_family on public.trip_packing (trip_id, family_id);

alter table public.family_packing enable row level security;
alter table public.trip_packing enable row level security;
revoke all on public.family_packing, public.trip_packing from anon, authenticated;
grant select, insert, update, delete on public.family_packing, public.trip_packing to authenticated;

create policy family_packing_all on public.family_packing for all to authenticated
  using (public.is_family_accepted(family_id)) with check (public.is_family_accepted(family_id));
create policy trip_packing_all on public.trip_packing for all to authenticated
  using (public.is_family_accepted(family_id) and public.is_trip_member(trip_id))
  with check (public.is_family_accepted(family_id) and public.is_trip_member(trip_id));
