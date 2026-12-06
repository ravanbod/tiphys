import { useId, useState } from 'react';
import { ApiError, api, errorText } from '../api';
import type { WorkloadAction, WorkloadSummary } from '../api';
import { Seg } from './Seg';
import { useAuth } from '../context/auth';
import { breakGlassOn } from '../lib/breakGlass';
import { explainDecision, grantedOrClosed } from '../lib/decision';
import { baseName, filePathError, saveBlob } from '../lib/files';
import { fmtBytes } from '../lib/time';
import { BreakGlassMark, EnvBadge, isProd } from './Badges';
import { Dialog } from './Dialog';
import { FieldError } from './AdminPieces';
import { Icon } from './Icon';
import { Select } from './Select';

/** The file action the Files button is gated by, or null to hide it. */
type FileAction = Extract<WorkloadAction, 'file-download' | 'file-upload'>;

export function filesAction(wl: WorkloadSummary): FileAction | null {
  if (grantedOrClosed(wl.access['file-download'])) return 'file-download';
  if (grantedOrClosed(wl.access['file-upload'])) return 'file-upload';
  return null;
}

function errText(e: unknown): string {
  if (e instanceof ApiError && e.decision) return e.message || 'Access denied';
  return errorText(e);
}

/**
 * Copies one file out of or into a container of a pod. The server keeps a
 * copy of every file for the audit before it sends it to the user or writes
 * it to the container.
 */
