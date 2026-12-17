import * as fs from 'fs';

export type DetectedKind = 'jpeg' | 'png' | 'pdf' | 'dwg' | 'dxf';

/** Identify a file from its first bytes; the browser-supplied mime type and name are not trusted. */
export function detectKind(head: Buffer, originalName = ''): DetectedKind | null {
  if (head.length >= 3 && head[0] === 0xff && head[1] === 0xd8 && head[2] === 0xff) return 'jpeg';
  if (head.subarray(0, 8).equals(Buffer.from([0x89, 0x50, 0x4e, 0x47, 0x0d, 0x0a, 0x1a, 0x0a])))
    return 'png';
  if (head.subarray(0, 5).toString('latin1') === '%PDF-') return 'pdf';
  if (/^AC10\d\d/.test(head.subarray(0, 6).toString('latin1'))) return 'dwg';
  // ASCII DXF has no magic number: it starts with a "0 / SECTION" or "999 / comment" group pair.
  if (
    /\.dxf$/i.test(originalName) &&
    /^\s*(0\s*\r?\n\s*SECTION|999\s*\r?\n)/.test(head.toString('latin1'))
  )
    return 'dxf';
  return null;
}

export function detectFileKind(path: string, originalName: string): DetectedKind | null {
  const fd = fs.openSync(path, 'r');
  try {
    const head = Buffer.alloc(512);
    const read = fs.readSync(fd, head, 0, head.length, 0);
    return detectKind(head.subarray(0, read), originalName);
  } finally {
    fs.closeSync(fd);
  }
}

export function removeTempFiles(files: Array<{ path?: string }>) {
  for (const file of files) {
    if (!file?.path) continue;
    fs.rm(file.path, { force: true }, () => undefined);
  }
}
