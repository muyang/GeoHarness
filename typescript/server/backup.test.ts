import { test } from 'node:test';
import assert from 'node:assert/strict';
import { mkdtempSync, readFileSync, rmSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';

const { backupFile, listBackupsOf, listBackups, backupNow } = await import('./backup.ts');

test('backups: a copy per call, the newest kept, the oldest dropped, other files left alone', () => {
  const dir = mkdtempSync(join(tmpdir(), 'gh-backup-'));
  try {
    const file = join(dir, 'store.json');
    assert.equal(backupFile(file, dir, 3), null, 'no store yet: nothing to copy');
    writeFileSync(join(dir, 'store-other.json'), '{}');
    for (let i = 0; i < 5; i++) {
      writeFileSync(file, JSON.stringify({ n: i }));
      const b = backupFile(file, dir, 3, new Date(Date.UTC(2026, 0, 1 + i, 3, 4, 5)));
      assert.equal(b?.at, `2026-01-0${1 + i}T03:04:05Z`);
    }
    const all = listBackupsOf(file, dir);
    assert.deepEqual(all.map((b) => b.name), ['store-backup-20260105T030405Z.json', 'store-backup-20260104T030405Z.json', 'store-backup-20260103T030405Z.json']);
    assert.deepEqual(JSON.parse(readFileSync(join(dir, all[0].name), 'utf8')), { n: 4 });
    assert.ok(all.every((b) => b.bytes > 0));
    assert.equal(JSON.parse(readFileSync(join(dir, 'store-other.json'), 'utf8')) && true, true, 'a file that is not a backup stays');
    const sub = join(dir, 'elsewhere');
    assert.equal(backupFile(file, sub, 2)?.bytes, all[0].bytes, 'another folder is made when needed');
  } finally { rmSync(dir, { recursive: true, force: true }); }
});

test('backups: under test the real store is never copied', () => {
  assert.equal(backupNow(), null);
  assert.deepEqual(listBackups(), []);
});
