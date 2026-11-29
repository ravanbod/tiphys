import { ApiError } from '../api/errors';
import type { VolumeClaim } from '../api/types';

const ACCESS: Record<string, string> = { ReadWriteOnce: 'RWO', ReadOnlyMany: 'ROX', ReadWriteMany: 'RWX', ReadWriteOncePod: 'RWOP' };

/** "RWO" or "RWO, ROX". */
export function accessText(modes: string[]): string {
  return modes.map((m) => ACCESS[m] ?? m).join(', ') || '—';
}

/** Why a claim keeps its pod from running, or null. A resize is not counted: the volume stays usable. */
export function claimProblem(c: VolumeClaim): string | null {
  switch (c.phase) {
    case 'Pending':
      return 'The PVC is waiting for a volume.';
    case 'Lost':
      return 'The PVC lost its volume.';
    case 'Missing':
      return 'No PVC with this name exists.';
  }
  return null;
}

export function claimTone(c: VolumeClaim): 'ok' | 'warn' | 'err' {
  if (c.phase === 'Lost' || c.phase === 'Missing') return 'err';
  if (c.phase === 'Bound' && !c.resizing) return 'ok';
  return 'warn';
}

/** The size it has, or "20Gi → 30Gi" while a resize to the requested size runs. */
export function sizeText(c: VolumeClaim): string {
  if (c.resizing && c.capacity && c.requested && c.capacity !== c.requested) return `${c.capacity} → ${c.requested}`;
  return c.capacity ?? c.requested ?? '—';
}

/** The cluster's connector chart predates PVC access. */
export function volumesUnavailable(e: unknown): boolean {
  return e instanceof ApiError && e.code === 'volumes_unavailable';
}

export const VOLUMES_UNAVAILABLE_TEXT = 'Update the tiphys-connector chart on this cluster to see volumes.';
