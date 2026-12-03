-- Squads: a person can be in several families ("小队" in the app). A squad is just a name + members (+ the admin).
-- Dogs: every squad mate can SEE the other's dogs and bring them on a trip, but only the owner edits - except in the
-- families that existed before this migration (legacy_edit), which keep their old mutual edit right.

drop index if exists public.family_members_one_family;

alter table public.families add column legacy_edit boolean not null default false;
update public.families set legacy_edit = true;

-- may I edit this person's dogs? only inside a legacy family we both belong to
create function public.is_family_editor(uid uuid) returns boolean
language sql stable security definer set search_path = '' as $$
  select uid is not null and exists (
    select 1 from public.family_members a
    join public.family_members b on a.family_id = b.family_id
    join public.families f on f.id = a.family_id
    where a.user_id = auth.uid() and a.status = 'accepted' and b.user_id = uid and b.status = 'accepted' and f.legacy_edit
  )
$$;
revoke all on function public.is_family_editor(uuid) from public, anon;
grant execute on function public.is_family_editor(uuid) to authenticated;

drop policy dogs_update_family on public.dogs;
create policy dogs_update_family on public.dogs for update to authenticated
  using (public.is_family_editor(owner_id)) with check (public.is_family_editor(owner_id));

create function public.is_squad_admin(fid uuid) returns boolean
language sql stable security definer set search_path = '' as $$
  select exists (select 1 from public.family_members where family_id = fid and user_id = auth.uid() and role = 'admin' and status = 'accepted')
$$;
revoke all on function public.is_squad_admin(uuid) from public, anon;
grant execute on function public.is_squad_admin(uuid) to authenticated;

-- create: no longer refused when I am already in another squad
create function public.create_squad(p_name text) returns uuid
language plpgsql security definer set search_path = '' as $$
declare fid uuid;
begin
  if auth.uid() is null then raise exception 'not signed in' using errcode = '42501'; end if;
  insert into public.families (name, created_by) values (btrim(p_name), auth.uid()) returning id into fid;
  insert into public.family_members (family_id, user_id, role, status) values (fid, auth.uid(), 'admin', 'accepted');
  return fid;
end $$;

create function public.rename_family(p_family uuid, p_name text) returns void
language plpgsql security definer set search_path = '' as $$
begin
  if not public.is_squad_admin(p_family) then raise exception 'only the squad admin can do this' using errcode = '42501'; end if;
  update public.families set name = btrim(p_name) where id = p_family;
end $$;

create function public.invite_to_family(p_family uuid, p_user uuid) returns void
language plpgsql security definer set search_path = '' as $$
begin
  if not public.is_squad_admin(p_family) then raise exception 'only the squad admin can do this' using errcode = '42501'; end if;
  if not public.is_accepted_buddy(p_user) then raise exception 'not_a_friend'; end if;
  if exists (select 1 from public.family_members where family_id = p_family and user_id = p_user and status = 'accepted') then raise exception 'already_in_family'; end if;
  insert into public.family_members (family_id, user_id, invited_by) values (p_family, p_user, auth.uid()) on conflict do nothing;
end $$;

-- accepting an invitation no longer needs me to be free, and keeps my other invitations
create or replace function public.respond_family_invite(p_family uuid, p_accept boolean) returns void
language plpgsql security definer set search_path = '' as $$
begin
  if not exists (select 1 from public.family_members where family_id = p_family and user_id = auth.uid() and status = 'pending') then
    raise exception 'no_invite';
  end if;
  if p_accept then
    update public.family_members set status = 'accepted' where family_id = p_family and user_id = auth.uid();
  else
    delete from public.family_members where family_id = p_family and user_id = auth.uid() and status = 'pending';
  end if;
end $$;

create function public.remove_family_member(p_family uuid, p_user uuid) returns void
language plpgsql security definer set search_path = '' as $$
declare fname text; was_member boolean;
begin
  if not public.is_squad_admin(p_family) then raise exception 'only the squad admin can do this' using errcode = '42501'; end if;
  if p_user = auth.uid() then raise exception 'use leave_family'; end if;
  select name into fname from public.families where id = p_family;
  select status = 'accepted' into was_member from public.family_members where family_id = p_family and user_id = p_user;
  delete from public.family_members where family_id = p_family and user_id = p_user;
  if coalesce(was_member, false) then perform public.notify(p_user, 'family_removed', null, fname); end if;
end $$;

create function public.leave_family(p_family uuid) returns void
language plpgsql security definer set search_path = '' as $$
declare was_admin boolean; nxt uuid; fname text; m uuid;
begin
  if not exists (select 1 from public.family_members where family_id = p_family and user_id = auth.uid() and status = 'accepted') then raise exception 'not_in_family'; end if;
  select name into fname from public.families where id = p_family;
  select role = 'admin' into was_admin from public.family_members where family_id = p_family and user_id = auth.uid();
  delete from public.family_members where family_id = p_family and user_id = auth.uid();
  for m in select user_id from public.family_members where family_id = p_family and status = 'accepted' loop
    perform public.notify(m, 'family_left', null, fname);
  end loop;
  select user_id into nxt from public.family_members where family_id = p_family and status = 'accepted' order by created_at limit 1;
  if nxt is null then
    delete from public.families where id = p_family;
  elsif was_admin and not exists (select 1 from public.family_members where family_id = p_family and role = 'admin' and status = 'accepted') then
    update public.family_members set role = 'admin' where family_id = p_family and user_id = nxt;
  end if;
