import { useState } from 'react';
import { Link } from 'react-router-dom';
import type { TrafficGraph, TrafficNode, WorkloadKind } from '../api';
import { KindTag } from './Badges';
import { FlowGraph } from './FlowGraph';
import { workloadUrl } from '../lib/routes';
import { TRAFFIC_COLUMNS, TRAFFIC_RULES_SHOWN, layoutTraffic, trafficRules } from '../lib/traffic';

const WORKLOAD_KINDS: string[] = ['Deployment', 'StatefulSet', 'DaemonSet', 'Rollout', 'CronJob'] satisfies WorkloadKind[];

const NONE: ReadonlySet<string> = new Set();

/**
 * The namespace's traffic flow (FlowGraph): entry points → Ingresses and
 * routes → Services → workloads. A box's "+N more" shows all its rules;
 * allOpen does so for every box, and a box toggled on its own differs from
 * allOpen until allOpen changes. The nodes in inCluster come last in their
 * column, under a divider.
 */
export function TrafficFlow({ graph, cluster, ns, allOpen, inCluster = NONE }: {
  graph: TrafficGraph; cluster: string; ns: string; allOpen: boolean; inCluster?: ReadonlySet<string>;
}) {
  const cols = layoutTraffic(graph, inCluster).map((nodes, i) => ({ title: TRAFFIC_COLUMNS[i], nodes }));
  const [toggled, setToggled] = useState({ allOpen, ids: new Set<string>() });
  if (toggled.allOpen !== allOpen) setToggled({ allOpen, ids: new Set() });
  const toggle = (id: string) => setToggled((t) => {
    const ids = new Set(t.ids);
    if (!ids.delete(id)) ids.add(id);
    return { ...t, ids };
  });
  return (
    <FlowGraph
      columns={cols}
      edges={graph.edges}
      divider={(n, prev) => (inCluster.has(n.id) && !inCluster.has(prev?.id ?? '') ? 'Inside the cluster only' : null)}
      renderNode={(n: TrafficNode) => (
        <NodeBody n={n} graph={graph} cluster={cluster} ns={ns} open={allOpen !== toggled.ids.has(n.id)} onToggle={() => toggle(n.id)} />
      )}
    />
  );
}

function NodeBody({ n, graph, cluster, ns, open, onToggle }: {
  n: TrafficNode; graph: TrafficGraph; cluster: string; ns: string; open: boolean; onToggle: () => void;
}) {
  const isWorkload = WORKLOAD_KINDS.includes(n.kind) && n.namespace === ns;
  const name = isWorkload
    ? <Link className="mono" title={n.name} to={workloadUrl({ cluster, namespace: ns, kind: n.kind as WorkloadKind, name: n.name })}><b>{n.name}</b></Link>
    : <b className="mono" title={n.name}>{n.name}</b>;
  const rules = trafficRules(graph, n);
  const more = rules.length - TRAFFIC_RULES_SHOWN;
  const pods = n.kind !== 'Address' && n.kind !== 'Gateway' && n.total > 0;
  return (
    <>
      <div className="t">
        <KindTag kind={n.kind === 'Address' ? 'LB address' : n.kind} />
        {name}
      </div>
      {n.namespace && n.namespace !== ns && <small>in <span className="mono">{n.namespace}</span></small>}
      {n.details.map((d) => <small key={d}>{d}</small>)}
      {(open ? rules : rules.slice(0, TRAFFIC_RULES_SHOWN)).map((r) => <small key={r} className={open ? 'mono' : 'mono r'} title={r}>{r}</small>)}
      {more > 0 && (
        <button type="button" className="tf-more" aria-expanded={open} onClick={onToggle}>
          {open ? 'Show less' : `+${more} more`}
        </button>
      )}
      {pods && (
        <span className={`chip ${n.ready === n.total ? 'ok' : n.ready === 0 ? 'err' : 'warn'}`} style={{ alignSelf: 'flex-start' }}>
          {n.ready}/{n.total} ready
        </span>
      )}
      {n.problem && <span className="p">{n.problem}</span>}
    </>
  );
}
