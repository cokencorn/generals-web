import { openSync, readSync, closeSync, fstatSync } from 'node:fs';

/** One file stored inside a .big archive. */
export interface BigEntry {
  /** Normalised path: lowercase, forward slashes (e.g. `data/ini/object/americainfantry.ini`). */
  path: string;
  /** Path exactly as stored in the archive (backslashes, original case). */
  originalPath: string;
  offset: number;
  size: number;
  archive: string;
}

/**
 * Reads the file table of a SAGE `.big` archive.
 *
 * Layout (see Win32BIGFileSystem::openArchiveFile):
 *   char[4] magic "BIGF" | u32 LE archiveSize | u32 BE fileCount | u32 BE headerSize
 *   fileCount × { u32 BE offset, u32 BE size, char[] path NUL-terminated }
 */
export function readBigIndex(archivePath: string): BigEntry[] {
  const fd = openSync(archivePath, 'r');
  try {
    const head = Buffer.alloc(16);
    readSync(fd, head, 0, 16, 0);
    const magic = head.toString('latin1', 0, 4);
    if (magic !== 'BIGF' && magic !== 'BIG4') {
      throw new Error(`${archivePath}: not a BIG archive (magic ${JSON.stringify(magic)})`);
    }
    const count = head.readUInt32BE(8);
    const headerSize = head.readUInt32BE(12);
    const table = Buffer.alloc(Math.min(headerSize, fstatSync(fd).size));
    readSync(fd, table, 0, table.length, 0);

    const entries: BigEntry[] = [];
    let cursor = 16;
    for (let i = 0; i < count; i++) {
      const offset = table.readUInt32BE(cursor);
      const size = table.readUInt32BE(cursor + 4);
      const end = table.indexOf(0, cursor + 8);
      const originalPath = table.toString('latin1', cursor + 8, end);
      cursor = end + 1;
      entries.push({ path: normalisePath(originalPath), originalPath, offset, size, archive: archivePath });
    }
    return entries;
  } finally {
    closeSync(fd);
  }
}

/** Reads the bytes of one archive entry. */
export function readBigEntry(entry: BigEntry): Buffer {
  const fd = openSync(entry.archive, 'r');
  try {
    const data = Buffer.alloc(entry.size);
    readSync(fd, data, 0, entry.size, entry.offset);
    return data;
  } finally {
    closeSync(fd);
  }
}

/** Engine paths are case-insensitive with backslashes; we key everything lowercase with slashes. */
export function normalisePath(path: string): string {
  return path.replace(/\\/g, '/').toLowerCase();
}
