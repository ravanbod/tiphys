import type { CronJobSummary, JobSummary, WorkloadSummary } from '../api';
import { describeCron } from '../lib/cron';
import { lastRunAt } from '../lib/jobs';
import { fmtDateTime, fmtRelative } from '../lib/time';

/** The last results, oldest to newest, one dot per Job. */
export function ResultStrip({ jobs, max = 10 }: { jobs: JobSummary[]; max?: number }) {
  const shown = jobs.slice(0, max).reverse();
  if (shown.length === 0) return null;
  return (
    <span className="row" style={{ gap: 3, flexWrap: 'nowrap' }} role="img" aria-label={`Last ${shown.length} results, newest last: ${shown.map((j) => j.status).join(', ')}`}>
      {shown.map((j) => <span key={j.name} className={`dot ${RESULT_TONE[j.status]}`} title={`${j.name}: ${j.status}`} />)}
    </span>
  );
}

/** "Every day at 02:00 (Europe/Berlin)"; the controller's zone is usually UTC. */
export function ScheduleText({ cron }: { cron: Pick<CronJobSummary, 'schedule' | 'timeZone'> }) {
  const d = describeCron(cron.schedule ?? '');
  return (
    <>
      <span className="mono">{cron.schedule}</span>
      <div className="muted" style={{ fontSize: 12 }} title={cron.timeZone ? undefined : 'No time zone is set: the schedule runs in the CronJob controller\'s time zone, usually UTC.'}>
        {d}{d && ' '}({cron.timeZone ?? 'UTC'})
      </div>
    </>
  );
}

const RESULT_TONE = { succeeded: 'ok', failed: 'err', running: 'info' } as const;

/** A CronJob row's status in workload lists: last result, schedule, last run. */
export function CronStatus({ w, cron, now }: { w: WorkloadSummary; cron: CronJobSummary | undefined; now: number }) {
  const last = cron && lastRunAt(cron);
  return (
    <span className="row" style={{ gap: 6, flexWrap: 'nowrap' }}>
      {cron?.lastResult && <span className={`dot ${RESULT_TONE[cron.lastResult]}`} role="img" aria-label={`Last run ${cron.lastResult}`} title={`Last run ${cron.lastResult}`} />}
      <span className="mono muted">{w.suspended ? 'suspended' : w.schedule}</span>
      {last && <span className="muted" title={fmtDateTime(last)}>· ran {fmtRelative(last, now)}</span>}
    </span>
  );
}
