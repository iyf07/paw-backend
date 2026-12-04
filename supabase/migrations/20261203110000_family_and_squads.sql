-- Two kinds of group: ONE family per person (members share dogs and may edit each other's dogs) and any number of
-- squads (for going out together; mates see each other's dogs, only the owner edits). Both can be put on a trip.

alter table public.families add column kind text not null default 'squad' check (kind in ('family', 'squad'));
update public.families set kind = 'family' where legacy_edit;

-- the member row remembers its group's kind so "one family per person" can be a plain unique index
alter table public.family_members add column is_family boolean not null default false;
update public.family_members m set is_family = true from public.families f where f.id = m.family_id and f.kind = 'family';

create function public.family_members_set_kind() returns trigger language plpgsql security definer set search_path = '' as $$
begin
  select (kind = 'family') into new.is_family from public.families where id = new.family_id;
  return new;
end $$;
create trigger family_members_set_kind before insert on public.family_members for each row execute function public.family_members_set_kind();

create unique index family_members_one_family on public.family_members (user_id) where is_family and status = 'accepted';

-- mutual dog editing: only inside a family (kind), not squads
create or replace function public.is_family_editor(uid uuid) returns boolean
language sql stable security definer set search_path = '' as $$
  select uid is not null and exists (
    select 1 from public.family_members a
    join public.family_members b on a.family_id = b.family_id
    join public.families f on f.id = a.family_id
    where a.user_id = auth.uid() and a.status = 'accepted' and b.user_id = uid and b.status = 'accepted' and f.kind = 'family'
  )
$$;

-- create a family or a squad
drop function public.create_squad(text);
create function public.create_squad(p_name text, p_kind text default 'squad') returns uuid
language plpgsql security definer set search_path = '' as $$
declare fid uuid;
begin
  if auth.uid() is null then raise exception 'not signed in' using errcode = '42501'; end if;
  if p_kind not in ('family', 'squad') then raise exception 'bad_kind'; end if;
  if p_kind = 'family' and exists (select 1 from public.family_members where user_id = auth.uid() and is_family and status = 'accepted') then
    raise exception 'already_in_family';
  end if;
  insert into public.families (name, created_by, kind) values (btrim(p_name), auth.uid(), p_kind) returning id into fid;
  insert into public.family_members (family_id, user_id, role, status) values (fid, auth.uid(), 'admin', 'accepted');
  return fid;
end $$;
revoke all on function public.create_squad(text, text) from public, anon;
grant execute on function public.create_squad(text, text) to authenticated;

-- inviting someone who already has a family into a family is refused
create or replace function public.invite_to_family(p_family uuid, p_user uuid) returns void
language plpgsql security definer set search_path = '' as $$
begin
  if not public.is_squad_admin(p_family) then raise exception 'only the squad admin can do this' using errcode = '42501'; end if;
  if not public.is_accepted_buddy(p_user) then raise exception 'not_a_friend'; end if;
  if exists (select 1 from public.family_members where family_id = p_family and user_id = p_user and status = 'accepted') then raise exception 'already_in_family'; end if;
  if exists (select 1 from public.families where id = p_family and kind = 'family')
     and exists (select 1 from public.family_members where user_id = p_user and is_family and status = 'accepted') then
    raise exception 'already_in_family';
  end if;
  insert into public.family_members (family_id, user_id, invited_by) values (p_family, p_user, auth.uid()) on conflict do nothing;
end $$;

create or replace function public.respond_family_invite(p_family uuid, p_accept boolean) returns void
language plpgsql security definer set search_path = '' as $$
begin
  if not exists (select 1 from public.family_members where family_id = p_family and user_id = auth.uid() and status = 'pending') then
    raise exception 'no_invite';
  end if;
  if p_accept then
    if exists (select 1 from public.families where id = p_family and kind = 'family')
       and exists (select 1 from public.family_members where user_id = auth.uid() and is_family and status = 'accepted') then
      raise exception 'already_in_family';
    end if;
    update public.family_members set status = 'accepted' where family_id = p_family and user_id = auth.uid();
  else
    delete from public.family_members where family_id = p_family and user_id = auth.uid() and status = 'pending';
  end if;
end $$;

create or replace function public.peek_family(p_code text) returns jsonb
language plpgsql stable security definer set search_path = '' as $$
declare f public.families;
begin
  if auth.uid() is null then raise exception 'not signed in' using errcode = '28000'; end if;
  select * into f from public.families where invite_code = lower(trim(p_code));
  if not found then return null; end if;
  return jsonb_build_object(
    'name', f.name,
    'kind', f.kind,
    'members', (select count(*) from public.family_members where family_id = f.id and status = 'accepted'),
    'expired', f.invite_expires is null or f.invite_expires < now(),
    'already_in_family',
      exists (select 1 from public.family_members where family_id = f.id and user_id = auth.uid() and status = 'accepted')
      or (f.kind = 'family' and exists (select 1 from public.family_members where user_id = auth.uid() and is_family and status = 'accepted'))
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
  if f.kind = 'family' and exists (select 1 from public.family_members where user_id = auth.uid() and is_family and status = 'accepted') then
    raise exception 'already_in_family';
  end if;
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
