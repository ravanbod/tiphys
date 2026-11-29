import { useEffect, useRef } from 'react';
import type { ClosingWarning } from '../lib/closingWarnings';
import { closingTitle } from '../lib/closingWarnings';
import { fmtCountdown } from '../lib/time';

/** Asks once for desktop notifications; call it from a click (browsers ignore other calls). */
export function requestNotifyPermission(): void {
  if (typeof Notification === 'undefined' || Notification.permission !== 'default') return;
  void Notification.requestPermission().catch(() => undefined);
}

/**
 * While a warning is open, shows the countdown in the tab title and, once per
 * warning, a desktop notification when the page is in the background.
 */
export function useClosingAlert(warning: ClosingWarning | null, leftMs: number | null, what: string): void {
  const baseTitle = useRef(document.title);
  useEffect(() => {
    const base = baseTitle.current;
    return () => { document.title = base; };
  }, []);
  useEffect(() => {
    document.title = warning && leftMs !== null ? closingTitle(baseTitle.current, leftMs) : baseTitle.current;
  }, [warning, leftMs]);

  const key = warning ? `${warning.reason}@${warning.closesAt}` : '';
  useEffect(() => {
    if (!warning || typeof Notification === 'undefined' || Notification.permission !== 'granted') return;
    if (!document.hidden && document.hasFocus()) return;
    try {
      const left = Math.max(0, Date.parse(warning.closesAt) - Date.now());
      const n = new Notification(`${what} closes in ${fmtCountdown(left)}`, { body: warning.message, tag: key });
      n.onclick = () => { window.focus(); n.close(); };
    } catch {
      /* notifications unavailable (e.g. some mobile browsers) */
    }
    // Only a new warning notifies, not every tick.
    // eslint-disable-next-line react-hooks/exhaustive-deps
  }, [key]);
}
