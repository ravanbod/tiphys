import { describe, expect, it } from 'vitest';
import { applyWarningControl, closingTitle, firstWarning } from './closingWarnings';
import type { ClosingWarnings } from './closingWarnings';

const now = Date.parse('2026-11-28T10:00:00Z');
const at = (min: number) => new Date(now + min * 60_000).toISOString();
const warn = (reason: string, min: number) =>
  ({ type: 'warning', code: 'closing_soon', reason, message: reason, closesAt: at(min) }) as const;

describe('closing warnings', () => {
  it('keeps one warning per reason and shows the first deadline', () => {
    let ws: ClosingWarnings = {};
    ws = applyWarningControl(ws, warn('outside_window', 4), now);
    ws = applyWarningControl(ws, warn('idle_timeout', 2), now);
    ws = applyWarningControl(ws, warn('outside_window', 3), now);
    expect(Object.keys(ws).sort()).toEqual(['idle_timeout', 'outside_window']);
    expect(ws.outside_window.closesAt).toBe(at(3));
    expect(firstWarning(ws)?.reason).toBe('idle_timeout');
    expect(firstWarning({})).toBeNull();
  });

  it('withdraws only the cleared reason', () => {
    let ws: ClosingWarnings = {};
    ws = applyWarningControl(ws, warn('idle_timeout', 2), now);
    ws = applyWarningControl(ws, warn('portal_restart', 1), now);
    ws = applyWarningControl(ws, { type: 'warning_cleared', reason: 'idle_timeout' }, now);
    expect(Object.keys(ws)).toEqual(['portal_restart']);
    const same = applyWarningControl(ws, { type: 'warning_cleared', reason: 'idle_timeout' }, now);
    expect(same).toBe(ws);
  });

  it('drops access warnings when closes_at moves away, keeping fixed deadlines', () => {
    let ws: ClosingWarnings = {};
    for (const r of ['grant_expired', 'idle_timeout', 'max_duration', 'portal_restart']) ws = applyWarningControl(ws, warn(r, 3), now);
    expect(applyWarningControl(ws, { type: 'closes_at', closesAt: at(4) }, now)).toBe(ws);
    const later = applyWarningControl(ws, { type: 'closes_at', closesAt: at(60) }, now);
    expect(Object.keys(later).sort()).toEqual(['idle_timeout', 'max_duration', 'portal_restart']);
    expect(Object.keys(applyWarningControl(ws, { type: 'closes_at', closesAt: null }, now))).not.toContain('grant_expired');
  });

  it('puts the countdown in the tab title', () => {
    expect(closingTitle('Tiphys', 29_500)).toBe('⚠ 00:29 · closing · Tiphys');
  });
});
