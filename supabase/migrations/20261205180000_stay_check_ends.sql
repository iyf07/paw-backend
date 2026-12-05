-- Check-in and check-out are blocks on the calendar: they also have an end (default start + 30 min).
alter table public.items add column if not exists check_in_end_min integer check (check_in_end_min between 0 and 1440);
alter table public.items add column if not exists check_out_end_min integer check (check_out_end_min between 0 and 1440);
