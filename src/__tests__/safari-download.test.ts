import { mkdtemp, readFile, rm, symlink, writeFile } from 'node:fs/promises';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { describe, expect, it } from 'vitest';
import { prepareSafariSyncDirectory, SafariDownloads } from '../safari-download.js';
import { SafariDownloadHandoff } from '../ios/download-capture.js';

const url = 'https://example.com/download';
const handoff = (name: string, expectedBytes: number) => {
  const pending = new SafariDownloadHandoff('Check Downloads on the device.', {
    url, disposition: `attachment; filename="${name}"`, expectedBytes,
  });
  pending.action = { clicked: true };
  return pending;
};

async function fixture() {
  const path = await mkdtemp(join(tmpdir(), 'mearl-synced-download-test-'));
  const downloads = new SafariDownloads();
  return { path, downloads, dispose: async () => {
    await downloads.dispose();
    await rm(path, { recursive: true, force: true });
  } };
}

describe('Safari system download sync', () => {
  it('copies a newly synced attachment without modifying the source file', async () => {
    const { path, downloads, dispose } = await fixture();
    try {
      const directory = (await prepareSafariSyncDirectory(path))!;
      const filename = 'example.bin';
      const source = join(path, filename);
      const bytes = Buffer.from([0, 124, 128, 255]);
      const pending = downloads.storeSynced(directory, handoff(filename, bytes.length), Date.now() + 4000);
      await writeFile(source, bytes.subarray(0, 2));
      await expect(readFile(source)).resolves.toEqual(bytes.subarray(0, 2));
      await writeFile(source, bytes);
      const result = await pending;
      expect(result).toMatchObject({ filename, owned: true, action: { clicked: true } });
      expect(result.filePath).not.toBe(source);
      await expect(readFile(result.filePath)).resolves.toEqual(bytes);
      await downloads.dispose();
      await expect(readFile(source)).resolves.toEqual(bytes);
      await expect(readFile(result.filePath)).rejects.toMatchObject({ code: 'ENOENT' });
    } finally { await dispose(); }
  });

  it('does not copy pre-existing files, symlinks or names outside the configured download folder', async () => {
    const { path, downloads, dispose } = await fixture();
    try {
      const old = join(path, 'old.txt');
      await writeFile(old, 'old');
      const directory = (await prepareSafariSyncDirectory(path))!;
      await symlink(old, join(path, 'recent.txt'));
      for (const filename of ['old.txt', 'recent.txt', '../old.txt']) {
        const error = handoff(filename, 3);
        await expect(downloads.storeSynced(directory, error, Date.now() + 1000)).rejects.toBe(error);
      }
    } finally { await dispose(); }
  });
});
