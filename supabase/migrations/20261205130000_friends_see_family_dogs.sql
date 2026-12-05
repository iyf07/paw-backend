-- A person's page shows every dog of their family (the family shares its dogs): friends of any family member may read them.
create function public.friend_in_family(fid uuid) returns boolean
language sql stable security definer set search_path = '' as $$
  select exists (select 1 from public.family_members fm where fm.family_id = fid and fm.is_family and fm.status = 'accepted' and public.is_accepted_buddy(fm.user_id))
$$;
revoke execute on function public.friend_in_family(uuid) from public, anon;
grant execute on function public.friend_in_family(uuid) to authenticated;

create policy dogs_select_friends_family on public.dogs for select to authenticated
  using (family_id is not null and public.friend_in_family(family_id));

-- which family each accepted friend belongs to (the family itself is not readable by non-members)
create function public.friend_family_ids() returns table (user_id uuid, family_id uuid)
language sql stable security definer set search_path = '' as $$
  select fm.user_id, fm.family_id from public.family_members fm where fm.is_family and fm.status = 'accepted' and public.is_accepted_buddy(fm.user_id)
$$;
revoke execute on function public.friend_family_ids() from public, anon;
grant execute on function public.friend_family_ids() to authenticated;
