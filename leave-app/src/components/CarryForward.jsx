import { useState } from 'react'
import { setCarryForward } from '../lib/api'
import { needsCarryDecision } from '../lib/carryForward'
import { Avatar, Btn, C, Confirm, Empty, Mono, card, inputStyle } from './UI'

const keyOf = r => `${r.employee_id}:${r.type_code}`
const num = n => Number(n || 0)
const fmt = n => { const v = num(n); return Number.isInteger(v) ? String(v) : v.toFixed(1) }


export default function CarryForward({ rows, onReload, onToast }) {
  const year = new Date().getFullYear()
  const [edits, setEdits] = useState({})
  const [busy, setBusy] = useState(null)
  const [confirmAll, setConfirmAll] = useState(false)

  const valueFor = r => edits[keyOf(r)] ?? fmt(num(r.carried) > 0 ? r.carried : r.available)
  const waiting = rows.filter(needsCarryDecision)

  const save = async (r, days) => {
    const d = Number(days)
    if (!Number.isFinite(d) || d < 0 || d * 2 !== Math.trunc(d * 2)) { onToast('Enter days in half-day steps', 'error'); return }
    if (d > num(r.available)) { onToast(`Only ${fmt(r.available)} day(s) can be carried forward`, 'error'); return }
    setBusy(keyOf(r))
    const { error } = await setCarryForward({ employeeId: r.employee_id, typeCode: r.type_code, days: d })
    setBusy(null)
    if (error) { onToast(error.message, 'error'); return }
    setEdits(p => { const n = { ...p }; delete n[keyOf(r)]; return n })
    onToast(d === 0 ? `Carry forward removed for ${r.full_name}` : `${fmt(d)} day(s) carried to ${year + 1} for ${r.full_name}`)
    onReload()
  }

  const carryAll = async () => {
    setConfirmAll(false); setBusy('all')
    const results = await Promise.all(waiting.map(r =>
      setCarryForward({ employeeId: r.employee_id, typeCode: r.type_code, days: num(r.available) })))
    setBusy(null)
    const failed = results.filter(r => r.error).length
    const ok = results.length - failed
    if (ok) onToast(`Carried forward for ${ok} ${ok === 1 ? 'entry' : 'entries'}${failed ? ` — ${failed} failed` : ''}`)
    else onToast(results[0]?.error?.message || 'Carry forward failed', 'error')
    setEdits({}); onReload()
  }

  if (rows.length === 0) return <Empty text={`No one has unused leave to carry into ${year + 1}`} />

  return (
    <div>
      <div style={{ ...card, marginBottom: 14, padding: '12px 16px', display: 'flex', alignItems: 'center', gap: 12, flexWrap: 'wrap', background: C.amberBg }}>
        <div style={{ flex: '1 1 320px', fontSize: 12.5, color: C.body, lineHeight: 1.5 }}>
          <strong>{waiting.length}</strong> {waiting.length === 1 ? 'person has' : 'people have'} unused leave in {year}.
          Days you carry forward move from their {year} balance to {year + 1}.
          This has to be done by <strong>31 Dec {year}</strong>; after that, {year} leave can't be carried.
        </div>
        {waiting.length > 0 && (
          <Btn sm disabled={busy !== null} onClick={() => setConfirmAll(true)}>
            {busy === 'all' ? 'Carrying…' : `Carry forward all (${waiting.length})`}
          </Btn>
        )}
      </div>

      <div style={{ ...card, padding: 0, overflow: 'hidden' }}>
        <div className="hscroll">
          {rows.map(r => {
            const k = keyOf(r)
            const carried = num(r.carried) > 0
            const v = valueFor(r)
            return (
              <div key={k} style={{ display: 'grid', gridTemplateColumns: 'minmax(180px,1fr) minmax(150px,1fr) 150px 210px', gap: 16, alignItems: 'center', padding: '14px 20px', borderBottom: `1px solid ${C.rowLine}`, minWidth: 760, boxSizing: 'border-box' }}>
                <div style={{ display: 'flex', alignItems: 'center', gap: 11, minWidth: 0 }}>
                  <Avatar initials={r.avatar_initials} size={32} bg={C.greenBg} color="#1f7350" />
                  <div style={{ minWidth: 0 }}>
                    <div style={{ fontSize: 13.5, fontWeight: 500, whiteSpace: 'nowrap', overflow: 'hidden', textOverflow: 'ellipsis' }}>{r.full_name}</div>
                    <div style={{ fontSize: 11, color: C.muted, fontFamily: C.mono }}>{r.employee_code || r.department}</div>
                  </div>
                </div>
                <div>
                  <div style={{ fontSize: 13, color: '#2b3648' }}>{r.label}</div>
                  <div style={{ fontSize: 11.5, color: C.sub, marginTop: 2 }}>
                    <Mono>{fmt(r.remaining)}</Mono> left in {year}
                    {num(r.pending) > 0 && <> · <Mono>{fmt(r.pending)}</Mono> pending</>}
                  </div>
                </div>
                <div style={{ fontSize: 12 }}>
                  {carried
                    ? <span style={{ color: '#1f7350' }}>✓ <Mono>{fmt(r.carried)}</Mono> carried to {year + 1}</span>
                    : <span style={{ color: C.muted }}>Up to <Mono>{fmt(r.available)}</Mono> can carry{r.max_carry != null ? ` (cap ${fmt(r.max_carry)})` : ''}</span>}
                </div>
                <div style={{ display: 'flex', justifyContent: 'flex-end', alignItems: 'center', gap: 7 }}>
                  <input type="number" min="0" step="0.5" max={num(r.available)} value={v}
                    onChange={e => setEdits(p => ({ ...p, [k]: e.target.value }))}
                    style={{ ...inputStyle(), width: 64, height: 32, padding: '0 8px', fontFamily: C.mono }} aria-label={`Days to carry for ${r.full_name}`} />
                  <Btn sm disabled={busy !== null || (carried && Number(v) === num(r.carried))} onClick={() => save(r, v)}>
                    {busy === k ? 'Saving…' : carried ? 'Update' : 'Carry'}
                  </Btn>
                  {carried && (
                    <Btn sm variant="ghost" disabled={busy !== null} onClick={() => save(r, 0)}>Undo</Btn>
                  )}
                </div>
              </div>
            )
          })}
          <div style={{ padding: '14px 20px', background: C.bgSec, fontSize: 12, color: C.muted, minWidth: 760, boxSizing: 'border-box' }}>
            Pending requests are held back, so approving them later can't overdraw the balance.
          </div>
        </div>
      </div>

      {confirmAll && (
        <Confirm
          msg={`Carry every remaining day into ${year + 1} for ${waiting.length} ${waiting.length === 1 ? 'entry' : 'entries'}? Those days will no longer be usable in ${year}.`}
          yesLabel="Carry forward all"
          onYes={carryAll} onNo={() => setConfirmAll(false)} />
      )}
    </div>
  )
}
