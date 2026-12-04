-- the "owner cannot change" guard on dogs now lets the family functions move dogs to the admin (leaving, removing, joining)
create or replace function public.dogs_keep_owner() returns trigger language plpgsql as $$
begin
  if new.owner_id is distinct from old.owner_id and coalesce(current_setting('pawtrip.owner_move', true), '') <> 'on' then
    raise exception 'owner cannot change' using errcode = '42501';
  end if;
  return new;
end $$;

create or replace function public.leave_family_core(p_family uuid, p_uid uuid) returns void
language plpgsql security definer set search_path = '' as $$
declare was_admin boolean; nxt uuid; fname text; m uuid; k text;
begin
  perform set_config('pawtrip.owner_move', 'on', true);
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

create or replace function public.prepare_family_join(p_target uuid) returns void
language plpgsql security definer set search_path = '' as $$
declare mine uuid; adm uuid;
begin
  perform set_config('pawtrip.owner_move', 'on', true);
  select family_id into mine from public.family_members where user_id = auth.uid() and is_family and status = 'accepted';
  if mine is null or mine = p_target then return; end if;
  if (select count(*) from public.family_members where family_id = mine and status = 'accepted') = 1 then
    select user_id into adm from public.family_members where family_id = p_target and role = 'admin' and status = 'accepted' limit 1;
    update public.dogs set family_id = p_target, owner_id = coalesce(adm, owner_id) where family_id = mine;
  end if;
  perform public.leave_family_core(mine, auth.uid());
end $$;

create or replace function public.remove_family_member(p_family uuid, p_user uuid) returns void
language plpgsql security definer set search_path = '' as $$
declare fname text; was_member boolean; k text;
begin
  perform set_config('pawtrip.owner_move', 'on', true);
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
