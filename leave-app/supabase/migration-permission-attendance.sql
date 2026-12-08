-- ============================================================
-- PERMISSION ↔ ATTENDANCE
--
--   1. Approved permission time never counts as working hours. Attendance
--      hours are the sum of check-in → check-out sessions minus any overlap
--      with that day's approved permission windows.
--   2. When an approved permission starts, an employee who is still checked
--      in is checked out automatically at the permission's from_time.
--   3. There is no automatic check-in afterwards — the employee checks in
--      manually when they're back (any time; overlap is still excluded).
--
-- Permission from_time/to_time are wall-clock times; they're interpreted in
-- Asia/Kolkata, the same zone the app's users punch in.
--
-- Run once in the Supabase SQL Editor after migration-permission-requests.sql.
-- Safe to re-run (create-or-replace / drop-if-exists throughout).
-- ============================================================

-- ── Worked hours for one attendance row ─────────────────────────────────────
-- Mirrors calcHoursFromPunches() in src/lib/attendance.js — keep in sync.
-- A session is a check_in immediately followed (by punch_time) by a check_out.
create or replace function public.attendance_worked_hours(p_attendance_id uuid)
returns numeric
language sql
stable
set search_path = public
as $$
  with a as (
    select employee_id, date from attendance where id = p_attendance_id
  ),
  p as (
    select punch_type, punch_time,
           lead(punch_type) over w as next_type,
           lead(punch_time) over w as next_time
    from attendance_punches
    where attendance_id = p_attendance_id
    window w as (order by punch_time, created_at)
  ),
  sessions as (
    select punch_time as s, next_time as e
    from p
    where punch_type = 'check_in' and next_type = 'check_out'
  ),
  perms as (
    select (a.date + pr.from_time) at time zone 'Asia/Kolkata' as s,
           (a.date + pr.to_time)   at time zone 'Asia/Kolkata' as e
    from a
    join permission_requests pr
      on pr.employee_id = a.employee_id
     and pr.request_date = a.date
     and pr.status = 'approved'
  ),
  worked as (
    select coalesce(sum(extract(epoch from (e - s))), 0) as secs from sessions
  ),
  excluded as (
    select coalesce(sum(greatest(0, extract(epoch from (least(se.e, pe.e) - greatest(se.s, pe.s))))), 0) as secs
    from sessions se cross join perms pe
  )
  select round((greatest(0, worked.secs - excluded.secs) / 3600.0)::numeric, 2)
  from worked, excluded
$$;

create or replace function public.recompute_attendance_hours(p_attendance_id uuid)
returns void
language plpgsql
security definer
set search_path = public
as $$
begin
  update attendance
  set total_hours = attendance_worked_hours(p_attendance_id)
  where id = p_attendance_id;
end;
$$;

revoke all on function public.recompute_attendance_hours(uuid) from public, anon, authenticated;

-- ── Auto check-out at permission start ──────────────────────────────────────
-- Internal worker: no auth checks, so not callable by clients directly.
-- Only acts while the permission window is in progress, and only if the
-- employee's latest punch is a check_in from before the permission began —
-- so it never overrides a manual check-in made during the permission, and a
-- permission approved after the fact doesn't retroactively cut a session
-- (the overlap is still excluded from hours by attendance_worked_hours).
create or replace function public._permission_auto_checkout(p_employee_id uuid)
returns int
language plpgsql
security definer
set search_path = public
as $$
declare
  r       record;
  n       int  := 0;
  v_today date := (now() at time zone 'Asia/Kolkata')::date;
begin
  for r in
    select a.id as attendance_id, a.employee_id,
           (pr.request_date + pr.from_time) at time zone 'Asia/Kolkata' as from_ts
    from permission_requests pr
    join attendance a on a.employee_id = pr.employee_id and a.date = pr.request_date
    where pr.status = 'approved'
      and pr.request_date = v_today
      and (p_employee_id is null or pr.employee_id = p_employee_id)
      and now() >= (pr.request_date + pr.from_time) at time zone 'Asia/Kolkata'
      and now() <  (pr.request_date + pr.to_time)   at time zone 'Asia/Kolkata'
    order by from_ts
  loop
    if exists (
      select 1 from (
        select punch_type, punch_time
        from attendance_punches
        where attendance_id = r.attendance_id
        order by punch_time desc, created_at desc
        limit 1
      ) last
      where last.punch_type = 'check_in' and last.punch_time < r.from_ts
    ) then
      insert into attendance_punches (attendance_id, employee_id, punch_type, punch_time, address)
      values (r.attendance_id, r.employee_id, 'check_out', r.from_ts, 'Auto check-out (permission)');

      update attendance
      set check_out_time    = r.from_ts,
          check_out_lat     = null,
          check_out_lng     = null,
          check_out_address = 'Auto check-out (permission)',
          total_hours       = attendance_worked_hours(r.attendance_id)
      where id = r.attendance_id;

      n := n + 1;
    end if;
  end loop;
  return n;
