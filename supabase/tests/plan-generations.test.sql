-- Run with: supabase test db
begin;
select plan(3);
insert into auth.users (id, email, raw_user_meta_data) values ('11111111-1111-4111-8111-111111111111', 'alex@t.dev', '{"name":"Alex"}');
create function pg_temp.as_user(uid uuid) returns void language plpgsql as $$
begin
  perform set_config('request.jwt.claims', json_build_object('sub', uid, 'role', 'authenticated')::text, true);
  execute 'set local role authenticated';
end $$;
select pg_temp.as_user('11111111-1111-4111-8111-111111111111');
select throws_ok($$select * from public.plan_generations$$, '42501', null, 'members cannot read the generation log');
select throws_ok($$insert into public.plan_generations (trip_id) values (gen_random_uuid())$$, '42501', null, 'members cannot write the generation log');
select throws_ok($$delete from public.plan_generations$$, '42501', null, 'members cannot delete from the generation log');
select * from finish();
rollback;
