import { Fragment, useCallback, useEffect, useLayoutEffect, useRef, useState } from 'react';
import type { ReactNode } from 'react';
import type { FlowEdge } from '../lib/flow';
import { flowPath } from '../lib/flow';

/** A box of a flow graph; a problem draws it, and the lines into it, red. */
export interface FlowNode {
  id: string;
  problem?: string;
}

export interface FlowColumn<N extends FlowNode> {
  title: string;
  nodes: N[];
}

interface Line { key: string; d: string; bad: boolean; title: string }

/**
 * Boxes in columns joined by lines, drawn like Argo CD's network view (the
 * namespace's traffic, a workload's storage). Boxes are laid out in columns by
 * CSS; the connecting lines are measured from the boxes after every render and
 * whenever a box changes size. Hovering a box highlights its path; clicking
 * boxes pins theirs (clicking again, the background or Escape unpins), and
 * hovering only previews while nothing is pinned. divider names the group a box
 * starts in its column (drawn above it), or returns null; pinned are the boxes
 * pinned at first.
 */
export function FlowGraph<N extends FlowNode>({ columns, edges, renderNode, divider, pinned: initialPinned = [] }: {
  columns: FlowColumn<N>[]; edges: FlowEdge[]; renderNode: (n: N) => ReactNode;
  divider?: (n: N, prev: N | undefined) => ReactNode; pinned?: string[];
}) {
  const cols = columns.filter((c) => c.nodes.length);
  const ids = new Set(cols.flatMap((c) => c.nodes.map((n) => n.id)));
  const bad = cols.flatMap((c) => c.nodes.filter((n) => n.problem).map((n) => n.id));
  const box = useRef<HTMLDivElement>(null);
  const boxes = useRef(new Map<string, HTMLElement>());
  const [lines, setLines] = useState<Line[]>([]);
  const [hover, setHover] = useState<string | null>(null);
  const [pinned, setPinned] = useState<string[]>(initialPinned);
  const shown = pinned.filter((id) => ids.has(id));
  const focus = shown.length ? shown : hover ? [hover] : [];
  const path = focus.length ? union(focus.map((id) => flowPath(edges, id))) : null;
  const pin = (id: string) => setPinned((p) => (p.includes(id) ? p.filter((x) => x !== id) : [...p, id]));

  useEffect(() => {
    if (!shown.length) return;
    const onKey = (e: KeyboardEvent) => { if (e.key === 'Escape') setPinned([]); };
    window.addEventListener('keydown', onKey);
    return () => window.removeEventListener('keydown', onKey);
  }, [shown.length]);

  // Measured again only when the lines or problems change, not on every render.
  const current = useRef({ edges, bad });
  current.current = { edges, bad };
  const shape = JSON.stringify([edges.map((e) => [e.from, e.to, e.labels]), bad]);
  const measure = useCallback(() => {
    const root = box.current?.getBoundingClientRect();
    if (!root) return;
    const red = new Set(current.current.bad);
    const out: Line[] = [];
    for (const e of current.current.edges) {
      const a = boxes.current.get(e.from)?.getBoundingClientRect();
      const b = boxes.current.get(e.to)?.getBoundingClientRect();
      if (!a || !b) continue;
      const x1 = a.right - root.left, y1 = a.top + a.height / 2 - root.top;
      const x2 = b.left - root.left, y2 = b.top + b.height / 2 - root.top;
      const dx = Math.max(24, (x2 - x1) / 2);
      out.push({
        key: `${e.from}>${e.to}`,
        d: `M${x1},${y1} C${x1 + dx},${y1} ${x2 - dx},${y2} ${x2},${y2}`,
        bad: red.has(e.to),
        title: e.labels.join(', '),
      });
    }
    setLines(out);
    // eslint-disable-next-line react-hooks/exhaustive-deps
  }, [shape]);

  useLayoutEffect(() => {
    measure();
    const el = box.current;
    if (!el) return;
    // Expanding a box moves the boxes below it without resizing the graph.
    const ro = new ResizeObserver(measure);
    ro.observe(el);
    boxes.current.forEach((b) => ro.observe(b));
    return () => ro.disconnect();
  }, [measure]);

  const edgeOn = (key: string) => !path || [...path.edges].some((e) => `${e.from}>${e.to}` === key);

  return (
    <div className="tbl-wrap">
      <div
        className="tf"
        ref={box}
        style={{ gridTemplateColumns: `repeat(${cols.length}, minmax(180px, 1fr))` }}
        onClick={(e) => { if (e.target === e.currentTarget || (e.target as HTMLElement).classList.contains('tf-col')) setPinned([]); }}
      >
        {shown.length > 0 && (
          <div className="tf-sel">
            {shown.length} selected
            <button type="button" className="tf-more" onClick={() => setPinned([])}>Clear</button>
          </div>
        )}
        <svg aria-hidden="true">
          {lines.map((l) => (
            <path key={l.key} d={l.d} className={[l.bad && 'bad', path && (edgeOn(l.key) ? 'on' : 'dim')].filter(Boolean).join(' ')}>
              {l.title && <title>{l.title}</title>}
            </path>
          ))}
        </svg>
        {cols.map((c) => (
          <div key={c.title} className="tf-col">
            <div className="tf-hd">{c.title}</div>
            {c.nodes.map((n, i) => {
              const group = divider?.(n, c.nodes[i - 1]);
              return (
                <Fragment key={n.id}>
                  {group && <div className="tf-sep">{group}</div>}
                  <div
                    ref={(el) => { if (el) boxes.current.set(n.id, el); else boxes.current.delete(n.id); }}
                    className={`tf-n${n.problem ? ' bad' : ''}${shown.includes(n.id) ? ' pin' : ''}${path && !path.nodes.has(n.id) ? ' dim' : ''}`}
                    onMouseEnter={() => setHover(n.id)}
                    onMouseLeave={() => setHover(null)}
                    // Links and buttons keep their own meaning; selecting text to copy does not pin.
                    onClick={(e) => { if (!(e.target as HTMLElement).closest('a, button') && !window.getSelection()?.toString()) pin(n.id); }}
                  >
                    {renderNode(n)}
                  </div>
                </Fragment>
              );
            })}
          </div>
        ))}
      </div>
    </div>
  );
}

function union<E>(paths: { nodes: Set<string>; edges: Set<E> }[]): { nodes: Set<string>; edges: Set<E> } {
  return { nodes: new Set(paths.flatMap((p) => [...p.nodes])), edges: new Set(paths.flatMap((p) => [...p.edges])) };
}
