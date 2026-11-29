import type { ClaimOwner, NamespaceClaim } from '../api/types';
import type { FlowEdge } from './flow';
import { claimProblem } from './volumes';

export type StorageNode =
  | { id: string; type: 'owner'; owner: ClaimOwner; kind: string; name: string; problem?: string }
  | { id: string; type: 'claim'; claim: NamespaceClaim; problem?: string }
  | { id: string; type: 'class'; name: string; problem?: string };

type OwnerNode = Extract<StorageNode, { type: 'owner' }>;

export const STORAGE_COLUMNS = ['Used by', 'PVC', 'Storage class'] as const;

/** PVCs shown per owner (and of the unmounted ones) before "+N more"; problems are always shown. */
export const STORAGE_CLAIMS_SHOWN = 5;

/** The group of the PVCs no pod mounts. */
export const UNMOUNTED = 'unmounted';

export const claimNodeId = (name: string) => `pvc/${name}`;

/** No pod mounts it: a StatefulSet's claim after a scale-down, or one nothing uses. */
export const unmounted = (c: NamespaceClaim) => c.mountedBy.length === 0;

export function ownerNodeId(o: ClaimOwner): string {
  if (o.workload) return `wl/${o.workload.kind}/${o.workload.name}`;
  if (o.other) return `own/${o.other.group}/${o.other.kind}/${o.other.name}`;
  return `pod/${o.pods[0] ?? ''}`;
}

const ownerRank = (o: ClaimOwner) => (o.workload ? 0 : o.other ? 1 : 2);

export interface StorageGroup { total: number; hidden: number }

/**
 * A namespace's storage as a flow: what uses each PVC (workloads, other
 * pods' controllers, bare pods) → the PVCs → their storage classes. The PVCs
 * follow their first owner, the ones no pod mounts last. A line to a PVC
 * names the owner's pod volumes that mount it ("no pod" for a StatefulSet's
 * unmounted claim). Past STORAGE_CLAIMS_SHOWN, a group's PVCs (an owner's,
 * or the unmounted ones) are hidden unless it is open; problems and kept
 * PVCs are always shown.
 */
export function storageFlow(claims: NamespaceClaim[], { open, keep }: { open: (group: string) => boolean; keep: (claim: string) => boolean }) {
  const owners = new Map<string, OwnerNode>();
  for (const c of claims) {
    for (const o of c.owners) {
      const id = ownerNodeId(o);
      if (!owners.has(id)) {
        const kind = o.workload?.kind ?? o.other?.kind ?? 'Pod';
        const name = o.workload?.name ?? o.other?.name ?? o.pods[0] ?? '';
        owners.set(id, { id, type: 'owner', owner: o, kind, name });
      }
    }
  }
  const ownerNodes = [...owners.values()].sort((a, b) => ownerRank(a.owner) - ownerRank(b.owner) || a.name.localeCompare(b.name) || a.kind.localeCompare(b.kind));
  const rank = new Map(ownerNodes.map((n, i) => [n.id, i]));
  const groupOf = (c: NamespaceClaim) => (unmounted(c) ? UNMOUNTED : c.owners.length ? ownerNodeId(c.owners[0]) : UNMOUNTED);
  const order = (c: NamespaceClaim) => (unmounted(c) ? ownerNodes.length + 1 : rank.get(groupOf(c)) ?? ownerNodes.length);
  const ordered = claims.map((c, i) => ({ c, i })).sort((a, b) => order(a.c) - order(b.c) || a.i - b.i).map((x) => x.c);

  const groups = new Map<string, StorageGroup>();
  const shown = ordered.filter((c) => {
    const key = groupOf(c);
    const g = groups.get(key) ?? { total: 0, hidden: 0 };
    groups.set(key, g);
    g.total++;
    if (g.total - g.hidden <= STORAGE_CLAIMS_SHOWN || open(key) || claimProblem(c) || keep(c.name)) return true;
    g.hidden++;
    return false;
  });

  const classes: StorageNode[] = [];
  const edges: FlowEdge[] = [];
  const claimNodes = shown.map((c): StorageNode => {
    const id = claimNodeId(c.name);
    for (const o of c.owners) {
      const volumes = [...new Set(c.mountedBy.filter((m) => o.pods.includes(m.pod)).map((m) => m.volume + (m.readOnly ? ' (read-only)' : '')))];
      edges.push({ from: ownerNodeId(o), to: id, labels: volumes.length ? volumes : ['no pod'] });
    }
    if (c.storageClass) {
      const cls = `class/${c.storageClass}`;
      if (!classes.some((x) => x.id === cls)) classes.push({ id: cls, type: 'class', name: c.storageClass });
      edges.push({ from: id, to: cls, labels: [] });
    }
    return { id, type: 'claim', claim: c, problem: claimProblem(c) ?? undefined };
  });
  return {
    columns: [
      { title: STORAGE_COLUMNS[0], nodes: ownerNodes as StorageNode[] },
      { title: STORAGE_COLUMNS[1], nodes: claimNodes },
      { title: STORAGE_COLUMNS[2], nodes: classes },
    ],
    edges,
    groups,
  };
}
