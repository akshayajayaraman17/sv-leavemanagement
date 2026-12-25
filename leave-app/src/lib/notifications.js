// Shared notification-feed builder — used by Notifications.jsx (to render
// the full feed) and App.jsx (to decide whether the bell icon shows an
// unread dot). Kept in one place so both stay in sync instead of two
// components independently re-deriving "what counts as a notification".
import {
  fetchMyLeaves, fetchMyCompRequests, fetchLeaveAdjustments,
  fetchMyRegularizations, fetchTimesheetHistory, fetchMyPermissions,
  fetchPendingForApprover, fetchPendingCompForApprover,
  fetchPendingTimesheets, fetchPendingRegularizations, fetchPendingPermissionsForApprover,
  isApproverForAnyone, fetchCarryForwardCandidates, fetchMyCarryForwards,
} from './api'
import { needsCarryDecision } from './carryForward'
import { formatDuration } from './permission'
import { C, formatDate } from '../components/UI'

export const NOTIF_SEEN_KEY = 'notif_seen_at'

export function getNotifSeenAt() {
  return parseInt(localStorage.getItem(NOTIF_SEEN_KEY) || '0', 10)
}

export function markNotifSeenNow() {
  localStorage.setItem(NOTIF_SEEN_KEY, String(Date.now()))
}

// Approvers are reminded about carry forward in the last two months of the
// year; after 31 Dec the year's unused leave can no longer be carried.
const isCarryForwardSeason = () => new Date().getMonth() >= 10

