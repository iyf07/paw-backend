-- Everyone always has a family ("my family", named after them), so dogs always have a home.
-- Joining another family leaves the old one: alone -> the dogs move along to the new family; with others -> the dogs stay.

-- make (or find) a person's family and give it any of their dogs that have none
create function public.ensure_family(uid uuid) returns uuid
language plpgsql security definer set search_path = '' as $$
declare fid uuid; nm text;
begin
  select family_id into fid from public.family_members where user_id = uid and is_family and status = 'accepted';
  if fid is null then
    select coalesce(nullif(btrim(display_name), ''), 'Family') into nm from public.profiles where id = uid;
    insert into public.families (name, created_by, kind) values (coalesce(nm, 'Family'), uid, 'family') returning id into fid;
    insert into public.family_members (family_id, user_id, role, status) values (fid, uid, 'admin', 'accepted');
  end if;
  update public.dogs set family_id = fid where owner_id = uid and family_id is null;
  return fid;
end $$;
revoke all on function public.ensure_family(uuid) from public, anon, authenticated;

create function public.profiles_make_family() returns trigger
language plpgsql security definer set search_path = '' as $$
begin
  perform public.ensure_family(new.id);
  return new;
end $$;
revoke all on function public.profiles_make_family() from public, anon, authenticated;
create trigger profiles_make_family after insert on public.profiles for each row execute function public.profiles_make_family();

-- everyone who has none gets one now
do $$ declare p record; begin for p in select id from public.profiles loop perform public.ensure_family(p.id); end loop; end $$;

-- the dog trigger reuses it
create or replace function public.dogs_set_family() returns trigger
language plpgsql security definer set search_path = '' as $$
begin
  if new.family_id is null then new.family_id := public.ensure_family(new.owner_id); end if;
  return new;
end $$;

-- the leave logic for any person (no new family is made here)
create function public.leave_family_core(p_family uuid, p_uid uuid) returns void
language plpgsql security definer set search_path = '' as $$
declare was_admin boolean; nxt uuid; fname text; m uuid; k text;
begin
  select name, kind into fname, k from public.families where id = p_family;
  select role = 'admin' into was_admin from public.family_members where family_id = p_family and user_id = p_uid;
  if k = 'squad' then
    delete from public.squad_dogs sd using public.dogs d
      where sd.family_id = p_family and sd.dog_id = d.id
        and d.family_id in (select family_id from public.family_members where user_id = p_uid and is_family and status = 'accepted');
  end if;
  delete from public.family_members where family_id = p_family and user_id = p_uid;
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
      update public.dogs set owner_id = (select user_id from public.family_members where family_id = p_family and role = 'admin' and status = 'accepted' limit 1)
        where family_id = p_family and owner_id = p_uid;
    end if;
  end if;
end $$;
revoke all on function public.leave_family_core(uuid, uuid) from public, anon, authenticated;

create or replace function public.leave_family(p_family uuid) returns void
language plpgsql security definer set search_path = '' as $$
declare k text;
begin
  if not exists (select 1 from public.family_members where family_id = p_family and user_id = auth.uid() and status = 'accepted') then raise exception 'not_in_family'; end if;
  select kind into k from public.families where id = p_family;
  perform public.leave_family_core(p_family, auth.uid());
  if k = 'family' then perform public.ensure_family(auth.uid()); end if;
end $$;

-- before joining a family: leave my current one (alone: my dogs move to the new family; with others: they stay)
create function public.prepare_family_join(p_target uuid) returns void
language plpgsql security definer set search_path = '' as $$
declare mine uuid; adm uuid;
begin
  select family_id into mine from public.family_members where user_id = auth.uid() and is_family and status = 'accepted';
  if mine is null or mine = p_target then return; end if;
  if (select count(*) from public.family_members where family_id = mine and status = 'accepted') = 1 then
    select user_id into adm from public.family_members where family_id = p_target and role = 'admin' and status = 'accepted' limit 1;
    update public.dogs set family_id = p_target, owner_id = coalesce(adm, owner_id) where family_id = mine;
  end if;
  perform public.leave_family_core(mine, auth.uid());
