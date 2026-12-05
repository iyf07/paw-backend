-- A new account's own family is called "<name>的家庭" (e.g. 测试账户的家庭).
create or replace function public.ensure_family(uid uuid) returns uuid
language plpgsql security definer set search_path = '' as $$
declare fid uuid; nm text;
begin
  select family_id into fid from public.family_members where user_id = uid and is_family and status = 'accepted';
  if fid is null then
    select coalesce(nullif(btrim(display_name), ''), 'Family') into nm from public.profiles where id = uid;
    insert into public.families (name, created_by, kind) values (left(coalesce(nm, '') || '的家庭', 40), uid, 'family') returning id into fid;
    insert into public.family_members (family_id, user_id, role, status) values (fid, uid, 'admin', 'accepted');
  end if;
  update public.dogs set family_id = fid where owner_id = uid and family_id is null;
  return fid;
end $$;

-- families that still carry the old automatic name (exactly their creator's display name) get the new one
update public.families f set name = left(f.name || '的家庭', 40)
from public.profiles p
where f.kind = 'family' and p.id = f.created_by and f.name = p.display_name;
