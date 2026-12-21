import { useEffect, useMemo, useState } from 'react'
import { fetchLeaveTracker, cancelLeave, getMedicalCertificateUrl } from '../lib/api'
import { todayStr } from '../lib/dates'
import { Avatar, Badge, Btn, C, Confirm, Empty, Mono, Segmented, Spinner, StatTile, card, formatDate, inputStyle } from './UI'

// Where a leave sits relative to today.
const phaseOf = (l, today) =>
  l.to_date < today ? 'past' : l.from_date > today ? 'upcoming' : 'ongoing'

const PHASE_LABEL = { ongoing: 'On leave now', upcoming: 'Upcoming', past: 'Completed' }
const PHASE_COLOR = { ongoing: '#c2882a', upcoming: '#3a76ad', past: C.faint }

export default function LeaveTracker({ viewer, onToast }) {
  const today = todayStr()
  const thisYear = Number(today.slice(0, 4))
  const [year, setYear] = useState(thisYear)
  const [leaves, setLeaves] = useState([])
  const [loading, setLoading] = useState(true)
  const [view, setView] = useState('active')       // active | all
  const [status, setStatus] = useState('approved')
  const [leaveType, setLeaveType] = useState('')
  const [q, setQ] = useState('')
  const [confirmCancel, setConfirmCancel] = useState(null)
  const [cancelling, setCancelling] = useState(false)

  const load = () => {
    setLoading(true)
    fetchLeaveTracker({ viewer, year }).then(({ data, error }) => {
      if (error) onToast?.(error.message || 'Failed to load leave requests', 'error')
      setLeaves(data || [])
    }).finally(() => setLoading(false))
  }
  useEffect(load, [viewer.id, year])

  const types = useMemo(() => [...new Set(leaves.map(l => l.leave_type))].sort(), [leaves])

  const filtered = leaves.filter(l => {
    if (status && l.status !== status) return false
    if (leaveType && l.leave_type !== leaveType) return false
    if (view === 'active' && phaseOf(l, today) === 'past') return false
    if (q) {
      const hay = `${l.employee?.full_name || ''} ${l.employee?.employee_code || ''} ${l.employee?.department || ''}`.toLowerCase()
      if (!hay.includes(q.toLowerCase())) return false
    }
    return true
  })
  // Active view: soonest first (ongoing, then upcoming). All: newest first.
  const sorted = view === 'active'
    ? [...filtered].sort((a, b) => a.from_date.localeCompare(b.from_date))
    : filtered

  const approved = leaves.filter(l => l.status === 'approved')
  const onLeaveToday = approved.filter(l => phaseOf(l, today) === 'ongoing').length
  const upcoming = approved.filter(l => phaseOf(l, today) === 'upcoming').length
  const pending = leaves.filter(l => l.status === 'pending').length
  const daysTaken = approved.reduce((s, l) => s + (Number(l.days) || 0), 0)

  const doCancel = async () => {
    setCancelling(true)
    const { error } = await cancelLeave(confirmCancel.id)
    setCancelling(false); setConfirmCancel(null)
    if (error) { onToast?.(error.message || 'Failed to cancel leave', 'error'); return }
    onToast?.('Leave cancelled — balance restored')
    load()
  }

  const viewCertificate = async (value) => {
    const { url, error } = await getMedicalCertificateUrl(value)
    if (error || !url) { onToast?.('Failed to load certificate', 'error'); return }
    window.open(url, '_blank', 'noopener,noreferrer')
  }

  const sel = { ...inputStyle(), width: 'auto', padding: '7px 10px', fontSize: 12 }

  return (
    <div>
      {confirmCancel && (
        <Confirm
          msg={`Cancel ${confirmCancel.employee?.full_name || 'this employee'}'s approved ${confirmCancel.leave_type} leave for ${formatDate(confirmCancel.from_date)} – ${formatDate(confirmCancel.to_date)}? The ${confirmCancel.days} day${confirmCancel.days !== 1 ? 's' : ''} will be returned to their balance.`}
          yesLabel={cancelling ? 'Cancelling…' : 'Cancel leave'}
          onYes={cancelling ? undefined : doCancel}
          onNo={() => setConfirmCancel(null)}
        />
      )}

      <div style={{ display: 'grid', gridTemplateColumns: 'repeat(auto-fit, minmax(150px, 1fr))', gap: 12, marginBottom: 16 }}>
        <StatTile label="On leave today" value={onLeaveToday} />
        <StatTile label="Upcoming" value={upcoming} meta="approved" />
        <StatTile label="Pending" value={pending} meta="awaiting approval" />
        <StatTile label={`Days taken · ${year}`} value={daysTaken} unit="days" />
      </div>

      <Segmented
        items={[{ id: 'active', label: 'Ongoing & upcoming' }, { id: 'all', label: 'All' }]}
        value={view} onChange={setView} style={{ marginBottom: 12 }}
      />

      <div style={{ display: 'flex', flexWrap: 'wrap', gap: 8, marginBottom: 16 }}>
        <input value={q} onChange={e => setQ(e.target.value)} placeholder="Search employee, code or department…" style={{ ...sel, flex: '1 1 220px' }} />
        <select value={status} onChange={e => setStatus(e.target.value)} style={sel}>
          <option value="">All statuses</option>
          <option value="approved">Approved</option>
          <option value="pending">Pending</option>
          <option value="rejected">Rejected</option>
          <option value="cancelled">Cancelled</option>
        </select>
        <select value={leaveType} onChange={e => setLeaveType(e.target.value)} style={{ ...sel, textTransform: 'capitalize' }}>
          <option value="">All leave types</option>
          {types.map(t => <option key={t} value={t}>{t}</option>)}
        </select>
        <select value={year} onChange={e => setYear(Number(e.target.value))} style={sel}>
          {[thisYear + 1, thisYear, thisYear - 1, thisYear - 2].map(y => <option key={y} value={y}>{y}</option>)}
        </select>
      </div>

      {loading ? <Spinner /> : sorted.length === 0 ? (
        <Empty text={leaves.length === 0 ? 'No leave requests for this year' : 'Nothing matches these filters'} />
      ) : (
        <>
          <div style={{ fontSize: 11.5, color: C.muted, marginBottom: 10 }}>{sorted.length} request{sorted.length !== 1 ? 's' : ''}</div>
          {sorted.map(l => {
            const phase = phaseOf(l, today)
            return (
              <div key={l.id} style={{ ...card, marginBottom: 10 }}>
                <div style={{ display: 'flex', alignItems: 'center', gap: 10, marginBottom: 8 }}>
                  <Avatar initials={l.employee?.avatar_initials} size={32} />
                  <div style={{ flex: 1, minWidth: 0 }}>
                    <div style={{ fontSize: 13.5, fontWeight: 500 }}>{l.employee?.full_name || '—'}</div>
                    <div style={{ fontSize: 11.5, color: C.sub }}>
                      {[l.employee?.employee_code, l.employee?.department].filter(Boolean).join(' · ') || '—'}
                    </div>
                  </div>
                  <Badge status={l.status} />
                </div>
                <div style={{ display: 'flex', flexWrap: 'wrap', alignItems: 'center', gap: 8, fontSize: 12.5, color: C.body, marginBottom: 4 }}>
                  <span style={{ fontWeight: 500, textTransform: 'capitalize' }}>{l.leave_type} leave</span>
                  <span style={{ color: C.sub }}>{formatDate(l.from_date)} – {formatDate(l.to_date)} · <Mono>{l.days}</Mono> day{l.days !== 1 ? 's' : ''}</span>
                  {l.status === 'approved' && (
                    <span style={{ fontSize: 10.5, color: PHASE_COLOR[phase], border: `1px solid ${PHASE_COLOR[phase]}`, borderRadius: 20, padding: '1px 8px' }}>{PHASE_LABEL[phase]}</span>
                  )}
                </div>
                {l.reason && <div style={{ fontSize: 12, color: C.muted }}>{l.reason}</div>}
                {l.medical_certificate_url && (
                  <button onClick={() => viewCertificate(l.medical_certificate_url)} style={{ fontSize: 11.5, color: C.blue, marginTop: 5, background: 'none', border: 'none', padding: 0, cursor: 'pointer', textDecoration: 'underline' }}>Medical certificate</button>
                )}
                {l.reject_reason && (
                  <div style={{ fontSize: 11.5, color: C.red, marginTop: 6, background: C.redBg, border: `1px solid ${C.redLine}`, padding: '4px 8px', borderRadius: 6 }}>Rejected: {l.reject_reason}</div>
                )}
                <div style={{ display: 'flex', alignItems: 'center', justifyContent: 'space-between', marginTop: 8 }}>
                  <div style={{ fontSize: 10.5, color: C.faint }}>Applied {formatDate(l.applied_on)}</div>
                  {l.status === 'approved' && (
                    <Btn sm variant="danger" disabled={cancelling} onClick={() => setConfirmCancel(l)}>Cancel leave</Btn>
                  )}
                </div>
              </div>
            )
          })}
        </>
      )}
    </div>
  )
}
