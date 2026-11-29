import { describe, expect, it } from 'vitest';
import type { ClaimOwner, NamespaceClaim } from '../api/types';
import { STORAGE_CLAIMS_SHOWN, UNMOUNTED, claimNodeId, storageFlow } from './storageFlow';

const sts = (name: string, pods: string[]): ClaimOwner => ({ workload: { kind: 'StatefulSet', name }, other: null, pods });
const claim = (name: string, owners: ClaimOwner[], over: Partial<NamespaceClaim> = {}): NamespaceClaim => ({
  name, phase: 'Bound', requested: '20Gi', capacity: '20Gi', accessModes: ['ReadWriteOnce'], storageClass: 'ssd', volumeMode: 'Filesystem',
  resizing: false, mountedBy: owners.flatMap((o) => o.pods.map((pod) => ({ pod, volume: 'data', readOnly: false }))), createdAt: null, owners, ...over,
});
const all = { open: () => true, keep: () => false };

describe('storageFlow', () => {
  const pg: ClaimOwner = { workload: null, other: { group: 'postgresql.cnpg.io', kind: 'Cluster', name: 'pg' }, pods: ['pg-1'] };
  const bare: ClaimOwner = { workload: null, other: null, pods: ['debug'] };
  const api: ClaimOwner = { workload: { kind: 'Deployment', name: 'api' }, other: null, pods: ['api-a', 'api-b'] };
  const g = storageFlow([
    claim('data-db-0', [sts('db', ['db-0'])]),
    claim('data-db-1', [sts('db', [])], { mountedBy: [] }),
    claim('leftover', [], { mountedBy: [], storageClass: 'nfs' }),
    claim('pg-1', [pg]),
    claim('shared', [api, bare], { mountedBy: [{ pod: 'api-a', volume: 'files', readOnly: true }, { pod: 'api-b', volume: 'files', readOnly: true }, { pod: 'debug', volume: 'tmp', readOnly: false }] }),
    claim('gone', [api], { phase: 'Missing', storageClass: null, requested: null, capacity: null }),
  ], all);
  const ids = (col: number) => g.columns[col].nodes.map((n) => n.id);

  it('puts workloads, other owners and bare pods, then PVCs by owner (unmounted last), then classes', () => {
    expect(ids(0)).toEqual(['wl/Deployment/api', 'wl/StatefulSet/db', 'own/postgresql.cnpg.io/Cluster/pg', 'pod/debug']);
    expect(ids(1)).toEqual(['shared', 'gone', 'data-db-0', 'pg-1', 'data-db-1', 'leftover'].map(claimNodeId));
    expect(ids(2)).toEqual(['class/ssd', 'class/nfs']);
  });

  it("names each owner's mounting volumes on its line and marks problems", () => {
    const line = (from: string, to: string) => g.edges.find((e) => e.from === from && e.to === claimNodeId(to))?.labels;
    expect(line('wl/Deployment/api', 'shared')).toEqual(['files (read-only)']);
    expect(line('pod/debug', 'shared')).toEqual(['tmp']);
    expect(line('wl/StatefulSet/db', 'data-db-1')).toEqual(['no pod']);
    expect(g.edges.some((e) => e.to === claimNodeId('leftover'))).toBe(false); // nothing uses it
    expect(g.edges.some((e) => e.from === claimNodeId('gone'))).toBe(false); // no class
    const problem = (name: string) => g.columns[1].nodes.find((n) => n.id === claimNodeId(name))?.problem;
    expect(problem('gone')).toMatch(/No PVC/);
    expect(problem('shared')).toBeUndefined();
  });

  it('folds long groups but keeps problems and the pinned PVC', () => {
    const many = Array.from({ length: STORAGE_CLAIMS_SHOWN + 3 }, (_, i) => claim(`data-db-${i}`, [sts('db', [`db-${i}`])],
      i === STORAGE_CLAIMS_SHOWN + 1 ? { phase: 'Pending', capacity: null } : {}));
    const unused = Array.from({ length: STORAGE_CLAIMS_SHOWN + 1 }, (_, i) => claim(`old-${i}`, [], { mountedBy: [] }));
    const folded = storageFlow([...many, ...unused], { open: () => false, keep: (c) => c === `data-db-${STORAGE_CLAIMS_SHOWN + 2}` });
    expect(folded.columns[1].nodes.map((n) => n.id)).toEqual([
      ...Array.from({ length: STORAGE_CLAIMS_SHOWN }, (_, i) => `data-db-${i}`), `data-db-${STORAGE_CLAIMS_SHOWN + 1}`, `data-db-${STORAGE_CLAIMS_SHOWN + 2}`,
      ...Array.from({ length: STORAGE_CLAIMS_SHOWN }, (_, i) => `old-${i}`),
    ].map(claimNodeId));
    expect(folded.groups.get('wl/StatefulSet/db')).toEqual({ total: STORAGE_CLAIMS_SHOWN + 3, hidden: 1 });
    expect(folded.groups.get(UNMOUNTED)).toEqual({ total: STORAGE_CLAIMS_SHOWN + 1, hidden: 1 });
    expect(storageFlow([...many, ...unused], all).columns[1].nodes).toHaveLength(many.length + unused.length);
  });
});
