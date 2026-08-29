// Acceptance tests for plans/2026-08-30-k8s-phrasing.md — Terminating pods + restart-rate context.
// Written before the implementation; they fail until src/probe/k8s.ts ships the new phrasing.
import test from 'node:test';
import assert from 'node:assert/strict';
import { readFileSync } from 'node:fs';
import { join } from 'node:path';
import { fileURLToPath } from 'node:url';
import { fixtureKubectl } from '../src/probe/kubectl.js';
import { probeK8s } from '../src/probe/k8s.js';
import { defaultK8sConfig } from '../src/config.js';

const NOW = Date.parse('2026-08-17T12:00:00Z');
const MIN = 60_000;
const H = 60 * MIN;
const D = 24 * H;
const iso = (msAgo: number): string => new Date(NOW - msAgo).toISOString();
const pods = (items: any[]) => (async (k: string) => ({ items: k === 'pods' ? items : [] })) as any;
const running = (name: string, restartCount: number, finishedAgo?: number) => ({
  name,
  restartCount,
  state: { running: {} },
  ...(finishedAgo === undefined ? {} : { lastState: { terminated: { finishedAt: iso(finishedAgo) } } }),
});
const forPod = async (items: any[], id: string) => {
  const { findings } = await probeK8s(pods(items), defaultK8sConfig(), NOW);
  return findings.filter((f) => f.id === id);
};

// --- Terminating pods --------------------------------------------------------

test('pod Terminating > 5 min → one warn "Terminating >5min" with a force-delete hint', async () => {
  const hits = await forPod(
    [{ metadata: { namespace: 'ns', name: 'p-term', deletionTimestamp: iso(12 * MIN) }, status: { phase: 'Running', containerStatuses: [running('app', 0)] } }],
    'k8s:ns/p-term',
  );
  assert.equal(hits.length, 1, JSON.stringify(hits));
  assert.equal(hits[0].severity, 'warn');
  assert.equal(hits[0].title, 'Terminating >5min (deleted 12min ago — force-delete?)');
  assert.match(hits[0].hint ?? '', /kubectl -n ns delete pod p-term --grace-period=0 --force/);
});

test('pod Terminating 2 min → no finding (normal shutdown)', async () => {
  const hits = await forPod(
    [{ metadata: { namespace: 'ns', name: 'p-bye', deletionTimestamp: iso(2 * MIN) }, status: { phase: 'Running', containerStatuses: [running('app', 0)] } }],
    'k8s:ns/p-bye',
  );
  assert.deepEqual(hits, []);
});

test('pod Terminating > 5 min while CrashLoopBackOff → the Terminating warn only, no crit', async () => {
  const hits = await forPod(
    [
      {
        metadata: { namespace: 'ns', name: 'p-both', deletionTimestamp: iso(9 * MIN) },
        status: { phase: 'Running', containerStatuses: [{ name: 'app', restartCount: 12, state: { waiting: { reason: 'CrashLoopBackOff' } } }] },
      },
    ],
    'k8s:ns/p-both',
  );
  assert.equal(hits.length, 1, JSON.stringify(hits));
  assert.equal(hits[0].severity, 'warn');
  assert.match(hits[0].title, /^Terminating >5min/);
});

// --- restart rate context -----------------------------------------------------

test('7 restarts over 18d, last termination 47min ago → not a finding (0.4/d is benign)', async () => {
  const hits = await forPod(
    [{ metadata: { namespace: 'ns', name: 'p-old' }, status: { phase: 'Running', startTime: iso(18 * D), containerStatuses: [running('app', 7, 47 * MIN)] } }],
    'k8s:ns/p-old',
  );
  assert.deepEqual(hits, []);
});

test('30 restarts over 18d, last 47min ago → warn with rate in the title', async () => {
  const hits = await forPod(
    [{ metadata: { namespace: 'ns', name: 'p-churn' }, status: { phase: 'Running', startTime: iso(18 * D), containerStatuses: [running('app', 30, 47 * MIN)] } }],
    'k8s:ns/p-churn',
  );
  assert.equal(hits.length, 1, JSON.stringify(hits));
  assert.equal(hits[0].severity, 'warn');
  assert.equal(hits[0].title, '30 restarts over 18d (1.7/d), last 47min ago');
  assert.match(hits[0].hint ?? '', /kubectl -n ns logs p-churn -c app --previous \| squirt/);
});

test('5 restarts on a 2h-old pod, last 10min ago → warn (young pod churning)', async () => {
  const hits = await forPod(
    [{ metadata: { namespace: 'ns', name: 'p-young' }, status: { phase: 'Running', startTime: iso(2 * H), containerStatuses: [running('app', 5, 10 * MIN)] } }],
    'k8s:ns/p-young',
  );
  assert.equal(hits.length, 1, JSON.stringify(hits));
  assert.equal(hits[0].title, '5 restarts over 2h (60/d), last 10min ago');
});

test('6 restarts on a 3h-old pod with no termination record → warn without the "last … ago" tail', async () => {
  const hits = await forPod(
    [{ metadata: { namespace: 'ns', name: 'p-nolast' }, status: { phase: 'Running', startTime: iso(3 * H), containerStatuses: [running('app', 6)] } }],
    'k8s:ns/p-nolast',
  );
  assert.equal(hits.length, 1, JSON.stringify(hits));
  assert.equal(hits[0].title, '6 restarts over 3h (48/d)');
});

test('pod with neither startTime nor creationTimestamp → age unknown, still reported', async () => {
  const hits = await forPod(
    [{ metadata: { namespace: 'ns', name: 'p-noage' }, status: { phase: 'Running', containerStatuses: [running('app', 5, 10 * MIN)] } }],
    'k8s:ns/p-noage',
  );
  assert.equal(hits.length, 1, JSON.stringify(hits));
  assert.equal(hits[0].title, '5 restarts (age unknown), last 10min ago');
});

test('broken fixture: CrashLoopBackOff title carries the same restart phrase (age from creationTimestamp)', async () => {
  const dir = fileURLToPath(new URL('../../test/fixtures/broken', import.meta.url));
  const now = Date.parse(JSON.parse(readFileSync(join(dir, 'meta.json'), 'utf8')).now);
  const { findings } = await probeK8s(fixtureKubectl(dir), defaultK8sConfig(), now);
  const f = findings.find((x) => x.id === 'k8s:assistant/assistant-mcp-7f9b6c-x2n4');
  assert.ok(f, 'crashloop pod finding missing');
  assert.equal(f.severity, 'crit');
  assert.equal(f.title, 'CrashLoopBackOff (mcp) — 7 restarts over 6d (1.1/d)');
});
