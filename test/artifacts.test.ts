import test from 'node:test';
import assert from 'node:assert/strict';
import { mkdtempSync, readFileSync, rmSync, utimesSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { fileURLToPath } from 'node:url';
import { evaluateArtifact, fmtBytes, listLocal, parseNewest, probeArtifacts, sshListCommand, type ArtifactRaw } from '../src/probe/artifacts.js';
import { DEFAULT_BUDGETS, loadConfig } from '../src/config.js';
import { main } from '../src/cli.js';
import type { ArtifactConfig } from '../src/types.js';

const NOW = Date.parse('2026-08-16T15:55:21Z');
const FX: Record<string, ArtifactRaw> = JSON.parse(
  readFileSync(fileURLToPath(new URL('../../test/fixtures/artifacts.json', import.meta.url)), 'utf8'),
);
const art = (extra: Partial<ArtifactConfig> = {}): ArtifactConfig => ({
  name: 'pg-backup',
  kind: 'ssh',
  host: 'backup-host',
  path: '/backups/pg/*.dump',
  maxAgeH: 26,
  minBytes: 1000,
  ...extra,
});

test('newest 3d old, maxAgeH 26 → crit "3d old" with a hint', () => {
  const [f] = evaluateArtifact(art(), FX['ssh-stale'], NOW);
  assert.equal(f.id, 'artifact:pg-backup');
  assert.equal(f.scope, 'artifact');
  assert.equal(f.severity, 'crit');
  assert.match(f.title, /3d old/);
  assert.equal(f.title, 'newest 3d old (max 26h)');
  assert.ok(f.hint && f.hint.includes('backup-host'));
});

test('newest is 0 bytes with minBytes → crit "0 bytes", even though it is fresh', () => {
  const [f] = evaluateArtifact(art(), FX['ssh-empty-file'], NOW);
  assert.equal(f.severity, 'crit');
  assert.match(f.title, /^0 bytes/);
});

test('newest below minBytes but not empty → crit naming both sizes', () => {
  const [f] = evaluateArtifact(art({ minBytes: 50_000_000 }), FX['ssh-fresh'], NOW);
  assert.equal(f.severity, 'crit');
  assert.match(f.title, /^17731857 bytes \(min 50000000\)/);
});

test('fresh and big enough → ok, title carries age, size and file name', () => {
  const fs = evaluateArtifact(art(), FX['ssh-fresh'], NOW);
  assert.deepEqual(fs, [
    { id: 'artifact:pg-backup', scope: 'artifact', severity: 'ok', title: 'newest 13h old, 17.7 MB — appdb-20260816-0247.dump' },
  ]);
});

test('lister throws → warn "unreachable", never a crit or a crash', async () => {
  const fs = await probeArtifacts([art()], DEFAULT_BUDGETS, NOW, async () => {
    throw new Error('spawn ssh ENOENT');
  });
  assert.equal(fs.length, 1);
  assert.equal(fs[0].severity, 'warn');
  assert.match(fs[0].title, /^unreachable — spawn ssh ENOENT/);
});

test('lister error value → warn unreachable; empty listing → crit "nothing found"', () => {
  const [w] = evaluateArtifact(art(), FX['ssh-unreachable'], NOW);
  assert.equal(w.severity, 'warn');
  assert.match(w.title, /^unreachable/);
  const [c] = evaluateArtifact(art(), FX['ssh-nothing'], NOW);
  assert.equal(c.severity, 'crit');
  assert.equal(c.title, 'nothing found at backup-host:/backups/pg/*.dump');
});

test('parseNewest ssh: skips `total` and directory lines, takes the first file', () => {
  const n = parseNewest('ssh', FX['ssh-dir-listing'].stdout!);
  assert.deepEqual(n, { name: 'appdb-20260816-0247.dump', mtimeMs: NOW - 13 * 3_600_000, size: 17731857 });
});

test('s3: newest object JSON → ok; `null` (empty prefix) → crit', () => {
  const a = art({ kind: 's3', host: undefined, path: undefined, bucket: 'example-backups', prefix: 'pg/' });
  const [ok] = evaluateArtifact(a, FX['s3-fresh'], NOW);
  assert.equal(ok.severity, 'ok');
  assert.match(ok.title, /^newest 13h old, 17\.7 MB/);
  const [c] = evaluateArtifact(a, FX['s3-empty-bucket'], NOW);
  assert.equal(c.severity, 'crit');
  assert.equal(c.title, 'nothing found at s3://example-backups/pg/');
});

test('local: glob picks the newest matching file; missing dir → error value', () => {
  const dir = mkdtempSync(join(tmpdir(), 'pulse-art-'));
  try {
    writeFileSync(join(dir, 'a.dump'), 'x'.repeat(2000));
    writeFileSync(join(dir, 'b.dump'), 'x'.repeat(3000));
    writeFileSync(join(dir, 'c.dump.tmp'), '');
    utimesSync(join(dir, 'a.dump'), new Date(NOW - 50 * 3_600_000), new Date(NOW - 50 * 3_600_000));
    utimesSync(join(dir, 'b.dump'), new Date(NOW - 2 * 3_600_000), new Date(NOW - 2 * 3_600_000));
    const a = art({ kind: 'local', host: undefined, path: join(dir, '*.dump') });
    const [f] = evaluateArtifact(a, listLocal(a.path!), NOW);
    assert.equal(f.severity, 'ok');
    assert.equal(f.title, 'newest 2h old, 3.0 kB — b.dump');
    assert.ok(listLocal(join(dir, 'nope', '*.dump')).error);
  } finally {
    rmSync(dir, { recursive: true, force: true });
  }
});

test('fmtBytes / sshListCommand', () => {
  assert.equal(fmtBytes(0), '0 bytes');
  assert.equal(fmtBytes(1_645_604), '1.6 MB');
  assert.equal(fmtBytes(250_000_000), '250 MB');
  assert.equal(sshListCommand('/backups/pg/*.dump'), 'ls -lt --time-style=+%s -- /backups/pg/*.dump | head -n 5');
});

test('config: artifacts validated — defaults, bad kind, shell characters in an ssh path', () => {
  const dir = mkdtempSync(join(tmpdir(), 'pulse-art-cfg-'));
  const write = (o: unknown): string => {
    const p = join(dir, 'c.json');
    writeFileSync(p, JSON.stringify(o));
    return p;
  };
  try {
    const cfg = loadConfig(write({ artifacts: [{ name: 'x', kind: 'ssh', host: 'backup-host', path: '/b/*.dump', maxAgeH: 26 }] }));
    assert.equal(cfg.artifacts[0].minBytes, 1);
    assert.throws(() => loadConfig(write({ artifacts: [{ name: 'x', kind: 'ftp', path: '/b', maxAgeH: 1 }] })), /kind must be/);
    assert.throws(() => loadConfig(write({ artifacts: [{ name: 'x', kind: 'ssh', host: 'h', path: '/b; rm -rf /', maxAgeH: 1 }] })), /path may only/);
    assert.throws(() => loadConfig(write({ artifacts: [{ name: 'x', kind: 'ssh', host: '-oProxyCommand=x', path: '/b', maxAgeH: 1 }] })), /host/);
    assert.throws(() => loadConfig(write({ artifacts: [{ name: 'x', kind: 's3', maxAgeH: 1 }] })), /bucket missing/);
    assert.deepEqual(loadConfig(write({})).artifacts, []);
  } finally {
    rmSync(dir, { recursive: true, force: true });
  }
});

test('CLI --fixtures lab: artifact + domain findings come from recorded files, counted in the header', async () => {
  const base = mkdtempSync(join(tmpdir(), 'pulse-art-home-'));
  const prev = process.env.PULSE_HOME;
  const log = console.log;
  const lines: string[] = [];
  console.log = (s: string) => void lines.push(s);
  process.env.PULSE_HOME = base;
  try {
    const fixtures = fileURLToPath(new URL('../../test/fixtures/lab', import.meta.url));
    const code = await main(['--fixtures', fixtures, '--all']);
    const out = lines.join('\n');
    assert.equal(code, 0);
    assert.match(out.split('\n')[0], /1 artifacts · 1 domains/);
    assert.match(out, /1 artifacts fresh · 1 domains registered/);
    assert.match(out, /✓ pg-backup\s+artifact\s+newest 13h old, 17\.7 MB — appdb-20260816-0247\.dump/);
    assert.match(out, /✓ example\.net\s+domain\s+expires in 400d/);
  } finally {
    console.log = log;
    if (prev === undefined) delete process.env.PULSE_HOME;
    else process.env.PULSE_HOME = prev;
    rmSync(base, { recursive: true, force: true });
  }
});
