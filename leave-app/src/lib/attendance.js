import { checkIn, checkOut, fetchPunches, addPunch, fetchApprovedPermissionsForDate } from './api'
import { todayStr } from './dates'

// Browser geolocation → { lat, lng }, rejecting with a human-readable message.
export function getLocation() {
  return new Promise((resolve, reject) => {
    if (!navigator.geolocation) { reject(new Error('Geolocation is not supported by your browser')); return }
    navigator.geolocation.getCurrentPosition(
      p => resolve({ lat: p.coords.latitude, lng: p.coords.longitude }),
      e => reject(new Error(e.code === 1 ? 'Location permission denied' : 'Could not get location')),
      { enableHighAccuracy: true, timeout: 15000 }
    )
  })
}

export async function reverseGeocode(lat, lng) {
  try {
    const res = await fetch(`https://nominatim.openstreetmap.org/reverse?format=json&lat=${lat}&lon=${lng}`, { headers: { 'Accept-Language': 'en' } })
    const j = await res.json()
    const a = j.address || {}
    const parts = [a.road, a.suburb || a.neighbourhood || a.quarter, a.city || a.town || a.village || a.county].filter(Boolean)
    return parts.length ? parts.join(', ') : j.display_name || `${lat.toFixed(4)}, ${lng.toFixed(4)}`
  } catch { return `${lat.toFixed(4)}, ${lng.toFixed(4)}` }
}

// Approved permissions for a day → [startMs, endMs] windows (local time).
export function permissionWindows(permissions = []) {
  return permissions
    .filter(p => p.status === 'approved' && p.from_time && p.to_time)
    .map(p => [new Date(`${p.request_date}T${p.from_time}`).getTime(), new Date(`${p.request_date}T${p.to_time}`).getTime()])
}

// Hours worked = check_in → immediately-following check_out sessions, minus
// any overlap with approved permission time (permission never counts as work).
// Mirrors attendance_worked_hours() in migration-permission-attendance.sql.
export function calcHoursFromPunches(punches, permissions = []) {
  const sorted = [...punches].sort((a, b) => new Date(a.punch_time) - new Date(b.punch_time))
  const windows = permissionWindows(permissions)
  let ms = 0
  for (let i = 0; i < sorted.length - 1; i++) {
    if (sorted[i].punch_type !== 'check_in' || sorted[i + 1].punch_type !== 'check_out') continue
    const s = new Date(sorted[i].punch_time).getTime(), e = new Date(sorted[i + 1].punch_time).getTime()
    ms += e - s
    for (const [ps, pe] of windows) ms -= Math.max(0, Math.min(e, pe) - Math.max(s, ps))
  }
  return Math.round(Math.max(0, ms) / 36000) / 100
}

// GPS check-in: locate → upsert today's attendance row → log the punch.
// `record` is today's existing attendance row (or null). Returns { data } or { error }.
export async function punchIn(employee, record) {
  const { lat, lng } = await getLocation()
  const address = await reverseGeocode(lat, lng)
  const now = new Date().toISOString()
  const { data, error } = await checkIn({
    employee_id: employee.id, date: todayStr(), check_in_time: now,
    check_in_lat: lat, check_in_lng: lng, check_in_address: address,
    check_out_time: null, check_out_lat: null, check_out_lng: null, check_out_address: null,
    total_hours: record?.total_hours || 0, status: 'present',
  })
  if (error) return { error }
  await addPunch({ attendance_id: data.id, employee_id: employee.id, punch_type: 'check_in', punch_time: now, lat, lng, address })
  return { data }
}

// GPS check-out: locate → log the punch → recompute hours → close the row.
export async function punchOut(employee, record) {
  const { lat, lng } = await getLocation()
  const address = await reverseGeocode(lat, lng)
  const now = new Date().toISOString()
  await addPunch({ attendance_id: record.id, employee_id: employee.id, punch_type: 'check_out', punch_time: now, lat, lng, address })
  const [{ data: allPunches }, { data: perms }] = await Promise.all([
    fetchPunches(record.id), fetchApprovedPermissionsForDate(employee.id, record.date),
  ])
  const totalHours = calcHoursFromPunches(allPunches || [], perms || [])
  const { data, error } = await checkOut(record.id, {
    check_out_time: now, check_out_lat: lat, check_out_lng: lng, check_out_address: address, total_hours: totalHours,
  })
  return { data, error }
}
