-- How well an entry fits the group's and the dogs' preferences: a score 0-10 and a short reason (set by the AI planner / audit).
alter table public.items add column if not exists fit_score smallint check (fit_score between 0 and 10);
alter table public.items add column if not exists fit_note text check (fit_note is null or length(fit_note) <= 300);
