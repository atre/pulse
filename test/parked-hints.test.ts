// Acceptance tests for plans/2026-11-22-parked-hints.md — parked-workload phrasing
// (FEEDBACK 2026-11-22 hub-tui pane review). Written before the implementation;
// they fail until src/probe/k8s.ts ships the new title/hints and the `<ns>/*` ack.
import test from 'node:test';
import assert from 'node:assert/strict';
import { probeK8s } from '../src/probe/k8s.js';
import { defaultK8sConfig } from '../src/config.js';
import type { K8sConfig } from '../src/types.js';

const NOW = Date.parse('2026-11-22T12:00:00Z');
const loader = (items: Record<string, any[]>) => (async (k: string) => ({ items: items[k] ?? [] })) as any;
const deploy = (namespace: string, name: string, replicas: number) => ({
  metadata: { namespace, name },
  spec: { replicas },
  status: replicas ? { readyReplicas: replicas } : {},
});
const sts = (namespace: string, name: string, replicas: number) => deploy(namespace, name, replicas);
const suspendedCron = (namespace: string, name: string) => ({
  metadata: { namespace, name },
  spec: { schedule: '0 * * * *', suspend: true },
});
const run = async (items: Record<string, any[]>, cfg: K8sConfig = defaultK8sConfig()) =>
  (await probeK8s(loader(items), cfg, NOW)).findings;

test('scaled to 0, not acked → neutral title; hint names the real key and the scale-up command', async () => {
  const findings = await run({ deployments: [deploy('ns-a', 'app-a', 0)] });
  const f = findings.find((x) => x.id === 'k8s:ns-a/app-a');
  assert.ok(f, 'k8s:ns-a/app-a missing');
  assert.equal(f.severity, 'warn');
  assert.equal(f.title, 'scaled to 0');
  assert.equal(f.hint, 'add "ns-a/app-a" to config k8s.scaledToZeroOk if intended · else kubectl -n ns-a scale deploy/app-a --replicas=1');
});

test('statefulset scaled to 0 → same hint shape with sts/', async () => {
  const findings = await run({ statefulsets: [sts('ns-a', 'db-a', 0)] });
  const f = findings.find((x) => x.id === 'k8s:ns-a/db-a');
  assert.ok(f, 'k8s:ns-a/db-a missing');
  assert.equal(f.title, 'scaled to 0');
  assert.equal(f.hint, 'add "ns-a/db-a" to config k8s.scaledToZeroOk if intended · else kubectl -n ns-a scale sts/db-a --replicas=1');
});

test('suspended cronjob, not acked → hint names k8s.cronjobs.override (the key the parser reads)', async () => {
  const findings = await run({ cronjobs: [suspendedCron('ns-a', 'job-a')] });
  const f = findings.find((x) => x.id === 'cron:ns-a/job-a');
  assert.ok(f, 'cron:ns-a/job-a missing');
  assert.equal(f.severity, 'warn');
  assert.equal(f.title, 'suspended');
  assert.equal(f.hint, 'add "ns-a/job-a": {"suspendedOk": true} to config k8s.cronjobs.override if intended');
});

test('scaledToZeroOk accepts "<ns>/*" — every workload at 0 in that namespace is intended, other namespaces untouched', async () => {
  const cfg = { ...defaultK8sConfig(), scaledToZeroOk: ['ns-a/*'] };
  const findings = await run(
    {
      deployments: [deploy('ns-a', 'app-a', 0), deploy('ns-b', 'app-b', 0)],
      statefulsets: [sts('ns-a', 'db-a', 0)],
    },
    cfg,
  );
  const byId = new Map(findings.map((f) => [f.id, f]));
  assert.equal(byId.get('k8s:ns-a/app-a')?.severity, 'ok');
  assert.equal(byId.get('k8s:ns-a/app-a')?.title, 'scaled to 0 (intended)');
  assert.equal(byId.get('k8s:ns-a/db-a')?.severity, 'ok');
  assert.equal(byId.get('k8s:ns-a/db-a')?.title, 'scaled to 0 (intended)');
  assert.equal(byId.get('k8s:ns-b/app-b')?.severity, 'warn');
});

test('exact scaledToZeroOk entries keep working (regression)', async () => {
  const cfg = { ...defaultK8sConfig(), scaledToZeroOk: ['ns-a/app-a'] };
  const findings = await run({ deployments: [deploy('ns-a', 'app-a', 0), deploy('ns-a', 'app-b', 0)] }, cfg);
  const byId = new Map(findings.map((f) => [f.id, f]));
  assert.equal(byId.get('k8s:ns-a/app-a')?.severity, 'ok');
  assert.equal(byId.get('k8s:ns-a/app-b')?.severity, 'warn');
});
