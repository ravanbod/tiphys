import { describe, expect, it } from 'vitest';
import { ADMIN_CHANGES, KNOWN_EVENT_TYPES } from './auditLabels';
import {
  EMPTY_AUDIT_FILTERS, EVENT_KIND_OPTIONS, eventKind, eventKindFilters, filtersFromParams, filtersToParams, isDefaultFilters, moreFilterCount, serverFilterKey, toApiFilters,
} from './auditFilters';

const NOW = Date.parse('2026-10-20T12:00:00Z');

describe('filtersFromParams / filtersToParams', () => {
  it('defaults to last 24h with nothing in the URL', () => {
    const f = filtersFromParams(new URLSearchParams(''));
    expect(f).toEqual(EMPTY_AUDIT_FILTERS);
    expect(filtersToParams(f).toString()).toBe('');
    expect(isDefaultFilters(f)).toBe(true);
  });
  it('round-trips filters', () => {
    const p = new URLSearchParams('range=7d&user=sara&environment=prod&bg=1&q=exec&namespace=pay');
    const f = filtersFromParams(p);
    expect(f.range).toBe('7d');
    expect(f.user).toBe('sara');
    expect(f.breakGlassOnly).toBe(true);
    expect(f.q).toBe('exec');
    const back = filtersFromParams(filtersToParams(f));
    expect(back).toEqual(f);
  });
  it('from/to imply custom range and are dropped for presets', () => {
    const f = filtersFromParams(new URLSearchParams('from=2026-10-01T08:00&to=2026-10-02T08:00'));
    expect(f.range).toBe('custom');
    expect(filtersToParams(f).get('from')).toBe('2026-10-01T08:00');
    expect(filtersToParams({ ...f, range: '1h' }).has('from')).toBe(false);
  });
  it('ignores an unknown range', () => {
    expect(filtersFromParams(new URLSearchParams('range=bogus')).range).toBe('24h');
  });
});

describe('toApiFilters', () => {
  it('anchors relative ranges at now', () => {
    expect(toApiFilters({ ...EMPTY_AUDIT_FILTERS, range: '1h' }, NOW).from).toBe('2026-10-20T11:00:00.000Z');
    expect(toApiFilters(EMPTY_AUDIT_FILTERS, NOW).from).toBe('2026-10-19T12:00:00.000Z');
    expect(toApiFilters({ ...EMPTY_AUDIT_FILTERS, range: '30d' }, NOW).from).toBe('2026-09-20T12:00:00.000Z');
  });
  it('converts custom range to ISO and drops bad dates', () => {
    const f = { ...EMPTY_AUDIT_FILTERS, range: 'custom' as const, from: '2026-10-01T08:00', to: 'garbage' };
    const a = toApiFilters(f, NOW);
    expect(a.from).toBe(new Date('2026-10-01T08:00').toISOString());
    expect(a.to).toBeUndefined();
  });
  it('maps text filters, trims, and adds paging', () => {
    const a = toApiFilters({ ...EMPTY_AUDIT_FILTERS, user: ' sara ', result: 'denied', q: 'x', breakGlassOnly: true }, NOW, { limit: 50, cursor: 'c1' });
    expect(a).toMatchObject({ user: 'sara', result: 'denied', q: 'x', limit: 50, cursor: 'c1' });
    expect(a.breakGlassId).toBeUndefined();
    expect(a.breakGlass).toBe(true);
    expect(a.action).toBeUndefined();
    expect(toApiFilters(EMPTY_AUDIT_FILTERS, NOW).breakGlass).toBeUndefined();
  });
});

describe('helpers', () => {
  it('counts hidden filters', () => {
    expect(moreFilterCount({ ...EMPTY_AUDIT_FILTERS, cluster: 'a', namespace: 'b' })).toBe(2);
    expect(moreFilterCount(EMPTY_AUDIT_FILTERS)).toBe(0);
    expect(moreFilterCount({ ...EMPTY_AUDIT_FILTERS, action: 'exec', eventType: 'exec.start' })).toBe(1);
  });
  it('server key changes with every filter, break-glass too (the server applies it)', () => {
    expect(serverFilterKey({ ...EMPTY_AUDIT_FILTERS, breakGlassOnly: true })).not.toBe(serverFilterKey(EMPTY_AUDIT_FILTERS));
    expect(serverFilterKey({ ...EMPTY_AUDIT_FILTERS, user: 'x' })).not.toBe(serverFilterKey(EMPTY_AUDIT_FILTERS));
  });
});

describe('event kind (the Action filter)', () => {
  it('maps to event type, entity and operation and back', () => {
    const grantDelete = eventKindFilters('admin.change/grant/delete');
    expect(grantDelete).toEqual({ eventType: 'admin.change', entity: 'grant', operation: 'delete' });
    expect(eventKind(grantDelete)).toBe('admin.change/grant/delete');
    expect(eventKindFilters('exec.start')).toEqual({ eventType: 'exec.start', entity: '', operation: '' });
    expect(eventKind({ eventType: 'exec.start', entity: '', operation: '' })).toBe('exec.start');
    expect(eventKind({ eventType: '', entity: '', operation: '' })).toBe('');
    expect(eventKindFilters('')).toEqual({ eventType: '', entity: '', operation: '' });
  });
  it('sends an admin change as entity and operation', () => {
    const a = toApiFilters({ ...EMPTY_AUDIT_FILTERS, ...eventKindFilters('admin.change/grant/create') }, NOW);
    expect(a).toMatchObject({ eventType: 'admin.change', entity: 'grant', operation: 'create' });
    expect(filtersFromParams(filtersToParams({ ...EMPTY_AUDIT_FILTERS, entity: 'grant', operation: 'create' })).operation).toBe('create');
  });
  it('offers every event type and admin change, once each, with readable titles', () => {
    const values = EVENT_KIND_OPTIONS.map((o) => o.value);
    expect(new Set(values).size).toBe(values.length);
    for (const t of KNOWN_EVENT_TYPES) expect(values).toContain(t);
    for (const [e, op] of ADMIN_CHANGES) expect(values).toContain(`admin.change/${e}/${op}`);
    const label = (v: string) => EVENT_KIND_OPTIONS.find((o) => o.value === v)?.label;
    expect(label('admin.change/grant/create')).toBe('Grant created');
    expect(label('admin.change/grant/delete')).toBe('Grant deleted');
    expect(label('admin.change/team/add_member')).toBe('Team member added');
    expect(label('')).toBe('Any action');
  });
});
