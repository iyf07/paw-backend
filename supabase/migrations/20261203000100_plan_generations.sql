-- One row per AI trip-plan generation: the plan-trip Edge Function (service role) counts a person's recent rows to cap use.
-- Nobody but the function reads or writes it.
create table public.plan_generations (
  id           bigint generated always as identity primary key,
  trip_id      uuid not null references public.trips (id) on delete cascade,
  requested_by uuid references auth.users (id) on delete set null,
  created_at   timestamptz not null default now()
);
create index plan_generations_by_user on public.plan_generations (requested_by, created_at desc);
alter table public.plan_generations enable row level security;
revoke all on public.plan_generations from anon, authenticated;
