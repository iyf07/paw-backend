-- A family still carrying its automatic name "<name>的家庭" follows its creator when they rename themselves.
create or replace function public.profile_renames_family() returns trigger
language plpgsql security definer set search_path = '' as $$
begin
  if new.display_name is distinct from old.display_name and nullif(btrim(new.display_name), '') is not null then
    update public.families set name = left(btrim(new.display_name) || '的家庭', 40)
    where kind = 'family' and created_by = new.id and name = coalesce(old.display_name, '') || '的家庭';
  end if;
  return new;
end $$;
drop trigger if exists profile_renames_family on public.profiles;
create trigger profile_renames_family after update of display_name on public.profiles
  for each row execute function public.profile_renames_family();

-- catch up families whose automatic name is already stale: the creator's single-member home named after the handle
update public.families f set name = left(btrim(p.display_name) || '的家庭', 40)
from public.profiles p
where f.kind = 'family' and p.id = f.created_by and f.name = p.handle || '的家庭' and p.display_name <> p.handle;
