-- A stay can carry a check-in and a check-out time of day (minutes after midnight).
alter table public.items add column if not exists check_in_min integer check (check_in_min between 0 and 1440);
alter table public.items add column if not exists check_out_min integer check (check_out_min between 0 and 1440);