export async function fetchNotificationFeed(employee) {
  const isApprover = employee.role === 'admin' || employee.role === 'manager'
    || (await isApproverForAnyone(employee.id)).data === true
  const remindCarry = isApprover && isCarryForwardSeason()
  const calls = [
    fetchMyLeaves(employee.id),
    fetchMyCompRequests(employee.id),
    fetchLeaveAdjustments(employee.id),
    fetchMyRegularizations(employee.id),
    fetchTimesheetHistory(employee.id),
    fetchMyPermissions(employee.id),
    isApprover ? fetchPendingForApprover(employee.id)        : Promise.resolve({ data: [] }),
    isApprover ? fetchPendingCompForApprover(employee.id)    : Promise.resolve({ data: [] }),
    isApprover ? fetchPendingTimesheets(employee.id)         : Promise.resolve({ data: [] }),
    isApprover ? fetchPendingRegularizations(employee.id)    : Promise.resolve({ data: [] }),
    isApprover ? fetchPendingPermissionsForApprover(employee.id) : Promise.resolve({ data: [] }),
    fetchMyCarryForwards(employee.id),
    remindCarry ? fetchCarryForwardCandidates() : Promise.resolve({ data: [] }),
  ]

  const results = await Promise.all(calls)
  const [
    leaves, comps, adjustments, regs, timesheets, permissions,
    pendingLeaves, pendingComps, pendingTs, pendingRegs, pendingPermissions,
    myCarry, carryCandidates,
  ] = results
  // Carry-forward calls (last two) don't block the feed if they fail, e.g.
  // before migration-leave-carry-forward.sql has been run.
  const error = results.slice(0, -2).find(r => r?.error)?.error

  const feed = []

  for (const l of (leaves.data || [])) {
    if (l.status !== 'approved' && l.status !== 'rejected') continue
    feed.push({
      id: `leave-${l.id}`,
      date: l.decided_on || l.applied_on,
      color: l.status === 'approved' ? C.green : C.red,
      bg: l.status === 'approved' ? C.greenBg : C.redBg,
      icon: l.status === 'approved' ? '✓' : '✕',
      title: `${l.leave_type} leave ${l.status}`,
      subtitle: `${formatDate(l.from_date)} – ${formatDate(l.to_date)}${l.reject_reason ? ` · ${l.reject_reason}` : ''}`,
    })
  }

  for (const c of (comps.data || [])) {
    if (c.status !== 'approved' && c.status !== 'rejected') continue
    feed.push({
      id: `comp-${c.id}`,
      date: c.decided_on || c.applied_on,
      color: c.status === 'approved' ? C.purple : C.red,
      bg: c.status === 'approved' ? C.purpleBg : C.redBg,
      icon: c.status === 'approved' ? '✓' : '✕',
      title: `Comp off ${c.status}`,
      subtitle: `Worked ${formatDate(c.worked_date)} · +${c.earned_days}d`,
    })
  }

  for (const a of (adjustments.data || [])) {
    if (!a.adjustment) continue
    feed.push({
      id: `adj-${a.id}`,
      date: a.updated_at || a.created_at,
      color: C.amber,
      bg: C.amberBg,
      icon: '⚙',
      title: `${a.type_code} leave balance adjusted by admin`,
      subtitle: `${a.adjustment > 0 ? '+' : ''}${a.adjustment} days${a.reason ? ` · ${a.reason}` : ''}`,
    })
  }

  for (const r of (regs.data || [])) {
    if (r.status !== 'approved' && r.status !== 'rejected') continue
    feed.push({
      id: `reg-${r.id}`,
      date: r.decided_at || r.created_at,
      color: r.status === 'approved' ? C.green : C.red,
      bg: r.status === 'approved' ? C.greenBg : C.redBg,
      icon: r.status === 'approved' ? '✓' : '✕',
      title: `Attendance regularization ${r.status}`,
      subtitle: `${formatDate(r.attendance?.date)}${r.reject_reason ? ` · ${r.reject_reason}` : ''}`,
    })
  }

  for (const p of (permissions.data || [])) {
    if (p.status !== 'approved' && p.status !== 'rejected') continue
    feed.push({
      id: `permission-${p.id}`,
      date: p.decided_on || p.applied_on,
      color: p.status === 'approved' ? C.green : C.red,
      bg: p.status === 'approved' ? C.greenBg : C.redBg,
      icon: p.status === 'approved' ? '✓' : '✕',
      title: `Permission request ${p.status}`,
      subtitle: `${formatDate(p.request_date)} · ${formatDuration(p.duration_minutes)}${p.reject_reason ? ` · ${p.reject_reason}` : ''}`,
    })
  }

  for (const cf of (myCarry.data || [])) {
    feed.push({
      id: `carry-${cf.id}`,
      date: cf.updated_at || cf.created_at,
      color: C.green,
      bg: C.greenBg,
      icon: '↪',
      title: `${cf.days} day${Number(cf.days) !== 1 ? 's' : ''} of ${cf.type?.label || cf.type_code} carried forward to ${cf.to_year}`,
      subtitle: `Unused ${cf.from_year} leave, added to your ${cf.to_year} balance${cf.note ? ` · ${cf.note}` : ''}`,
    })
  }

  for (const t of (timesheets.data || [])) {
    if (t.status !== 'approved' && t.status !== 'rejected') continue
    feed.push({
      id: `ts-${t.id}`,
      date: t.approved_at || t.submitted_at,
      color: t.status === 'approved' ? C.green : C.red,
      bg: t.status === 'approved' ? C.greenBg : C.redBg,
      icon: t.status === 'approved' ? '✓' : '✕',
      title: `Timesheet ${t.status}`,
      subtitle: `Week of ${formatDate(t.week_start)}${t.reject_reason ? ` · ${t.reject_reason}` : ''}`,
    })
  }

  if (isApprover) {
    const pendingGroups = [
      [pendingLeaves.data || [], 'leave request'],
      [pendingComps.data  || [], 'comp off request'],
      [pendingTs.data     || [], 'timesheet'],
      [pendingRegs.data   || [], 'regularization request'],
      [pendingPermissions.data || [], 'permission request'],
    ]
    const carryWaiting = (carryCandidates.data || []).filter(needsCarryDecision)
    if (carryWaiting.length > 0) {
      const people = [...new Set(carryWaiting.map(r => r.full_name))]
      const year = new Date().getFullYear()
      feed.push({
        id: 'pending-carry-forward',
        pinned: true,
        color: C.amber,
        bg: C.amberBg,
        icon: '↪',
        title: `${people.length} ${people.length === 1 ? 'person has' : 'people have'} unused ${year} leave you can carry forward`,
        subtitle: `${people.slice(0, 3).join(', ')}${people.length > 3 ? ` and ${people.length - 3} more` : ''} · Approvals → Carry forward, before 31 Dec`,
      })
    }
    for (const [list, label] of pendingGroups) {
      if (list.length === 0) continue
      feed.push({
        id: `pending-${label}`,
        pinned: true,
        color: C.blue,
        bg: C.blueBg,
        icon: '⏳',
        title: `${list.length} ${label}${list.length > 1 ? 's' : ''} awaiting your approval`,
        subtitle: 'Go to Approvals to review',
      })
    }
  }

  feed.sort((a, b) => {
    if (a.pinned && !b.pinned) return -1
    if (!a.pinned && b.pinned) return 1
    return new Date(b.date) - new Date(a.date)
  })

  return { feed, error }
}
