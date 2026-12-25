-- ============================================================
-- COMP OFF CARRY FORWARD — run in Supabase SQL Editor
-- (after migration-leave-carry-forward.sql)
-- ============================================================
-- Comp off can now be carried forward by an approver, the same way as
-- annual leave.
--
-- For that to mean anything, comp off has to belong to a year. Before
-- this, the comp-off balance counted comp off earned in ANY year but only
-- subtracted comp off USED this year, so on 1 January every comp-off day
-- used in the previous year would have come back. Now:
--   * Comp off counts toward the year it was approved (decided_on).
--   * Everything approved in 2026 or earlier counts as 2026, so nobody's
--     current balance changes when this runs.
--   * From 2027, unused comp off only moves to the next year if an
--     approver carries it forward (Approvals → Carry forward).
--
-- get_leave_balance keeps the same columns, so no app change is needed for
-- it; only the comp_earned part changes.

-- ── 1. Allow comp off to be carried ─────────────────────────────────────────
update public.leave_types set allow_carry_forward = true where is_comp_off = true;

-- ── 2. get_leave_balance: comp off earned this year only ────────────────────
create or replace function public.get_leave_balance(emp_id uuid)
returns table (
  type_code   text,
  label       text,
  color       text,
  bg_color    text,
  total       numeric,
  used        numeric,
  remaining   numeric,
  carried_in  numeric,
  carried_out numeric
) language sql stable as $$
  with emp as (select * from public.employees where id = emp_id),
  yr as (select extract(year from current_date)::int as y),
  comp_earned as (
    -- greatest(..., 2026): comp off from before carry forward existed all
    -- counts as 2026, so 2026 balances are unchanged.
    select coalesce(sum(earned_days),0) as days
    from public.comp_off_requests
    where employee_id = emp_id and status = 'approved'
      and greatest(extract(year from coalesce(decided_on, created_at))::int, 2026) = (select y from yr)
  ),
  used_per_type as (
    select leave_type, coalesce(sum(days),0) as used_days
    from public.leave_requests
    where employee_id = emp_id
      and status = 'approved'
      and extract(year from from_date) = (select y from yr)
    group by leave_type
  ),
  adj_per_type as (
    select la.type_code, coalesce(sum(la.adjustment),0) as adj_days
    from public.leave_adjustments la
    where la.employee_id = emp_id
    group by la.type_code
  ),
  cf_in as (
    select cf.type_code, sum(cf.days) as days
    from public.leave_carry_forwards cf
    where cf.employee_id = emp_id and cf.to_year = (select y from yr)
    group by cf.type_code
  ),
  cf_out as (
    select cf.type_code, sum(cf.days) as days
    from public.leave_carry_forwards cf
    where cf.employee_id = emp_id and cf.from_year = (select y from yr)
    group by cf.type_code
  ),
  totals as (
    select
      lt.code, lt.label, lt.color, lt.bg_color, lt.is_comp_off, lt.annual_days,
      (case when lt.is_comp_off then (select days from comp_earned)
            when lt.code = 'lop' then lt.annual_days
            else public.prorated_days(
                   (select joining_date from emp),
                   public.tiered_annual_days((select joining_date from emp), lt.code, lt.annual_days)
                 )
       end
       + coalesce((select adj_days from adj_per_type a where a.type_code = lt.code), 0)
       + coalesce((select days from cf_in i where i.type_code = lt.code), 0)
       - coalesce((select days from cf_out o where o.type_code = lt.code), 0)
      ) as total_days,
      coalesce((select used_days from used_per_type u where u.leave_type = lt.code), 0) as used_days,
      coalesce((select days from cf_in i where i.type_code = lt.code), 0)  as in_days,
      coalesce((select days from cf_out o where o.type_code = lt.code), 0) as out_days
    from public.leave_types lt
    where lt.is_active = true
  )
  select
    code, label, color, bg_color,
    total_days as total,
    used_days  as used,
    greatest(0, total_days - used_days) as remaining,
    in_days    as carried_in,
    out_days   as carried_out
  from totals
  order by is_comp_off, annual_days desc;
$$;

