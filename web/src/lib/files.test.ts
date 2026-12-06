import { describe, expect, it } from 'vitest';
import { baseName, filePathError } from './files';

describe('filePathError', () => {
  it('accepts absolute, clean paths', () => {
    for (const p of ['/tmp/a.txt', '/var/log/app log.txt', '/a', '/دیتا/فایل']) expect(filePathError(p)).toBeNull();
  });
  it('refuses what the server refuses', () => {
    for (const p of ['', 'a.txt', '/', '/tmp/', '/tmp//a', '/tmp/./a', '/tmp/../etc/passwd', '/tmp/a\nb', `/${'a'.repeat(4096)}`]) {
      expect(filePathError(p)).not.toBeNull();
    }
  });
});

describe('baseName', () => {
  it('is the last part', () => {
    expect(baseName('/etc/app/config.env')).toBe('config.env');
  });
});