end;
$$;

revoke all on function public._permission_auto_checkout(uuid) from public, anon, authenticated;

-- Public entry point. pg_cron (no auth.uid()) and admins process everyone;
-- any other signed-in user only ever processes themselves. The app calls this
-- when the Home/Attendance screens load, as a backstop to the cron job.
create or replace function public.apply_permission_auto_checkouts(p_employee_id uuid default null)
returns int
language plpgsql
security definer
set search_path = public
as $$
begin
  if auth.uid() is not null and not public.is_admin() then
    p_employee_id := auth.uid();
  end if;
  return public._permission_auto_checkout(p_employee_id);
end;
$$;

revoke all on function public.apply_permission_auto_checkouts(uuid) from public, anon;
grant execute on function public.apply_permission_auto_checkouts(uuid) to authenticated;

-- ── Approving / un-approving a permission updates that day's hours ──────────
create or replace function public.on_permission_status_change()
returns trigger
language plpgsql
security definer
set search_path = public
as $$
begin
  perform public.recompute_attendance_hours(a.id)
  from attendance a
  where a.employee_id = new.employee_id and a.date = new.request_date;

  -- Approved while the permission is already in progress → check out now.
  if new.status = 'approved' then
    perform public._permission_auto_checkout(new.employee_id);
  end if;
  return new;
end;
$$;

drop trigger if exists trg_permission_status_change on public.permission_requests;
create trigger trg_permission_status_change
  after update on public.permission_requests
  for each row
  when (old.status is distinct from new.status
        and (old.status = 'approved' or new.status = 'approved'))
  execute function public.on_permission_status_change();

-- ── Regularization approval also excludes permission time ───────────────────
-- Same as migration-fix-regularization-approval.sql, except total_hours now
-- comes from attendance_worked_hours().
create or replace function public.apply_regularization_decision()
returns trigger
language plpgsql
security definer
set search_path = public
as $$
declare
  v_check_in  timestamptz;
  v_check_out timestamptz;
begin
  if new.status = 'approved' then
    select check_in_time into v_check_in
    from public.attendance where id = new.attendance_id;

    v_check_out := coalesce(new.check_out_time, v_check_in);

    insert into public.attendance_punches (attendance_id, employee_id, punch_type, punch_time, address)
    values (new.attendance_id, new.employee_id, 'check_out', v_check_out, 'Regularized');

    update public.attendance
    set status = 'present',
        check_out_time = v_check_out,
        check_out_address = 'Regularized',
        total_hours = public.attendance_worked_hours(new.attendance_id)
    where id = new.attendance_id;

  elsif new.status = 'rejected' then
    update public.attendance set status = 'incomplete' where id = new.attendance_id;
  end if;

  return new;
end;
$$;

-- ── Run the auto check-out every minute ─────────────────────────────────────
-- Needs the pg_cron extension (Dashboard → Database → Extensions → pg_cron).
-- If it isn't enabled yet, enable it and re-run this file. Without it,
-- auto check-out still happens whenever the employee opens Home/Attendance
-- or their permission gets approved mid-window.
do $$
begin
  if exists (select 1 from pg_extension where extname = 'pg_cron') then
    if exists (select 1 from cron.job where jobname = 'permission-auto-checkout') then
      perform cron.unschedule('permission-auto-checkout');
    end if;
    perform cron.schedule('permission-auto-checkout', '* * * * *',
                          'select public.apply_permission_auto_checkouts()');
  else
    raise notice 'pg_cron not enabled — enable it and re-run this migration to schedule permission auto check-out';
  end if;
end;
$$;
