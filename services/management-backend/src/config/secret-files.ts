import { closeSync, constants, fstatSync, openSync, readFileSync } from 'node:fs';
import { TextDecoder } from 'node:util';
import { hasControlChars } from '../app/common/pagination.js';

const MAX_SECRET_BYTES = 65_536;

export function readSecretFile(path: string): string {
  if (!path || hasControlChars(path)) {
    throw new Error('Invalid management configuration.');
  }
  let fd: number | undefined;
  try {
    fd = openSync(path, constants.O_RDONLY | (constants.O_NOFOLLOW ?? 0));
    const stat = fstatSync(fd);
    if (
      !stat.isFile() ||
      stat.nlink !== 1 ||
      stat.size === 0 ||
      stat.size > MAX_SECRET_BYTES ||
      (process.platform !== 'win32' &&
        ((stat.mode & 0o077) !== 0 || stat.uid !== process.geteuid?.()))
    ) {
      throw new Error('Invalid secret file permissions or size.');
    }
    const bytes = readFileSync(fd);
    return new TextDecoder('utf-8', { fatal: true, ignoreBOM: true }).decode(bytes).trim();
  } catch {
    throw new Error('Invalid management configuration.');
  } finally {
    if (fd !== undefined) {
      try {
        closeSync(fd);
      } catch {
        /* ignore descriptor close error */
      }
    }
  }
}
