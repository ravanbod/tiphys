import type { ServerControl } from '../api/types';
import { fmtCountdown, msUntil } from './time';

/** A `warning` control message: the stream closes at closesAt for reason. */
export interface ClosingWarning {
  reason: string;
  message: string;
  closesAt: string;
}

/** Open warnings by reason; a stream can be warned about several deadlines. */
export type ClosingWarnings = Record<string, ClosingWarning>;

const WARNING_LEAD_MS = 5 * 60_000;

// Deadlines a re-evaluated closes_at does not move.
const FIXED_DEADLINES = new Set(['idle_timeout', 'max_duration', 'portal_restart']);

/** Applies a control message to the open warnings (unchanged object if it is not about them). */
export function applyWarningControl(ws: ClosingWarnings, m: ServerControl, now: number): ClosingWarnings {
  switch (m.type) {
    case 'warning':
      return { ...ws, [m.reason]: { reason: m.reason, message: m.message, closesAt: m.closesAt } };
    case 'warning_cleared':
      return m.reason in ws ? Object.fromEntries(Object.entries(ws).filter(([r]) => r !== m.reason)) : ws;
    case 'closes_at':
      // Access closes later than the warning lead again: its warnings no longer hold.
      if (m.closesAt && (msUntil(m.closesAt, now) ?? 0) <= WARNING_LEAD_MS) return ws;
      return Object.fromEntries(Object.entries(ws).filter(([r]) => FIXED_DEADLINES.has(r)));
    default:
      return ws;
  }
}

/** The warning that closes the stream first, or null. */
export function firstWarning(ws: ClosingWarnings): ClosingWarning | null {
  let first: ClosingWarning | null = null;
  for (const w of Object.values(ws)) {
    if (!first || Date.parse(w.closesAt) < Date.parse(first.closesAt)) first = w;
  }
  return first;
}

/** Tab title while a warning is open: "⚠ 00:29 · closing · <base>". */
export function closingTitle(base: string, leftMs: number): string {
  return `⚠ ${fmtCountdown(leftMs)} · closing · ${base}`;
}
