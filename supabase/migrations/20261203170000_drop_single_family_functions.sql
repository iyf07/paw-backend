-- the old single-family versions (no family argument) are unused: the app only calls the squad-id ones, and they bypass the dog rules
drop function if exists public.disband_family();
drop function if exists public.invite_to_family(uuid);
drop function if exists public.leave_family();
drop function if exists public.remove_family_member(uuid);
drop function if exists public.rename_family(text);
drop function if exists public.rotate_family_code();
drop function if exists public.create_family(text);
