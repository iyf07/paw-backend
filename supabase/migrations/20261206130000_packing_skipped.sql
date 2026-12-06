alter table public.trip_packing add column if not exists skipped boolean not null default false; -- 'not applicable to this trip' (greyed, sorted last)