end $$;
revoke all on function public.prepare_family_join(uuid) from public, anon, authenticated;

-- inviting someone who already has a family is fine now (they leave it when they accept)
create or replace function public.invite_to_family(p_family uuid, p_user uuid) returns void
language plpgsql security definer set search_path = '' as $$
begin
  if not public.is_squad_admin(p_family) then raise exception 'only the squad admin can do this' using errcode = '42501'; end if;
  if not public.is_accepted_buddy(p_user) then raise exception 'not_a_friend'; end if;
  if exists (select 1 from public.family_members where family_id = p_family and user_id = p_user and status = 'accepted') then raise exception 'already_in_family'; end if;
  insert into public.family_members (family_id, user_id, invited_by) values (p_family, p_user, auth.uid()) on conflict do nothing;
end $$;

create or replace function public.respond_family_invite(p_family uuid, p_accept boolean) returns void
language plpgsql security definer set search_path = '' as $$
begin
  if not exists (select 1 from public.family_members where family_id = p_family and user_id = auth.uid() and status = 'pending') then
    raise exception 'no_invite';
  end if;
  if p_accept then
    if exists (select 1 from public.families where id = p_family and kind = 'family') then perform public.prepare_family_join(p_family); end if;
    update public.family_members set status = 'accepted' where family_id = p_family and user_id = auth.uid();
  else
    delete from public.family_members where family_id = p_family and user_id = auth.uid() and status = 'pending';
  end if;
end $$;

create or replace function public.peek_family(p_code text) returns jsonb
language plpgsql stable security definer set search_path = '' as $$
declare f public.families; mine uuid; solo boolean;
begin
  if auth.uid() is null then raise exception 'not signed in' using errcode = '28000'; end if;
  select * into f from public.families where invite_code = lower(trim(p_code));
  if not found then return null; end if;
  select family_id into mine from public.family_members where user_id = auth.uid() and is_family and status = 'accepted';
  solo := mine is not null and (select count(*) from public.family_members where family_id = mine and status = 'accepted') = 1;
  return jsonb_build_object(
    'name', f.name,
    'kind', f.kind,
    'members', (select count(*) from public.family_members where family_id = f.id and status = 'accepted'),
    'expired', f.invite_expires is null or f.invite_expires < now(),
    'already_in_family', exists (select 1 from public.family_members where family_id = f.id and user_id = auth.uid() and status = 'accepted'),
    'leaves_family', f.kind = 'family' and mine is not null and mine <> f.id,
    'moves_dogs', f.kind = 'family' and solo and mine <> f.id and exists (select 1 from public.dogs where family_id = mine)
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
  if f.kind = 'family' then perform public.prepare_family_join(f.id); end if;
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

-- removed from a family: a fresh family of my own (my dogs that were mine stay behind with the admin)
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
  if k = 'family' and coalesce(was_member, false) then perform public.ensure_family(p_user); end if;
  if coalesce(was_member, false) then perform public.notify(p_user, 'family_removed', null, fname); end if;
end $$;

-- disbanding a family: every member gets a family of their own (their dogs go with them)
create or replace function public.disband_family(p_family uuid) returns void
language plpgsql security definer set search_path = '' as $$
declare fname text; m uuid; k text; ms uuid[];
begin
  if not public.is_squad_admin(p_family) then raise exception 'only the squad admin can do this' using errcode = '42501'; end if;
  select name, kind into fname, k from public.families where id = p_family;
  select coalesce(array_agg(user_id), '{}') into ms from public.family_members where family_id = p_family and status = 'accepted';
  for m in select unnest(ms) loop
    if m <> auth.uid() then perform public.notify(m, 'family_disbanded', null, fname); end if;
  end loop;
  delete from public.families where id = p_family;
  if k = 'family' then
    foreach m in array ms loop perform public.ensure_family(m); end loop;
  end if;
end $$;
