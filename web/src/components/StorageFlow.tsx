import { useState } from 'react';
import type { ReactNode } from 'react';
import { Link } from 'react-router-dom';
import type { NamespaceClaim } from '../api';
import { KindTag } from './Badges';
import { FlowGraph } from './FlowGraph';
import { workloadUrl } from '../lib/routes';
import { STORAGE_CLAIMS_SHOWN, UNMOUNTED, claimNodeId, storageFlow, unmounted } from '../lib/storageFlow';
import type { StorageGroup, StorageNode } from '../lib/storageFlow';
import { accessText, claimTone, sizeText } from '../lib/volumes';

/**
 * A namespace's storage drawn like the traffic flow (FlowGraph): what uses
 * each PVC → the PVCs → their storage classes, the PVCs no pod mounts under a
 * divider. Long groups of PVCs fold behind "+N more"; pinned is a PVC to
 * highlight at first (always shown).
 */
export function StorageFlow({ claims, cluster, ns, pinned }: { claims: NamespaceClaim[]; cluster: string; ns: string; pinned?: string | null }) {
  const [open, setOpen] = useState<ReadonlySet<string>>(new Set());
  const toggle = (group: string) => setOpen((o) => {
    const next = new Set(o);
    if (!next.delete(group)) next.add(group);
    return next;
  });
  const g = storageFlow(claims, { open: (k) => open.has(k), keep: (c) => c === pinned });
  const more = (group: string) => <More group={g.groups.get(group)} open={open.has(group)} onToggle={() => toggle(group)} />;
  return (
    <FlowGraph
      key={pinned ?? ''}
      columns={g.columns}
      edges={g.edges}
      pinned={pinned ? [claimNodeId(pinned)] : []}
      divider={(n, prev) => (n.type === 'claim' && unmounted(n.claim) && !(prev?.type === 'claim' && unmounted(prev.claim))
        ? <>Not mounted {more(UNMOUNTED)}</>
        : null)}
      renderNode={(n) => <StorageBody n={n} cluster={cluster} ns={ns} more={n.type === 'owner' ? more(n.id) : null} />}
    />
  );
}

function More({ group, open, onToggle }: { group: StorageGroup | undefined; open: boolean; onToggle: () => void }) {
  if (!group || (open ? group.total <= STORAGE_CLAIMS_SHOWN : group.hidden === 0)) return null;
  return (
    <button type="button" className="tf-more" aria-expanded={open} onClick={onToggle}>
      {open ? 'Show fewer PVCs' : `+${group.hidden} more PVC${group.hidden === 1 ? '' : 's'}`}
    </button>
  );
}

function StorageBody({ n, cluster, ns, more }: { n: StorageNode; cluster: string; ns: string; more: ReactNode }) {
  if (n.type === 'owner') {
    const w = n.owner.workload;
    return (
      <>
        <div className="t">
          <KindTag kind={n.kind} />
          {w
            ? <Link className="mono" title={n.name} to={workloadUrl({ cluster, namespace: ns, kind: w.kind, name: w.name })}><b>{n.name}</b></Link>
            : <b className="mono" title={n.owner.other ? `${n.owner.other.kind}.${n.owner.other.group}/${n.name}` : n.name}>{n.name}</b>}
        </div>
        {!w && <small>{n.owner.other ? 'pods of no workload' : 'a pod of no workload'}</small>}
        {more}
      </>
    );
  }
  if (n.type === 'class') {
    return <div className="t"><KindTag kind="StorageClass" /><b className="mono" title={n.name}>{n.name}</b></div>;
  }
  const c = n.claim;
  const pods = [...new Set(c.mountedBy.map((m) => m.pod))];
  return (
    <>
      <div className="t"><KindTag kind="PVC" /><b className="mono" title={c.name}>{c.name}</b></div>
      {c.phase !== 'Missing' && <small>{[sizeText(c), accessText(c.accessModes), c.volumeMode === 'Block' ? 'Block' : null].filter(Boolean).join(' · ')}</small>}
      {pods.length > 0 && <small className="mono r" title={pods.join(', ')}>{pods.length <= 2 ? pods.join(', ') : `${pods.length} pods`}</small>}
      <span className="row" style={{ gap: 6 }}>
        <span className={`chip ${claimTone({ ...c, resizing: false })}`}>{c.phase}</span>
        {c.resizing && <span className="chip warn" title="The volume is being resized to the requested size.">Resizing</span>}
      </span>
      {n.problem && <span className="p">{n.problem}</span>}
    </>
  );
}