-- ── 3. Candidates: include comp off ─────────────────────────────────────────
create or replace function public.get_carry_forward_candidates()
returns table (
  employee_id     uuid,
  full_name       text,
  employee_code   text,
  avatar_initials text,
  department      text,
  type_code       text,
  label           text,
  remaining       numeric,
  pending         numeric,
  carried         numeric,
  available       numeric,
  max_carry       numeric
) language sql stable security definer set search_path = public as $$
  with cand as (
    select e.*
    from public.employees e
    where e.is_active = true
      and public.can_carry_forward_for(e.id)
  )
  select
    e.id, e.full_name, e.employee_code, e.avatar_initials, e.department,
    b.type_code, b.label, b.remaining,
    coalesce(p.pending_days, 0) as pending,
    b.carried_out as carried,
    case when lt.max_carry_forward is null
         then greatest(0, b.total + b.carried_out - b.used - coalesce(p.pending_days, 0))
         else least(lt.max_carry_forward,
                    greatest(0, b.total + b.carried_out - b.used - coalesce(p.pending_days, 0)))
    end as available,
    lt.max_carry_forward as max_carry
  from cand e
  cross join lateral public.get_leave_balance(e.id) b
  join public.leave_types lt on lt.code = b.type_code
  left join lateral (
    select sum(lr.days) as pending_days
    from public.leave_requests lr
    where lr.employee_id = e.id and lr.leave_type = b.type_code and lr.status = 'pending'
      and extract(year from lr.from_date) = extract(year from current_date)
  ) p on true
  where lt.allow_carry_forward = true
    and (b.remaining > 0 or b.carried_out > 0)
  order by e.full_name, b.type_code;
$$;

-- ── 4. set_leave_carry_forward: allow comp off ──────────────────────────────
create or replace function public.set_leave_carry_forward(
  p_employee_id uuid,
  p_type_code   text,
  p_days        numeric,
  p_note        text default null
) returns public.leave_carry_forwards
language plpgsql security definer set search_path = public as $$
declare
  v_year      int := extract(year from current_date)::int;
  v_lt        public.leave_types;
  v_bal       record;
  v_pending   numeric;
  v_available numeric;
  v_old       public.leave_carry_forwards;
  v_row       public.leave_carry_forwards;
begin
  if p_employee_id = auth.uid() then
    raise exception 'You cannot carry forward your own leave';
  end if;
  if not public.can_carry_forward_for(p_employee_id) then
    raise exception 'You are not an approver for this employee';
  end if;

  select * into v_lt from public.leave_types where code = p_type_code and is_active = true;
  if not found or not v_lt.allow_carry_forward then
    raise exception '% leave cannot be carried forward', p_type_code;
  end if;

  if p_days is null or p_days < 0 or p_days * 2 <> trunc(p_days * 2) then
    raise exception 'Days must be zero or more, in half-day steps';
  end if;
  if v_lt.max_carry_forward is not null and p_days > v_lt.max_carry_forward then
    raise exception 'At most % day(s) of % can be carried forward', v_lt.max_carry_forward, v_lt.label;
  end if;

  select * into v_bal from public.get_leave_balance(p_employee_id) b where b.type_code = p_type_code;
  select coalesce(sum(days), 0) into v_pending
  from public.leave_requests
  where employee_id = p_employee_id and leave_type = p_type_code and status = 'pending'
    and extract(year from from_date) = v_year;
  v_available := greatest(0, v_bal.total + v_bal.carried_out - v_bal.used - v_pending);

  if p_days > v_available then
    raise exception 'Only % day(s) available to carry forward', v_available;
  end if;

  select * into v_old from public.leave_carry_forwards
  where employee_id = p_employee_id and type_code = p_type_code and from_year = v_year;

  if p_days = 0 then
    if v_old.id is not null then
      delete from public.leave_carry_forwards where id = v_old.id;
      insert into public.audit_log (actor_id, action, table_name, record_id, old_values, new_values)
      values (auth.uid(), 'DELETE', 'leave_carry_forwards', v_old.id, to_jsonb(v_old), null);
    end if;
    return null;
  end if;

  insert into public.leave_carry_forwards (employee_id, type_code, from_year, to_year, days, approved_by, note)
  values (p_employee_id, p_type_code, v_year, v_year + 1, p_days, auth.uid(), nullif(trim(p_note), ''))
  on conflict (employee_id, type_code, from_year) do update
    set days = excluded.days, approved_by = excluded.approved_by, note = excluded.note
  returning * into v_row;

  insert into public.audit_log (actor_id, action, table_name, record_id, old_values, new_values)
  values (auth.uid(), case when v_old.id is null then 'INSERT' else 'UPDATE' end,
          'leave_carry_forwards', v_row.id,
          case when v_old.id is null then null else to_jsonb(v_old) end, to_jsonb(v_row));

  return v_row;
end;
$$;
