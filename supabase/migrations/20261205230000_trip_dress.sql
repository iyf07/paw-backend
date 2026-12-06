-- The AI dress guide of a trip (what the people and the dogs should wear / pack for the forecast). Written by the dress-guide function.
create table public.trip_dress (
  trip_id    uuid primary key references public.trips (id) on delete cascade,
  people     text not null default '' check (length(people) <= 500),
  dogs       text not null default '' check (length(dogs) <= 500),
  updated_at timestamptz not null default now()
);
alter table public.trip_dress enable row level security;
revoke all on public.trip_dress from anon, authenticated;
grant select on public.trip_dress to authenticated;
create policy "members read the dress guide" on public.trip_dress for select to authenticated using (public.is_trip_member(trip_id));
