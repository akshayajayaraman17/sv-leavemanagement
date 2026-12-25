-- ============================================================
-- LEAVE CARRY FORWARD — run in Supabase SQL Editor
-- ============================================================
-- An approver (or admin) can carry an employee's unused leave from the
-- current year into the next one. Nothing is carried automatically: the
-- approver picks who gets what, so carrying forward is the approval.
--
-- How it works:
--   * leave_types.allow_carry_forward says which types can be carried.
--     Only 'annual' is switched on below. leave_types.max_carry_forward
--     caps how many days one employee can carry per year (null = no cap).
--   * A carry forward MOVES days: they come off this year's total right
--     away and are added to next year's total. So days carried in
--     December can't also be used in December.
--   * You can only carry days out of the CURRENT year. Balances are worked
--     out live for the current year (nothing is stored per year), so once
--     1 January passes, last year's unused days can't be carried any more.
--     Approvers need to do this before 31 December.
--   * Pending leave requests of the same type count against what can be
--     carried, so approving them later can't overdraw the balance.
--   * Days carried in become part of the new year's total and can be used
--     like any other leave of that type.
--
-- Changes get_leave_balance()'s return columns (adds carried_in and
-- carried_out), so it has to be dropped and created again.
--
-- Also fixes: migration-loss-of-pay-leave-type.sql left out the admin
-- comp-off adjustment (added by migration-comp-off-balance-adjustment.sql)
-- when it rewrote get_leave_balance(). The function below adds that
-- adjustment back in for comp off.

-- ── 1. Which leave types can be carried forward ─────────────────────────────
alter table public.leave_types
  add column if not exists allow_carry_forward boolean not null default false,
  add column if not exists max_carry_forward   numeric(5,1);

update public.leave_types set allow_carry_forward = true where code = 'annual';

-- ── 2. Carry-forward records ────────────────────────────────────────────────
create table if not exists public.leave_carry_forwards (
  id           uuid primary key default uuid_generate_v4(),
  employee_id  uuid not null references public.employees(id) on delete cascade,
  type_code    text not null references public.leave_types(code),
  from_year    int  not null,
  to_year      int  not null,
  days         numeric(5,1) not null check (days > 0),
  approved_by  uuid references public.employees(id),
  note         text,
  created_at   timestamptz not null default now(),
  updated_at   timestamptz not null default now(),
  unique (employee_id, type_code, from_year),
  check (to_year = from_year + 1)
);

create index if not exists idx_leave_carry_forwards_to_year
  on public.leave_carry_forwards (employee_id, to_year);

drop trigger if exists trg_leave_carry_forwards_updated_at on public.leave_carry_forwards;
create trigger trg_leave_carry_forwards_updated_at before update on public.leave_carry_forwards
  for each row execute function public.handle_updated_at();

-- ── 3. Who may carry forward for whom ───────────────────────────────────────
-- Admins, the employee's resolved approver, or anyone listed for them in
-- approver_config. Never yourself.
create or replace function public.can_carry_forward_for(emp uuid)
returns boolean language sql stable security definer set search_path = public as $$
  select emp <> auth.uid() and (
    public.is_admin()
    or public.get_approver(emp) = auth.uid()
    or exists (select 1 from public.approver_config ac
               where ac.employee_id = emp and ac.approver_id = auth.uid())
  );
$$;

-- ── 4. RLS: read-only to clients; every write goes through the RPC below ────
alter table public.leave_carry_forwards enable row level security;

drop policy if exists "leave_carry_forwards_select" on public.leave_carry_forwards;
create policy "leave_carry_forwards_select" on public.leave_carry_forwards for select using (
  employee_id = auth.uid() or public.can_carry_forward_for(employee_id)
);

-- ── 5. get_leave_balance with carry forward ─────────────────────────────────
drop function if exists public.get_leave_balance(uuid);
create function public.get_leave_balance(emp_id uuid)
returns table (
  type_code   text,
  label       text,
  color       text,
  bg_color    text,
  total       numeric,
  used        numeric,
  remaining   numeric,
  carried_in  numeric,   -- days carried in from last year (already in total)
  carried_out numeric    -- days carried out to next year (already taken off total)
) language sql stable as $$
  with emp as (select * from public.employees where id = emp_id),
  yr as (select extract(year from current_date)::int as y),
  comp_earned as (
    select coalesce(sum(earned_days),0) as days
    from public.comp_off_requests
    where employee_id = emp_id and status = 'approved'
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

grant execute on function public.get_leave_balance(uuid) to authenticated;

-- ── 6. Who has leave left to carry forward (for the caller to approve) ──────
-- available = what can still be carried this year (counts days already
-- carried, minus pending requests of the same type).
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
  where lt.allow_carry_forward = true and lt.is_comp_off = false
    and (b.remaining > 0 or b.carried_out > 0)
  order by e.full_name, b.type_code;
$$;

grant execute on function public.get_carry_forward_candidates() to authenticated;

-- ── 7. Set (or change, or revoke with 0) a carry forward ────────────────────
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
  if not found or not v_lt.allow_carry_forward or v_lt.is_comp_off then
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

grant execute on function public.set_leave_carry_forward(uuid, text, numeric, text) to authenticated;
