-- =====================================================================
-- AesthesiaSim — affiliate program
-- Paste into Supabase → SQL Editor → Run. Safe to run more than once.
-- Admins turn a player into an affiliate; the affiliate sees what they earned.
-- =====================================================================

-- ---------- 1. COLUMNS ON PROFILES ----------
alter table public.profiles add column if not exists aff_code    text;
alter table public.profiles add column if not exists aff_rate    numeric(4,3) not null default 0.300;
alter table public.profiles add column if not exists aff_since   timestamptz;
alter table public.profiles add column if not exists referred_by uuid references public.profiles(id) on delete set null;
create unique index if not exists profiles_aff_code_idx on public.profiles(lower(aff_code)) where aff_code is not null;
create index if not exists profiles_referred_by_idx on public.profiles(referred_by);

-- ---------- 2. SALES CREDITED TO AN AFFILIATE ----------
create table if not exists public.referral_sales (
  id               bigint generated always as identity primary key,
  affiliate_id     uuid not null references public.profiles(id) on delete cascade,
  buyer_id         uuid references public.profiles(id) on delete set null,
  payment_id       text unique,
  plan             text,
  amount_cents     integer not null default 0,
  rate             numeric(4,3) not null default 0.300,
  commission_cents integer not null default 0,
  status           text not null default 'pending' check (status in ('pending','paid','void')),
  created_at       timestamptz not null default now(),
  paid_at          timestamptz
);
create index if not exists referral_sales_aff_idx on public.referral_sales(affiliate_id, created_at desc);

alter table public.referral_sales enable row level security;
revoke all on public.referral_sales from anon, authenticated;
grant select on public.referral_sales to authenticated;
drop policy if exists "sales: own or admin" on public.referral_sales;
create policy "sales: own or admin" on public.referral_sales
  for select to authenticated
  using (affiliate_id = auth.uid() or public.is_admin());

-- ---------- 3. ADMIN: MAKE SOMEONE AN AFFILIATE ----------
create or replace function public.admin_set_affiliate(
  p_user uuid, p_on boolean, p_rate numeric default null, p_code text default null)
returns jsonb
language plpgsql security definer
set search_path = ''
as $$
declare base text; code text; n int := 0;
begin
  if not public.is_admin() then raise exception 'Not authorised'; end if;

  if not p_on then
    update public.profiles set aff_code = null, aff_since = null where id = p_user;
    return jsonb_build_object('ok', true, 'affiliate', false);
  end if;

  select coalesce(nullif(p_code,''), nullif(regexp_replace(lower(coalesce(display_name, split_part(email,'@',1), 'aff')), '[^a-z0-9]', '', 'g'), ''), 'aff')
    into base from public.profiles where id = p_user;
  base := left(base, 14);
  code := base;
  while exists (select 1 from public.profiles where lower(aff_code) = lower(code) and id <> p_user) loop
    n := n + 1; code := base || n::text;
  end loop;

  update public.profiles
     set aff_code = code,
         aff_rate = coalesce(p_rate, aff_rate, 0.300),
         aff_since = coalesce(aff_since, now())
   where id = p_user;

  return jsonb_build_object('ok', true, 'affiliate', true, 'code', code,
                            'rate', (select aff_rate from public.profiles where id = p_user));
end;
$$;

-- ---------- 4. ADMIN: THE AFFILIATE LIST ----------
create or replace function public.admin_affiliates()
returns jsonb
language plpgsql stable security definer
set search_path = ''
as $$
begin
  if not public.is_admin() then raise exception 'Not authorised'; end if;
  return coalesce((
    select jsonb_agg(x order by x.earned_cents desc nulls last, x.display_name)
    from (
      select p.id, p.display_name, p.email, p.aff_code, p.aff_rate, p.aff_since,
             (select count(*) from public.profiles r where r.referred_by = p.id)                      as signups,
             (select count(*) from public.referral_sales s
               where s.affiliate_id = p.id and s.status <> 'void')                                    as sales,
             coalesce((select sum(s.commission_cents) from public.referral_sales s
               where s.affiliate_id = p.id and s.status <> 'void'), 0)                                as earned_cents,
             coalesce((select sum(s.commission_cents) from public.referral_sales s
               where s.affiliate_id = p.id and s.status = 'pending'), 0)                              as unpaid_cents
      from public.profiles p
      where p.aff_code is not null
    ) x), '[]'::jsonb);
end;
$$;

