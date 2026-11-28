-- One row per natural-voice (Realtime) Talk call, written by the chat server
-- when the call ends, plus one row each time a call is refused because the
-- daily voice budget is used up or the plan has no voice time. Used to judge
-- whether the daily cap (voice_daily_limit_micros) is set right.
--
-- voice_daily_usage stays the source of truth for enforcing the cap; this is
-- the per-call history behind it.
--
-- Server-only: RLS on with no policies, and no grants to anon/authenticated.
-- Read it in the SQL editor (or with the service role).

create table if not exists public.voice_calls (
  id bigint generated always as identity primary key,
  user_id uuid not null,
  -- OpenAI call id. Null for refused attempts.
  call_id text unique,
  plan_id text,
  started_at timestamptz not null default now(),
  ended_at timestamptz,
  seconds int not null default 0 check (seconds >= 0),
  -- Assistant responses in the call (each spoken reply or tool step).
  responses int not null default 0 check (responses >= 0),
  micros bigint not null default 0 check (micros >= 0),
  -- Already spent today when the call started, and the day's limit.
  used_before_micros bigint,
  limit_micros bigint,
  -- How it ended: closed, budget (hit the cap mid-call), max_session, replaced,
  -- server_shutdown, ..., or refused_budget / refused_no_plan (never started).
  end_reason text not null,
  -- Cost that could not be added to voice_daily_usage (Supabase was down).
  unflushed_micros bigint not null default 0
);

create index if not exists voice_calls_started_at_idx on public.voice_calls (started_at);
create index if not exists voice_calls_user_idx on public.voice_calls (user_id, started_at);

alter table public.voice_calls enable row level security;
revoke all on table public.voice_calls from public, anon, authenticated;
grant select, insert on table public.voice_calls to service_role;

-- Daily summary (UTC days, matching voice_daily_usage).
create or replace view public.voice_usage_daily
with (security_invoker = true) as
select
  (timezone('utc', started_at))::date as day,
  count(distinct user_id) filter (where call_id is not null) as users,
  count(*) filter (where call_id is not null) as calls,
  round(sum(seconds) / 60.0, 1) as minutes,
  sum(responses) as responses,
  round(sum(micros) / 1e6, 3) as usd,
  round(
    (sum(micros) / 1e6) / nullif(count(distinct user_id) filter (where call_id is not null), 0),
    3
  ) as usd_per_user,
  round(max(micros) / 1e6, 3) as max_call_usd,
  count(distinct user_id) filter (
    where end_reason in ('budget', 'refused_budget')
  ) as users_hit_cap,
  count(*) filter (where end_reason = 'refused_budget') as refused_budget,
  count(*) filter (where end_reason = 'refused_no_plan') as refused_no_plan
from public.voice_calls
group by 1;

revoke all on table public.voice_usage_daily from public, anon, authenticated;
grant select on table public.voice_usage_daily to service_role;
