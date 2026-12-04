-- fixes 20261203150000, which re-created remove_family_member from the older text (no fresh family for the removed person)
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
  if k = 'family' and coalesce(was_member, false) then perform public.ensure_family(p_user); end if;
  if coalesce(was_member, false) then perform public.notify(p_user, 'family_removed', null, fname); end if;
end $$;
