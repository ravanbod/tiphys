import { describe, expect, it } from 'vitest';
import { ApiError } from '../api/errors';
import type { VolumeClaim } from '../api/types';
import { accessText, claimProblem, claimTone, sizeText, volumesUnavailable } from './volumes';

const claim = (over: Partial<VolumeClaim>): VolumeClaim => ({
  name: 'data-db-0', phase: 'Bound', requested: '20Gi', capacity: '20Gi', accessModes: ['ReadWriteOnce'], storageClass: 'ssd',
  volumeMode: 'Filesystem', resizing: false, mountedBy: [], createdAt: null, ...over,
});

describe('volumes', () => {
  it('counts only what keeps a pod from starting as a problem', () => {
    expect(claimProblem(claim({}))).toBeNull();
    expect(claimProblem(claim({ resizing: true, requested: '30Gi' }))).toBeNull();
    expect(claimProblem(claim({ phase: 'Pending', capacity: null }))).toMatch(/waiting/);
    expect(claimProblem(claim({ phase: 'Lost' }))).toMatch(/lost/);
    expect(claimProblem(claim({ phase: 'Missing', requested: null, capacity: null }))).toMatch(/No PVC/);
  });
  it('tones Bound ok, resizing and Pending warn, Lost and Missing err', () => {
    expect(claimTone(claim({}))).toBe('ok');
    expect(claimTone(claim({ resizing: true }))).toBe('warn');
    expect(claimTone(claim({ phase: 'Pending' }))).toBe('warn');
    expect(claimTone(claim({ phase: 'Missing' }))).toBe('err');
  });
  it('shows the size, the resize target, or the request before binding', () => {
    expect(sizeText(claim({}))).toBe('20Gi');
    expect(sizeText(claim({ resizing: true, requested: '30Gi' }))).toBe('20Gi → 30Gi');
    expect(sizeText(claim({ phase: 'Pending', capacity: null }))).toBe('20Gi');
    expect(sizeText(claim({ phase: 'Missing', requested: null, capacity: null }))).toBe('—');
  });
  it('abbreviates access modes', () => {
    expect(accessText(['ReadWriteOnce', 'ReadOnlyMany'])).toBe('RWO, ROX');
    expect(accessText(['ReadWriteOncePod'])).toBe('RWOP');
    expect(accessText([])).toBe('—');
  });
  it('recognizes an old chart', () => {
    expect(volumesUnavailable(new ApiError(409, 'volumes_unavailable', 'x'))).toBe(true);
    expect(volumesUnavailable(new ApiError(409, 'conflict', 'x'))).toBe(false);
  });
});
