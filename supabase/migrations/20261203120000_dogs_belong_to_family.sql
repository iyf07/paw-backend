-- Dogs belong to a FAMILY (not a person). Every family member may edit them. The family founder (admin) is responsible:
-- when a member leaves or is removed, the dogs they made stay in the family and move to the admin.
-- Squads do not create dogs: a squad only lists dogs its members' families add to it (squad_dogs), which are the dogs
-- that go along when the squad is put on a trip.

alter table public.dogs add column family_id uuid references public.families(id) on delete set null;
create index dogs_family on public.dogs (family_id);

-- every owner gets a family (named after them) if they have none, then every dog points at its owner's family
do $$
declare o record; fid uuid;
begin
  for o in
    select distinct d.owner_id, coalesce(nullif(btrim(p.display_name), ''), 'Family') nm
    from public.dogs d left join public.profiles p on p.id = d.owner_id
    where not exists (select 1 from public.family_members m where m.user_id = d.owner_id and m.is_family and m.status = 'accepted')
  loop
    insert into public.families (name, created_by, kind) values (o.nm, o.owner_id, 'family') returning id into fid;
    insert into public.family_members (family_id, user_id, role, status) values (fid, o.owner_id, 'admin', 'accepted');
  end loop;
  update public.dogs d set family_id = m.family_id
    from public.family_members m where m.user_id = d.owner_id and m.is_family and m.status = 'accepted';
end $$;

create function public.is_dog_family_member(fid uuid) returns boolean
language sql stable security definer set search_path = '' as $$
  select fid is not null and exists (select 1 from public.family_members where family_id = fid and user_id = auth.uid() and status = 'accepted')
$$;
create function public.is_dog_family_admin(fid uuid) returns boolean
language sql stable security definer set search_path = '' as $$
  select fid is not null and exists (select 1 from public.family_members where family_id = fid and user_id = auth.uid() and status = 'accepted' and role = 'admin')
$$;

create table public.squad_dogs (
  family_id uuid not null references public.families(id) on delete cascade,
  dog_id uuid not null references public.dogs(id) on delete cascade,
  added_by uuid references public.profiles(id) on delete set null,
  created_at timestamptz not null default now(),
  primary key (family_id, dog_id)
);
alter table public.squad_dogs enable row level security;
create policy squad_dogs_select on public.squad_dogs for select to authenticated using (public.is_family_visible(family_id));

create function public.dog_in_my_squad(did uuid) returns boolean
language sql stable security definer set search_path = '' as $$
  select exists (
    select 1 from public.squad_dogs sd join public.family_members m on m.family_id = sd.family_id
    where sd.dog_id = did and m.user_id = auth.uid() and m.status = 'accepted'
  )
$$;

-- dogs: the family edits, squads show only what was added
drop policy dogs_update_family on public.dogs;
create policy dogs_update_family on public.dogs for update to authenticated
  using (public.is_dog_family_member(family_id)) with check (public.is_dog_family_member(family_id));
drop policy dogs_select_family on public.dogs;
create policy dogs_select_family on public.dogs for select to authenticated
  using (public.is_dog_family_member(family_id) or public.dog_in_my_squad(id));
drop policy dogs_delete on public.dogs;
create policy dogs_delete on public.dogs for delete to authenticated
  using (owner_id = (select auth.uid()) or public.is_dog_family_admin(family_id));

-- a new dog joins my family; if I have none one is made (named after me)
create function public.dogs_set_family() returns trigger
language plpgsql security definer set search_path = '' as $$
declare fid uuid; nm text;
begin
  if new.family_id is null then
    select family_id into fid from public.family_members where user_id = new.owner_id and is_family and status = 'accepted';
    if fid is null then
      select coalesce(nullif(btrim(display_name), ''), 'Family') into nm from public.profiles where id = new.owner_id;
      insert into public.families (name, created_by, kind) values (coalesce(nm, 'Family'), new.owner_id, 'family') returning id into fid;
      insert into public.family_members (family_id, user_id, role, status) values (fid, new.owner_id, 'admin', 'accepted');
    end if;
    new.family_id := fid;
  end if;
  return new;
end $$;
create trigger dogs_set_family before insert on public.dogs for each row execute function public.dogs_set_family();

-- add or take away one of my family's dogs in a squad I am in
create function public.set_squad_dog(p_squad uuid, p_dog uuid, p_on boolean) returns void
language plpgsql security definer set search_path = '' as $$
declare dfam uuid;
begin
  if not exists (select 1 from public.family_members where family_id = p_squad and user_id = auth.uid() and status = 'accepted') then raise exception 'not_in_family'; end if;
  select family_id into dfam from public.dogs where id = p_dog;
  if not public.is_dog_family_member(dfam) then raise exception 'not_your_dog' using errcode = '42501'; end if;
  if p_on then
    insert into public.squad_dogs (family_id, dog_id, added_by) values (p_squad, p_dog, auth.uid()) on conflict do nothing;
  else
    delete from public.squad_dogs where family_id = p_squad and dog_id = p_dog;
  end if;
