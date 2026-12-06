-- Names the AI has already suggested for a trip (home picks and AI ideas), so a new search never repeats them.
create table public.ai_suggested (
  trip_id    uuid not null references public.trips (id) on delete cascade,
  title_key  text not null,
  created_at timestamptz not null default now(),
  primary key (trip_id, title_key)
);
alter table public.ai_suggested enable row level security;
revoke all on public.ai_suggested from anon, authenticated;
