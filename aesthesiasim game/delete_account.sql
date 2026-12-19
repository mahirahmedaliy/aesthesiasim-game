-- Run once in Supabase → SQL Editor (project azptytqxijtrlumxowrm).
-- Lets a signed-in player delete their own account from "Your account → Delete my account".
-- Deleting the auth user cascades: profiles → sim_games and affiliate rows are deleted;
-- referral_sales.buyer_id is set to null (the sale record stays, anonymised, for affiliate payouts).
create or replace function public.delete_my_account()
returns void
language plpgsql
security definer
set search_path = ''
as $$
declare me uuid := auth.uid();
begin
  if me is null then
    raise exception 'not signed in';
  end if;
  delete from auth.users where id = me;
end;
$$;

revoke all on function public.delete_my_account() from public, anon;
grant execute on function public.delete_my_account() to authenticated;