end $$;
revoke all on function public.set_squad_dog(uuid, uuid, boolean), public.is_dog_family_member(uuid), public.is_dog_family_admin(uuid), public.dog_in_my_squad(uuid) from public, anon;
grant execute on function public.set_squad_dog(uuid, uuid, boolean), public.is_dog_family_member(uuid), public.is_dog_family_admin(uuid), public.dog_in_my_squad(uuid) to authenticated;

-- leaving / being removed: in a family the dogs stay and go to the admin; in a squad my family's dogs leave the list
create or replace function public.remove_family_member(p_family uuid, p_user uuid) returns void
language plpgsql security definer set search_path = '' as $$
declare fname text; was_member boolean; k text;
begin
  if not public.is_squad_admin(p_family) then raise exception 'only the squad admin can do this' using errcode = '42501'; end if;
  if p_user = auth.uid() then raise exception 'use leave_family'; end if;
  select name, kind into fname, k from public.families where id = p_family;
  select status = 'accepted' into was_member from public.family_members where family_id = p_family and user_id = p_user;
  if k = 'family' then
    update public.dogs set owner_id = auth.uid() where family_id = p_family and owner_id = p_user;
  else
    delete from public.squad_dogs sd using public.dogs d
      where sd.family_id = p_family and sd.dog_id = d.id
        and d.family_id in (select family_id from public.family_members where user_id = p_user and is_family and status = 'accepted');
  end if;
  delete from public.family_members where family_id = p_family and user_id = p_user;
  if coalesce(was_member, false) then perform public.notify(p_user, 'family_removed', null, fname); end if;
end $$;

create or replace function public.leave_family(p_family uuid) returns void
language plpgsql security definer set search_path = '' as $$
declare was_admin boolean; nxt uuid; fname text; m uuid; k text;
begin
  if not exists (select 1 from public.family_members where family_id = p_family and user_id = auth.uid() and status = 'accepted') then raise exception 'not_in_family'; end if;
  select name, kind into fname, k from public.families where id = p_family;
  select role = 'admin' into was_admin from public.family_members where family_id = p_family and user_id = auth.uid();
  if k = 'squad' then
    delete from public.squad_dogs sd using public.dogs d
      where sd.family_id = p_family and sd.dog_id = d.id
        and d.family_id in (select family_id from public.family_members where user_id = auth.uid() and is_family and status = 'accepted');
  end if;
  delete from public.family_members where family_id = p_family and user_id = auth.uid();
  for m in select user_id from public.family_members where family_id = p_family and status = 'accepted' loop
    perform public.notify(m, 'family_left', null, fname);
  end loop;
  select user_id into nxt from public.family_members where family_id = p_family and status = 'accepted' order by (role = 'admin') desc, created_at limit 1;
  if nxt is null then
    delete from public.families where id = p_family;
  else
    if was_admin and not exists (select 1 from public.family_members where family_id = p_family and role = 'admin' and status = 'accepted') then
      update public.family_members set role = 'admin' where family_id = p_family and user_id = nxt;
    end if;
    if k = 'family' then
      -- the dogs stay with the family, in the care of its admin
      update public.dogs set owner_id = (select user_id from public.family_members where family_id = p_family and role = 'admin' and status = 'accepted' limit 1)
        where family_id = p_family and owner_id = auth.uid();
    end if;
  end if;
end $$;

-- bring a family or squad on a trip: its members and their dogs (a family: all its dogs; a squad: the dogs added to it)
create or replace function public.add_squad_to_trip(p_trip uuid, p_family uuid, p_dogs boolean default true) returns integer
language plpgsql security definer set search_path = '' as $$
declare ids uuid[]; n integer; k text;
begin
  if not public.is_trip_leader(p_trip) then raise exception 'only the trip leader can do this' using errcode = '42501'; end if;
  if not exists (select 1 from public.family_members where family_id = p_family and user_id = auth.uid() and status = 'accepted') then raise exception 'not_in_family'; end if;
  select kind into k from public.families where id = p_family;
  select coalesce(array_agg(user_id), '{}') into ids from public.family_members where family_id = p_family and status = 'accepted' and user_id <> auth.uid();
  insert into public.trip_members (trip_id, user_id) select p_trip, u from unnest(ids) u on conflict do nothing;
  get diagnostics n = row_count;
  if p_dogs then
    if k = 'family' then
      insert into public.trip_dogs (trip_id, dog_id) select p_trip, d.id from public.dogs d where d.family_id = p_family on conflict do nothing;
    else
      insert into public.trip_dogs (trip_id, dog_id) select p_trip, sd.dog_id from public.squad_dogs sd where sd.family_id = p_family on conflict do nothing;
    end if;
  end if;
  return n;
end $$;
