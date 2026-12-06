-- A web page for an entry (the AI planner stores a map link to the exact place).
alter table public.items add column if not exists url text check (url is null or length(url) <= 500);
