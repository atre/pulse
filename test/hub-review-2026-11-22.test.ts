// hub-tui screenshot review 2026-11-22, Shot 2 (pulse pane) B1/B2: the ack key a
// k8s hint names must be the one src/config.ts parses. Each test follows the hint
// literally — builds a config file at the dotted path it names, loads it through
// loadConfig, re-probes — and expects the finding to turn ok under the same id.
import test from 'node:test';
import assert from 'node:assert/strict';
import { mkdtempSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { probeK8s } from '../src/probe/k8s.js';
import { defaultK8sConfig, loadConfig } from '../src/config.js';
import type { K8sConfig } from '../src/types.js';

const NOW = Date.parse('2026-11-22T12:00:00Z');
const loader = (items: Record<string, any[]>) => (async (k: string) => ({ items: items[k] ?? [] })) as any;
const dir = mkdtempSync(join(tmpdir(), 'pulse-hub-review-'));

/** Nest `value` under a dotted path: setPath('a.b', v) → { a: { b: v } }. */
const setPath = (path: string, value: unknown): any =>
  path.split('.').reduceRight<unknown>((acc, seg) => ({ [seg]: acc }), value);

const k8sFromHintedConfig = (json: unknown): K8sConfig => {
  const p = join(dir, `cfg-${Math.random().toString(36).slice(2)}.json`);
  writeFileSync(p, JSON.stringify(json));
  const k8s = loadConfig(p).k8s;
  assert.ok(k8s, 'config at the hinted path did not produce a k8s section');
  return k8s;
};

test('B1: suspended cronjob hint names k8s.cronjobs.override and following it acks the job', async () => {
  const items = { cronjobs: [{ metadata: { namespace: 'ns-a', name: 'job-a' }, spec: { schedule: '0 * * * *', suspend: true } }] };
  const before = (await probeK8s(loader(items), defaultK8sConfig(), NOW)).findings.find((f) => f.id === 'cron:ns-a/job-a');
  assert.ok(before?.hint);
  assert.equal(before.severity, 'warn');
  const m = before.hint.match(/^add "([^"]+)": (\{.*\}) to config (\S+) if intended$/);
  assert.ok(m, `hint shape changed: ${before.hint}`);
  const [, key, entry, path] = m;
  assert.equal(path, 'k8s.cronjobs.override');

  const cfg = k8sFromHintedConfig(setPath(path, { [key]: JSON.parse(entry) }));
  const after = (await probeK8s(loader(items), cfg, NOW)).findings.find((f) => f.id === 'cron:ns-a/job-a');
  assert.equal(after?.severity, 'ok');
  assert.equal(after?.scope, before.scope);
});

test('B2: scaled-to-zero title states the fact; hint carries k8s.scaledToZeroOk and the scale-up command', async () => {
  const items = { deployments: [{ metadata: { namespace: 'ns-a', name: 'app-a' }, spec: { replicas: 0 }, status: {} }] };
  const before = (await probeK8s(loader(items), defaultK8sConfig(), NOW)).findings.find((f) => f.id === 'k8s:ns-a/app-a');
  assert.ok(before?.hint);
  assert.equal(before.severity, 'warn');
  assert.equal(before.title, 'scaled to 0');
  const m = before.hint.match(/^add "([^"]+)" to config (\S+) if intended · else (kubectl .+)$/);
  assert.ok(m, `hint shape changed: ${before.hint}`);
  const [, key, path, scaleUp] = m;
  assert.equal(path, 'k8s.scaledToZeroOk');
  assert.equal(scaleUp, 'kubectl -n ns-a scale deploy/app-a --replicas=1');

  const cfg = k8sFromHintedConfig(setPath(path, [key]));
  const after = (await probeK8s(loader(items), cfg, NOW)).findings.find((f) => f.id === 'k8s:ns-a/app-a');
  assert.equal(after?.severity, 'ok');
  assert.equal(after?.scope, before.scope);
});
