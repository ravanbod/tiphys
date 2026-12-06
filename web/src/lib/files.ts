/** The longest path the server accepts (domain.MaxFilePathBytes). */
const MAX_PATH_BYTES = 4096;

/**
 * Why the server would refuse a path for a file transfer, or null. Mirrors
 * domain.ValidFilePath: absolute, already clean, not the root, no control
 * characters.
 */
export function filePathError(p: string): string | null {
  if (!p.startsWith('/')) return 'Start with / (an absolute path)';
  if (p === '/' || p.endsWith('/')) return 'Name a file, not a directory';
  if (new TextEncoder().encode(p).length > MAX_PATH_BYTES) return 'The path is too long';
  // eslint-disable-next-line no-control-regex
  if (/[\u0000-\u001f\u007f-\u009f]/.test(p)) return 'The path has control characters';
  if (p.split('/').slice(1).some((s) => s === '' || s === '.' || s === '..')) return 'Remove empty, . and .. parts';
  return null;
}

/** The last part of a path, used as the file's name. */
export function baseName(p: string): string {
  return p.slice(p.lastIndexOf('/') + 1);
}

/** Saves a blob as a file through a temporary link. */
export function saveBlob(blob: Blob, name: string) {
  const a = document.createElement('a');
  a.href = URL.createObjectURL(blob);
  a.download = name;
  a.click();
  setTimeout(() => URL.revokeObjectURL(a.href), 10_000);
}

