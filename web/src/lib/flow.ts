/** An edge of a flow graph (traffic, storage): drawn from the box `from` to the box `to`. */
export interface FlowEdge {
  from: string;
  to: string;
  labels: string[];
}

/** The edges and nodes upstream and downstream of a node (the node included). */
export function flowPath<E extends FlowEdge>(edges: E[], id: string): { nodes: Set<string>; edges: Set<E> } {
  const nodes = new Set([id]);
  const seen = new Set<E>();
  const walk = (forward: boolean) => {
    const queue = [id];
    for (let cur = queue.shift(); cur !== undefined; cur = queue.shift()) {
      for (const e of edges) {
        if ((forward ? e.from : e.to) !== cur || seen.has(e)) continue;
        const next = forward ? e.to : e.from;
        seen.add(e);
        nodes.add(next);
        queue.push(next);
      }
    }
  };
  walk(true);
  walk(false);
  return { nodes, edges: seen };
}
