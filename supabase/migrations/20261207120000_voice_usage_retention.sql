-- Keep Talk voice usage history for 90 days, as the Saavi delete-account page
-- says (ibp-labs.com/saavi/delete-account): "Usage counts for Talk and Ask ...
-- are kept for up to 90 days for billing and to prevent abuse."
--
-- voice_calls and voice_daily_usage hold no content, only seconds, cost and
-- the user id. They are not removed when an account is deleted (they keep the
-- daily cap meaningful), so this nightly job is what ends their retention.
-- The cap only reads today's voice_daily_usage row, so 90 days is plenty.

create or replace function public.purge_old_voice_usage(keep_days int default 90)
returns jsonb
language plpgsql
security definer
set search_path = public
as $$
declare
  cutoff timestamptz := now() - make_interval(days => keep_days);
  calls_deleted bigint;
  days_deleted bigint;
begin
  if keep_days < 1 then
    raise exception 'keep_days must be at least 1';
  end if;

  delete from public.voice_calls where started_at < cutoff;
  get diagnostics calls_deleted = row_count;

  delete from public.voice_daily_usage where day < (timezone('utc', cutoff))::date;
  get diagnostics days_deleted = row_count;

  return jsonb_build_object('voice_calls', calls_deleted, 'voice_daily_usage', days_deleted);
end;
$$;

revoke all on function public.purge_old_voice_usage(int) from public, anon, authenticated;
grant execute on function public.purge_old_voice_usage(int) to service_role;

-- Nightly at 03:17 UTC.
create extension if not exists pg_cron;

select cron.unschedule(jobid) from cron.job where jobname = 'purge-old-voice-usage';
select cron.schedule(
  'purge-old-voice-usage',
  '17 3 * * *',
  $$select public.purge_old_voice_usage(90)$$
);