export function FilesDialog({ wl, pod, containers, container, onClose }: {
  wl: WorkloadSummary;
  pod: string;
  /** The pod's regular containers. */
  containers: string[];
  /** Preselected container (the exec session's). */
  container?: string;
  onClose: () => void;
}) {
  const { me, usesGrants } = useAuth();
  const id = useId();
  const canDownload = grantedOrClosed(wl.access['file-download']);
  const canUpload = grantedOrClosed(wl.access['file-upload']);
  const [mode, setMode] = useState<FileAction>(canDownload ? 'file-download' : 'file-upload');
  const [ctr, setCtr] = useState(container && containers.includes(container) ? container : containers[0] ?? '');
  const [path, setPath] = useState('');
  const [file, setFile] = useState<File | null>(null);
  const [overwrite, setOverwrite] = useState(false);
  const [touched, setTouched] = useState(false);
  const [busy, setBusy] = useState(false);
  const [err, setErr] = useState<unknown>(null);
  const [done, setDone] = useState<{ text: string; name: string; size: number; sha256: string } | null>(null);
  const upload = mode === 'file-upload';
  const info = wl.access[mode];
  const closed = explainDecision(info, { action: mode, target: wl.name, canBreakGlass: usesGrants && breakGlassOn(me) });
  const prod = isProd(wl.environment);
  const maxBytes = me.settings.transferMaxMB * 1024 * 1024;
  const p = path.trim();
  const pathErr = p === '' ? 'Enter the path of a file' : filePathError(p);
  const fileErr = !upload ? null : !file ? 'Choose a file' : file.size > maxBytes ? `Larger than ${me.settings.transferMaxMB} MB` : null;
  const ref = { cluster: wl.cluster, namespace: wl.namespace, kind: wl.kind, name: wl.name };

  function switchMode(m: FileAction) {
    setMode(m);
    setErr(null);
    setDone(null);
    setTouched(false);
  }

  function chooseFile(f: File | null) {
    // Suggest /tmp/<name> until the user types a destination of their own.
    if (f && (p === '' || (file && p === `/tmp/${file.name}`))) setPath(`/tmp/${f.name}`);
    setFile(f);
  }

  async function go() {
    setTouched(true);
    if (pathErr || fileErr || busy || !ctr || closed) return;
    setBusy(true);
    setErr(null);
    setDone(null);
    try {
      if (upload && file) {
        const r = await api.uploadFile(ref, pod, ctr, p, file, overwrite);
        setDone({ text: 'Uploaded to', name: p, size: r.bytes, sha256: r.sha256 });
      } else {
        const f = await api.downloadFile(ref, pod, ctr, p);
        saveBlob(f.blob, baseName(p));
        setDone({ text: 'Downloaded', name: baseName(p), size: f.blob.size, sha256: f.sha256 });
      }
    } catch (e) {
      setErr(e);
    } finally {
      setBusy(false);
    }
  }

  const goLabel = upload ? (busy ? 'Uploading…' : 'Upload') : (busy ? 'Downloading…' : 'Download');
  return (
    <Dialog
      onClose={onClose} width={520} tone={info?.breakGlassId ? 'bg' : prod ? 'prod' : undefined} title={upload ? 'Upload a file' : 'Download a file'}
      subtitle={`One file of up to ${me.settings.transferMaxMB} MB. Every transfer is audited and a copy of the file is kept.`}
      footer={
        <>
          <button type="button" className="btn" onClick={onClose}>Close</button>
          <button type="button" className={`btn act${busy || closed ? ' dis' : ''}`} aria-disabled={busy || !!closed} onClick={() => void go()}>
            <Icon name={upload ? 'up' : 'down'} />{goLabel}
          </button>
        </>
      }
    >
      {canDownload && canUpload && (
        <Seg label="Direction" style={{ alignSelf: 'flex-start' }} value={mode} onChange={switchMode}
          options={[{ value: 'file-download', label: 'Download' }, { value: 'file-upload', label: 'Upload' }]} />
      )}
      {info?.breakGlassId && <div className="row"><BreakGlassMark /><span className="muted">outside time window</span></div>}
      {closed && <div className="banner yel" role="status"><Icon name="warn" /><span>{closed.text}</span></div>}
      <dl className="kv" style={{ gridTemplateColumns: '90px 1fr' }}>
        <dt>Pod</dt><dd className="mono">{pod}</dd>
        <dt>Environment</dt><dd><EnvBadge env={wl.environment} /></dd>
      </dl>
      {containers.length > 1 && (
        <label className="f">
          Container
          <Select value={ctr} options={containers.map((c) => ({ value: c, label: c }))} onChange={setCtr} label="Container" mono />
        </label>
      )}
      {upload && (
        <label className="f">
          File
          <input type="file" className="input" aria-invalid={touched && !!fileErr} aria-describedby={`${id}-f`} onChange={(e) => chooseFile(e.target.files?.[0] ?? null)} />
          {file && !(touched && fileErr) && <span className="muted">{fmtBytes(file.size)}</span>}
          <FieldError id={`${id}-f`} text={touched ? fileErr ?? undefined : undefined} />
        </label>
      )}
      <label className="f">
        {upload ? 'Destination path in the container' : 'Path in the container'}
        <input
          className="input mono" value={path} placeholder={upload ? '/tmp/upload.txt' : '/var/log/app/app.log'} autoComplete="off" spellCheck={false} data-autofocus
          aria-invalid={touched && !!pathErr} aria-describedby={`${id}-e`} onChange={(e) => setPath(e.target.value)}
          onKeyDown={(e) => { if (e.key === 'Enter') void go(); }}
        />
        <FieldError id={`${id}-e`} text={touched ? pathErr ?? undefined : undefined} />
      </label>
      {upload && (
        <label className="chk">
          <input type="checkbox" checked={overwrite} onChange={(e) => setOverwrite(e.target.checked)} />
          Replace the file if it exists
        </label>
      )}
      {done && (
        <div className="banner info" role="status">
          <Icon name="check" />
          <span>{done.text} <b className="mono">{done.name}</b> ({fmtBytes(done.size)}){done.sha256 && <>, sha256 <span className="mono">{done.sha256.slice(0, 12)}…</span></>}</span>
        </div>
      )}
      {err != null && <div className="banner red" role="alert">{errText(err)}</div>}
    </Dialog>
  );
}
