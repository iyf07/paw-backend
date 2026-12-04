-- families only exposes selected columns to signed-in users (never the invite code); the new `kind` column needs its grant
-- too, otherwise reading families answers 403 and the app shows no family at all.
grant select (kind) on public.families to authenticated;
