import { describe, it, expect, vi } from 'vitest'
vi.mock('./api', () => ({}))
import { calcHoursFromPunches } from './attendance'

const at = hhmm => new Date(`2026-12-08T${hhmm}:00`).toISOString()
const punch = (punch_type, hhmm) => ({ punch_type, punch_time: at(hhmm) })
const perm = (from_time, to_time, status = 'approved') => ({ request_date: '2026-12-08', from_time, to_time, status })

describe('calcHoursFromPunches', () => {
  it('sums check-in → check-out sessions', () => {
    expect(calcHoursFromPunches([punch('check_in', '09:00'), punch('check_out', '13:00'),
      punch('check_in', '14:00'), punch('check_out', '18:30')])).toBe(8.5)
  })
  it('ignores an open session and does not double-count consecutive check-ins', () => {
    expect(calcHoursFromPunches([punch('check_in', '09:00'), punch('check_in', '10:00'), punch('check_out', '12:00'),
      punch('check_in', '13:00')])).toBe(2)
  })
  it('sorts punches by time (auto check-out is inserted later with an earlier time)', () => {
    expect(calcHoursFromPunches([punch('check_in', '09:00'), punch('check_in', '12:00'), punch('check_out', '11:00'),
      punch('check_out', '18:00')])).toBe(8)
  })
  it('excludes approved permission time inside a session', () => {
    expect(calcHoursFromPunches([punch('check_in', '09:00'), punch('check_out', '18:00')],
      [perm('11:00:00', '12:30:00')])).toBe(7.5)
  })
  it('excludes only the overlap when the employee returns early or leaves late', () => {
    // auto check-out at 11:00, back at 11:30 during an 11:00–12:00 permission
    expect(calcHoursFromPunches([punch('check_in', '09:00'), punch('check_out', '11:00'),
      punch('check_in', '11:30'), punch('check_out', '18:00')], [perm('11:00:00', '12:00:00')])).toBe(8)
  })
  it('ignores permissions that are not approved', () => {
    expect(calcHoursFromPunches([punch('check_in', '09:00'), punch('check_out', '18:00')],
      [perm('11:00:00', '12:00:00', 'pending')])).toBe(9)
  })
})
