-- Realtime Talk voice budget.
--
-- The existing ai_daily_usage counter caps /chat turns. Realtime voice is billed
-- by audio tokens, not by turn, so it gets its own daily budget in micro-USD
-- (1 USD = 1,000,000 micros). The chat server reads the allowance with the
-- user's JWT before a call starts, then meters the call over a sideband
-- socket and adds the cost here with the service role.
--
-- No client can read or write the table directly: RLS is on with no policies,
-- and only the security-definer functions below touch it.

create table if not exists public.voice_daily_usage (
  scope_kind text not null check (scope_kind in ('user', 'household')),
  scope_id uuid not null,
  day date not null,
  micros bigint not null default 0 check (micros >= 0),
  updated_at timestamptz not null default now(),
  primary key (scope_kind, scope_id, day)
);

alter table public.voice_daily_usage enable row level security;
-- No direct client access: only the security-definer RPCs below.

create or replace function public.voice_daily_limit_micros(plan text)
returns bigint
language sql
immutable
as $$
  select case plan
    when 'pro' then 150000      -- $0.15/day, about 25 voice turns
    when 'family' then 150000
    when 'trial' then 50000     -- $0.05/day, about 8 voice turns
    else 0
  end::bigint
$$;

-- Current user's allowance (called by the chat server with the user's JWT).
create or replace function public.voice_allowance()
returns jsonb
language plpgsql
security definer
set search_path = public
as $$
declare
  uid uuid := auth.uid();
  plan text;
  lim bigint;
  sk text;
  sid uuid;
  used bigint := 0;
  billing_day date := (timezone('utc', now()))::date;
begin
  if uid is null then
    raise exception 'not authenticated';
  end if;

  select coalesce(p.plan_id, 'trial') into plan
  from public.profiles p
  where p.id = uid;
  plan := coalesce(plan, 'trial');

  lim := public.voice_daily_limit_micros(plan);
  if public.trial_ended_for(uid) then
    lim := 0;
  end if;

  select s.scope_kind, s.scope_id into sk, sid
  from public.resolve_ai_usage_scope(plan) s;

  select coalesce(v.micros, 0) into used
  from public.voice_daily_usage v
  where v.scope_kind = sk and v.scope_id = sid and v.day = billing_day;
  used := coalesce(used, 0);

  return jsonb_build_object(
    'ok', used < lim,
    'day', billing_day,
    'usedMicros', used,
    'limitMicros', lim,
    'remainingMicros', greatest(lim - used, 0),
    'planId', plan
  );
end;
$$;

revoke all on function public.voice_allowance() from public, anon;
grant execute on function public.voice_allowance() to authenticated;

-- Add usage for a user (chat server only, service role).
--
-- This copies the scope rules of public.resolve_ai_usage_scope
-- (20260919120000_ai_daily_usage.sql) because that function reads auth.uid(),
-- which is empty in a service-role call. Keep the two in sync.
create or replace function public.add_voice_usage(p_user uuid, p_micros bigint)
returns void
language plpgsql
security definer
set search_path = public
as $$
declare
  plan text;
  sk text := 'user';
  sid uuid := p_user;
  hid uuid;
  billing_day date := (timezone('utc', now()))::date;
begin
  if p_micros is null or p_micros <= 0 then
    return;
  end if;

  select coalesce(p.plan_id, 'trial') into plan
  from public.profiles p
  where p.id = p_user;
  plan := coalesce(plan, 'trial');

  if plan = 'family' then
    select hm.household_id into hid
    from public.household_members hm
    where hm.user_id = p_user
    order by case hm.permission when 'owner' then 0 else 1 end, hm.created_at
    limit 1;
    if hid is not null then
      sk := 'household';
      sid := hid;
    end if;
  end if;

  insert into public.voice_daily_usage as v (scope_kind, scope_id, day, micros, updated_at)
  values (sk, sid, billing_day, p_micros, now())
  on conflict (scope_kind, scope_id, day)
  do update set micros = v.micros + excluded.micros, updated_at = now();
end;
$$;

revoke all on function public.add_voice_usage(uuid, bigint) from public, anon, authenticated;
grant execute on function public.add_voice_usage(uuid, bigint) to service_role;
