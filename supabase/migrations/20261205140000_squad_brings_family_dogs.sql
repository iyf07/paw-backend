-- A person who is in a squad brings all the dogs of their own family (not the other family members); a new dog of that
-- family joins the squads its members are in. Backfills existing squads.
create or replace function public.member_joins_squad_dogs() returns trigger
language plpgsql security definer set search_path = '' as $$
begin
  if new.status = 'accepted' and exists (select 1 from public.families f where f.id = new.family_id and f.kind = 'squad') then
    insert into public.squad_dogs (family_id, dog_id, added_by)
    select new.family_id, d.id, new.user_id
    from public.family_members h join public.dogs d on d.family_id = h.family_id
    where h.user_id = new.user_id and h.is_family and h.status = 'accepted'
    on conflict do nothing;
  end if;
  return new;
end $$;
create trigger family_members_squad_dogs after insert or update of status on public.family_members
  for each row execute function public.member_joins_squad_dogs();

create or replace function public.dog_joins_squads() returns trigger
language plpgsql security definer set search_path = '' as $$
begin
  if new.family_id is not null then
    insert into public.squad_dogs (family_id, dog_id, added_by)
    select s.family_id, new.id, null
    from public.family_members h
    join public.family_members s on s.user_id = h.user_id and s.status = 'accepted' and not s.is_family
    join public.families f on f.id = s.family_id and f.kind = 'squad'
    where h.family_id = new.family_id and h.is_family and h.status = 'accepted'
    on conflict do nothing;
  end if;
  return new;
end $$;
create trigger dogs_join_squads after insert on public.dogs for each row execute function public.dog_joins_squads();

insert into public.squad_dogs (family_id, dog_id, added_by)
select s.family_id, d.id, s.user_id
from public.family_members s
join public.families f on f.id = s.family_id and f.kind = 'squad'
join public.family_members h on h.user_id = s.user_id and h.is_family and h.status = 'accepted'
join public.dogs d on d.family_id = h.family_id
where s.status = 'accepted' and not s.is_family
on conflict do nothing;
