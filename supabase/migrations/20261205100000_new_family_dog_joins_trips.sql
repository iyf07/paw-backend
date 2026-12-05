-- A dog added to a family joins the family's open trips: every trip that is not finished, that has a member of the family on it
-- and that already brings at least one dog of that family (so people who went without their dogs are not touched).
create or replace function public.dog_join_family_trips() returns trigger
language plpgsql security definer set search_path = '' as $$
begin
  if new.family_id is null or not exists (select 1 from public.families where id = new.family_id and kind = 'family') then return new; end if;
  insert into public.trip_dogs (trip_id, dog_id)
  select t.id, new.id from public.trips t
  where t.status <> 'completed'
    and exists (select 1 from public.trip_members tm join public.family_members fm on fm.user_id = tm.user_id and fm.status = 'accepted' where tm.trip_id = t.id and fm.family_id = new.family_id)
    and exists (select 1 from public.trip_dogs td join public.dogs d on d.id = td.dog_id where td.trip_id = t.id and d.family_id = new.family_id)
  on conflict do nothing;
  return new;
end $$;

drop trigger if exists dogs_join_family_trips on public.dogs;
create trigger dogs_join_family_trips after insert on public.dogs for each row execute function public.dog_join_family_trips();

-- the dog added today that missed its trip
insert into public.trip_dogs (trip_id, dog_id)
select t.id, d.id from public.dogs d join public.trips t on t.status <> 'completed'
where d.family_id is not null and d.created_at > '2026-12-05'
  and exists (select 1 from public.families f where f.id = d.family_id and f.kind = 'family')
  and exists (select 1 from public.trip_members tm join public.family_members fm on fm.user_id = tm.user_id and fm.status = 'accepted' where tm.trip_id = t.id and fm.family_id = d.family_id)
  and exists (select 1 from public.trip_dogs td join public.dogs d2 on d2.id = td.dog_id where td.trip_id = t.id and d2.family_id = d.family_id)
on conflict do nothing;