end $$;

create function public.disband_family(p_family uuid) returns void
language plpgsql security definer set search_path = '' as $$
declare fname text; m uuid;
begin
  if not public.is_squad_admin(p_family) then raise exception 'only the squad admin can do this' using errcode = '42501'; end if;
  select name into fname from public.families where id = p_family;
  for m in select user_id from public.family_members where family_id = p_family and status = 'accepted' and user_id <> auth.uid() loop
    perform public.notify(m, 'family_disbanded', null, fname);
  end loop;
  delete from public.families where id = p_family;
end $$;

create function public.rotate_family_code(p_family uuid) returns jsonb
language plpgsql security definer set search_path = '' as $$
declare c text := public.new_invite_code(); exp timestamptz := now() + interval '1 hour';
begin
  if not public.is_squad_admin(p_family) then raise exception 'only the squad admin can do this' using errcode = '42501'; end if;
  update public.families set invite_code = c, invite_expires = exp where id = p_family;
  return jsonb_build_object('code', c, 'expires', exp);
end $$;

-- peek / join: "already in" now means already in THIS squad
create or replace function public.peek_family(p_code text) returns jsonb
language plpgsql stable security definer set search_path = '' as $$
declare f public.families;
begin
  if auth.uid() is null then raise exception 'not signed in' using errcode = '28000'; end if;
  select * into f from public.families where invite_code = lower(trim(p_code));
  if not found then return null; end if;
  return jsonb_build_object(
    'name', f.name,
    'members', (select count(*) from public.family_members where family_id = f.id and status = 'accepted'),
    'expired', f.invite_expires is null or f.invite_expires < now(),
    'already_in_family', exists (select 1 from public.family_members where family_id = f.id and user_id = auth.uid() and status = 'accepted')
  );
end $$;

create or replace function public.join_family(p_code text) returns uuid
language plpgsql security definer set search_path = '' as $$
declare f public.families; adm uuid;
begin
  if auth.uid() is null then raise exception 'not signed in' using errcode = '28000'; end if;
  select * into f from public.families where invite_code = lower(trim(p_code));
  if not found then raise exception 'invalid_code'; end if;
  if f.invite_expires is null or f.invite_expires < now() then raise exception 'code_expired'; end if;
  if exists (select 1 from public.family_members where family_id = f.id and user_id = auth.uid() and status = 'accepted') then raise exception 'already_in_family'; end if;
  delete from public.family_members where family_id = f.id and user_id = auth.uid() and status = 'pending';
  insert into public.family_members (family_id, user_id, role, status) values (f.id, auth.uid(), 'member', 'accepted');
  for adm in select user_id from public.family_members where family_id = f.id and role = 'admin' and status = 'accepted' and user_id <> auth.uid() loop
    update public.buddies set status = 'accepted'
      where (requester_id = auth.uid() and addressee_id = adm) or (requester_id = adm and addressee_id = auth.uid());
    if not found then
      insert into public.buddies (requester_id, addressee_id, status) values (adm, auth.uid(), 'accepted');
    end if;
  end loop;
  return f.id;
end $$;

-- bring a whole squad on a trip: every accepted member of a squad I am in (and their dogs)
create function public.add_squad_to_trip(p_trip uuid, p_family uuid, p_dogs boolean default true) returns integer
language plpgsql security definer set search_path = '' as $$
declare ids uuid[]; n integer;
begin
  if not public.is_trip_leader(p_trip) then raise exception 'only the trip leader can do this' using errcode = '42501'; end if;
  if not exists (select 1 from public.family_members where family_id = p_family and user_id = auth.uid() and status = 'accepted') then raise exception 'not_in_family'; end if;
  select coalesce(array_agg(user_id), '{}') into ids from public.family_members where family_id = p_family and status = 'accepted' and user_id <> auth.uid();
  insert into public.trip_members (trip_id, user_id) select p_trip, u from unnest(ids) u on conflict do nothing;
  get diagnostics n = row_count;
  if p_dogs then
    insert into public.trip_dogs (trip_id, dog_id) select p_trip, d.id from public.dogs d where d.owner_id = any (ids) on conflict do nothing;
  end if;
  return n;
end $$;

revoke all on function public.create_squad(text), public.rename_family(uuid, text), public.invite_to_family(uuid, uuid),
  public.remove_family_member(uuid, uuid), public.leave_family(uuid), public.disband_family(uuid), public.rotate_family_code(uuid),
  public.add_squad_to_trip(uuid, uuid, boolean) from public, anon;
grant execute on function public.create_squad(text), public.rename_family(uuid, text), public.invite_to_family(uuid, uuid),
  public.remove_family_member(uuid, uuid), public.leave_family(uuid), public.disband_family(uuid), public.rotate_family_code(uuid),
  public.add_squad_to_trip(uuid, uuid, boolean) to authenticated;
