// A carry-forward candidate (from get_carry_forward_candidates) still
// waiting for the approver: unused leave left and nothing carried yet.
export const needsCarryDecision = r => Number(r.carried || 0) === 0 && Number(r.available || 0) > 0
