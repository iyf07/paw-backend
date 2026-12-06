-- some AI calls (reading a packing checklist) belong to a family, not a trip, but still count against the daily limit
alter table public.plan_generations alter column trip_id drop not null;
