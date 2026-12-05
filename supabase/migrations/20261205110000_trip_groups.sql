-- Which family / squads were invited on a trip. The row keeps a snapshot of who and which dogs came with the group, so
-- (a) people and dogs that sit in several invited groups appear once and stay while any of those groups is still on the trip,
-- (b) taking a group off removes only what no other group (and not the leader) still covers.
create table public.trip_groups (
  trip_id   uuid not null references public.trips (id) on delete cascade,
  family_id uuid not null,
  name      text not null,
  kind      text not null check (kind in ('family', 'squad')),
  user_ids  uuid[] not null default '{}',
  dog_ids   uuid[] not null default '{}',
  added_by  uuid default auth.uid() references auth.users (id) on delete set null,
  added_at  timestamptz not null default now(),
  primary key (trip_id, family_id)
);
alter table public.trip_groups enable row level security;
create policy trip_groups_select on public.trip_groups for select to authenticated using (public.is_trip_member(trip_id));
revoke all on public.trip_groups from anon;
revoke insert, update, delete on public.trip_groups from authenticated;
grant select on public.trip_groups to authenticated;
alter publication supabase_realtime add table public.trip_groups;

-- bring a family or squad on a trip (or take it off); leader only, and only a group the leader is in
create or replace function public.set_trip_group(p_trip uuid, p_family uuid, p_on boolean, p_dogs boolean default true) returns void
language plpgsql security definer set search_path = '' as $$
declare f record; uids uuid[]; dids uuid[]; keep_u uuid[]; keep_d uuid[]; leader uuid;
begin
  if not public.is_trip_leader(p_trip) then raise exception 'only the trip leader can do this' using errcode = '42501'; end if;
  select creator_id into leader from public.trips where id = p_trip;
  if p_on then
    if not exists (select 1 from public.family_members where family_id = p_family and user_id = auth.uid() and status = 'accepted') then raise exception 'not_in_family'; end if;
    select id, name, kind into f from public.families where id = p_family;
    select coalesce(array_agg(user_id), '{}') into uids from public.family_members where family_id = p_family and status = 'accepted';
    if p_dogs then
      if f.kind = 'family' then select coalesce(array_agg(id), '{}') into dids from public.dogs where family_id = p_family;
      else select coalesce(array_agg(dog_id), '{}') into dids from public.squad_dogs where family_id = p_family; end if;
    else dids := '{}'; end if;
    insert into public.trip_members (trip_id, user_id) select p_trip, u from unnest(uids) u on conflict do nothing;
    insert into public.trip_dogs (trip_id, dog_id) select p_trip, d from unnest(dids) d on conflict do nothing;
    insert into public.trip_groups (trip_id, family_id, name, kind, user_ids, dog_ids) values (p_trip, p_family, f.name, f.kind, uids, dids)
      on conflict (trip_id, family_id) do update set name = excluded.name, user_ids = excluded.user_ids, dog_ids = excluded.dog_ids;
  else
    select user_ids, dog_ids into uids, dids from public.trip_groups where trip_id = p_trip and family_id = p_family;
    if not found then return; end if;
    delete from public.trip_groups where trip_id = p_trip and family_id = p_family;
    select coalesce(array_agg(distinct u), '{}') into keep_u from public.trip_groups g, unnest(g.user_ids) u where g.trip_id = p_trip;
    select coalesce(array_agg(distinct d), '{}') into keep_d from public.trip_groups g, unnest(g.dog_ids) d where g.trip_id = p_trip;
    delete from public.trip_dogs where trip_id = p_trip and dog_id = any (dids) and not dog_id = any (keep_d);
    delete from public.trip_members where trip_id = p_trip and user_id = any (uids) and user_id <> leader and not user_id = any (keep_u);
  end if;
end $$;
revoke execute on function public.set_trip_group(uuid, uuid, boolean, boolean) from public, anon;
grant execute on function public.set_trip_group(uuid, uuid, boolean, boolean) to authenticated;