-- ---------- 5. ADMIN: MARK WHAT IS OWED AS PAID ----------
create or replace function public.admin_pay_affiliate(p_user uuid)
returns jsonb
language plpgsql security definer
set search_path = ''
as $$
declare n int; cents int;
begin
  if not public.is_admin() then raise exception 'Not authorised'; end if;
  with upd as (
    update public.referral_sales
       set status = 'paid', paid_at = now()
     where affiliate_id = p_user and status = 'pending'
     returning commission_cents
  )
  select count(*), coalesce(sum(commission_cents),0) into n, cents from upd;
  return jsonb_build_object('ok', true, 'marked', n, 'cents', cents);
end;
$$;

-- ---------- 6. THE AFFILIATE'S OWN EARNINGS ----------
create or replace function public.my_affiliate()
returns jsonb
language plpgsql stable security definer
set search_path = ''
as $$
declare me public.profiles;
begin
  select * into me from public.profiles where id = auth.uid();
  if me.id is null or me.aff_code is null then
    return jsonb_build_object('affiliate', false);
  end if;
  return jsonb_build_object(
    'affiliate', true,
    'code', me.aff_code,
    'rate', me.aff_rate,
    'since', me.aff_since,
    'signups', (select count(*) from public.profiles r where r.referred_by = me.id),
    'sales',   (select count(*) from public.referral_sales s where s.affiliate_id = me.id and s.status <> 'void'),
    'earned_cents', coalesce((select sum(commission_cents) from public.referral_sales s
                               where s.affiliate_id = me.id and s.status <> 'void'), 0),
    'paid_cents',   coalesce((select sum(commission_cents) from public.referral_sales s
                               where s.affiliate_id = me.id and s.status = 'paid'), 0),
    'unpaid_cents', coalesce((select sum(commission_cents) from public.referral_sales s
                               where s.affiliate_id = me.id and s.status = 'pending'), 0),
    'recent', coalesce((
       select jsonb_agg(jsonb_build_object(
                'when', s.created_at, 'plan', s.plan,
                'commission_cents', s.commission_cents, 'status', s.status)
              order by s.created_at desc)
       from (select * from public.referral_sales
              where affiliate_id = me.id and status <> 'void'
              order by created_at desc limit 20) s), '[]'::jsonb)
  );
end;
$$;

-- ---------- 7. A VISITOR ARRIVES WITH A REFERRAL CODE ----------
create or replace function public.claim_referral(p_code text)
returns jsonb
language plpgsql security definer
set search_path = ''
as $$
declare aff uuid; me uuid := auth.uid(); cur uuid; born timestamptz;
begin
  if me is null then return jsonb_build_object('ok', false, 'why', 'not signed in'); end if;
  select referred_by, created_at into cur, born from public.profiles where id = me;
  if cur is not null then return jsonb_build_object('ok', false, 'why', 'already referred'); end if;
  select id into aff from public.profiles
   where aff_code is not null and lower(aff_code) = lower(trim(p_code)) limit 1;
  if aff is null or aff = me then return jsonb_build_object('ok', false, 'why', 'bad code'); end if;
  -- only for a new account, so an existing player can't be claimed later
  if born < now() - interval '2 days' then return jsonb_build_object('ok', false, 'why', 'account too old'); end if;
  update public.profiles set referred_by = aff where id = me and referred_by is null;
  return jsonb_build_object('ok', true);
end;
$$;

-- ---------- 8. RECORD A SALE (called by the Whop webhook, service role) ----------
create or replace function public.record_referral_sale(
  p_buyer uuid, p_payment text, p_plan text, p_amount_cents integer)
returns jsonb
language plpgsql security definer
set search_path = ''
as $$
declare aff uuid; r numeric; c int;
begin
  select referred_by into aff from public.profiles where id = p_buyer;
  if aff is null then return jsonb_build_object('ok', false, 'why', 'no referrer'); end if;
  select aff_rate into r from public.profiles where id = aff and aff_code is not null;
  if r is null then return jsonb_build_object('ok', false, 'why', 'referrer is not an affiliate'); end if;
  c := round(coalesce(p_amount_cents,0) * r);
  insert into public.referral_sales (affiliate_id, buyer_id, payment_id, plan, amount_cents, rate, commission_cents)
  values (aff, p_buyer, p_payment, p_plan, coalesce(p_amount_cents,0), r, c)
  on conflict (payment_id) do nothing;
  return jsonb_build_object('ok', true, 'commission_cents', c);
end;
$$;

create or replace function public.void_referral_sale(p_payment text)
returns jsonb
language plpgsql security definer
set search_path = ''
as $$
begin
  update public.referral_sales set status = 'void' where payment_id = p_payment;
  return jsonb_build_object('ok', true);
end;
$$;

revoke all on function public.record_referral_sale(uuid,text,text,integer) from anon, authenticated;
revoke all on function public.void_referral_sale(text) from anon, authenticated;
