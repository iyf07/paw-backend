-- No approval step: any trip member can add, edit, confirm and delete ideas and plan entries.
create or replace function public.items_guard() returns trigger
language plpgsql set search_path = '' as $$
begin
  if auth.uid() is null then   -- service role / migrations / seed
    return new;
  end if;
  if tg_op = 'INSERT' then
    new.created_by := auth.uid();
  else
    if new.trip_id <> old.trip_id then
      raise exception 'items cannot move between trips' using errcode = '42501';
    end if;
    new.created_by := old.created_by;
    if new.deleted_at is distinct from old.deleted_at then
      new.deleted_by := case when new.deleted_at is null then null else auth.uid() end;
    end if;
  end if;
  new.edited_by := auth.uid();
  new.edited_at := now();
  return new;
end $$;
