// Writing files in the state directory: private to the user, and replaced
// whole.

import {randomUUID} from 'node:crypto';
import {chmodSync, mkdirSync, renameSync, rmSync, writeFileSync} from 'node:fs';

export function writeFileAtomic(file: string, data: string): void {
  const tmp = `${file}.${process.pid}.${randomUUID()}.tmp`;
  try {
    writeFileSync(tmp, data, {mode: 0o600});
    renameSync(tmp, file);
  } catch (err) {
    rmSync(tmp, {force: true});
    throw err;
  }
}

export function ensureDir(dir: string): void {
  mkdirSync(dir, {recursive: true, mode: 0o700});
  try {
    chmodSync(dir, 0o700);
  } catch {
    // not ours to change
  }
}
