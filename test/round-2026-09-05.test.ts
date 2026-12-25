// Acceptance tests for plans/2026-09-05-problems-filter-and-redact.md — failing at authoring time by design.
// Do not edit these while executing the plan; the plan is done when they pass unmodified.
// Forward-compat shims (`as unknown as`, template-literal import) keep the test build green until
// the modules/exports exist — each test then fails at runtime with a clear message, not a tsc error.
import { test } from 'node:test';
import assert from 'node:assert/strict';
import { mkdtempSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { fileURLToPath } from 'node:url';
import * as findingsMod from '../src/findings.js';
import type { Finding, Config } from '../src/types.js';

type Sev = 'crit' | 'warn' | 'ok';
const filterBySeverity = (findingsMod as unknown as { filterBySeverity: (f: Finding[], min: Sev) => Finding[] }).filterBySeverity;
const redactMod = () => import(`${'../src/redact.js'}`) as Promise<{
  loadVocab: (p: string) => unknown;
  redactString: (s: string, v: unknown) => string;
  unknownNames: (c: Config, v: unknown) => string[];
  defaultVocabPath: () => string;
}>;

const FIXTURES = fileURLToPath(new URL('../../test/fixtures/broken', import.meta.url));
const f = (id: string, severity: Sev): Finding => ({ id, scope: 'k8s', severity, title: id });
const MIXED = [f('k8s:a/x', 'crit'), f('k8s:a/y', 'warn'), f('k8s:a/z', 'ok'), f('k8s:b/z', 'ok')];

async function runCli(args: string[], env: Record<string, string> = {}): Promise<{ code: number; out: string; err: string }> {
  const { main } = await import('../src/cli.js');
  const base = mkdtempSync(join(tmpdir(), 'pulse-r0905-'));
  const saved = { home: process.env.PULSE_HOME, redact: process.env.PULSE_REDACT, log: console.log, error: console.error };
  const out: string[] = [];
  const err: string[] = [];
  console.log = (...a: unknown[]) => { out.push(a.join(' ')); };
  console.error = (...a: unknown[]) => { err.push(a.join(' ')); };
  process.env.PULSE_HOME = base;
  delete process.env.PULSE_REDACT;
  for (const [k, v] of Object.entries(env)) process.env[k] = v;
  try {
    const code = await main(['--fixtures', FIXTURES, ...args]);
    return { code, out: out.join('\n'), err: err.join('\n') };
  } finally {
    console.log = saved.log;
    console.error = saved.error;
    if (saved.home === undefined) delete process.env.PULSE_HOME; else process.env.PULSE_HOME = saved.home;
    if (saved.redact === undefined) delete process.env.PULSE_REDACT; else process.env.PULSE_REDACT = saved.redact;
  }
}

// ── --problems / --severity ──────────────────────────────────────────

test('filterBySeverity keeps findings at or above the threshold, order preserved', () => {
  assert.deepEqual(filterBySeverity(MIXED, 'warn').map((x) => x.id), ['k8s:a/x', 'k8s:a/y']);
  assert.deepEqual(filterBySeverity(MIXED, 'crit').map((x) => x.id), ['k8s:a/x']);
  assert.deepEqual(filterBySeverity(MIXED, 'ok'), MIXED);
});

test('--problems --json: no ok rows, summary keeps the full denominator, filter is declared', async () => {
  const full = JSON.parse((await runCli(['--json'])).out);
  const r = await runCli(['--problems', '--json']);
  const j = JSON.parse(r.out);
  assert.ok(j.findings.every((x: Finding) => x.severity !== 'ok'));
  assert.equal(j.summary.total, full.summary.total);
  assert.deepEqual(j.filter, { severity: 'warn', shown: j.findings.length, total: full.summary.total });
  assert.equal(r.code, 1); // exit code comes from the unfiltered set
});

test('--severity crit text: header names shown/total; --severity ok + --problems is a usage error', async () => {
  const r = await runCli(['--severity', 'crit']);
  const header = r.out.split('\n')[0];
  assert.match(header, /^pulse — .* · 6\/6 shown \(≥ crit\) · \d+ms$/);
  const bad = await runCli(['--problems', '--severity', 'ok']);
  assert.equal(bad.code, 2);
  assert.equal(bad.out, '');
  const bogus = await runCli(['--severity', 'bogus']);
  assert.equal(bogus.code, 2);
});

// ── --redact ─────────────────────────────────────────────────────────

const VOCAB = {
  names: { assistant: 'svc-a', commerce: 'svc-b', crawler: 'svc-c' },
  domains: { 'shop.example': 'site-1.example' },
  addrs: { '203.0.113.10': '192.0.2.10' },
  identity: ['Jane Doe', 'jane@mail.example', '/Users/u'],
  keep: ['default', 'kube-system'],
};
function vocabFile(v: unknown): string {
  const dir = mkdtempSync(join(tmpdir(), 'pulse-vocab-'));
  const p = join(dir, 'redact.json');
  writeFileSync(p, JSON.stringify(v));
  return p;
}

test('redactString: names at word boundaries, domains, addrs, identity placeholders; keep untouched', async () => {
  const { loadVocab, redactString } = await redactMod();
  const v = loadVocab(vocabFile(VOCAB));
  assert.equal(redactString('k8s:assistant/assistant-mcp', v), 'k8s:svc-a/svc-a-mcp');
  assert.equal(redactString('cron:commerce/storefront', v), 'cron:svc-b/storefront');
  assert.equal(redactString('site:https://shop.example/health 203.0.113.10', v), 'site:https://site-1.example/health 192.0.2.10');
  assert.equal(redactString('owner Jane Doe <jane@mail.example> at /Users/u/.config', v), 'owner <name> <<email>> at ~/.config');
  assert.equal(redactString('ns default in kube-system; assistantship', v), 'ns default in kube-system; assistantship');
});

test('loadVocab fails closed: missing, empty, invalid JSON, and no rewrite entries all throw naming the path', async () => {
  const { loadVocab } = await redactMod();
  const missing = join(mkdtempSync(join(tmpdir(), 'pulse-vocab-')), 'nope.json');
  assert.throws(() => loadVocab(missing), new RegExp(missing.replace(/[.*+?^${}()|[\]\\]/g, '\\$&')));
  assert.throws(() => loadVocab(vocabFile({})), /no names\/domains\/addrs\/identity entries/);
  const empty = vocabFile(''); writeFileSync(empty, '');
  assert.throws(() => loadVocab(empty), /empty/);
  const broken = vocabFile(''); writeFileSync(broken, '{not json');
  assert.throws(() => loadVocab(broken), /invalid JSON/);
});

test('unknownNames: every config-derived name must be in names/domains/addrs keys or keep[]', async () => {
  const { loadVocab, unknownNames } = await redactMod();
  const v = loadVocab(vocabFile(VOCAB));
  const cfg = {
    path: '/Users/u/.config/pulse/config.json',
    k8s: { context: 'default', ignoreNamespaces: [], scaledToZeroOk: ['assistant/worker'], cronjobs: { override: { 'crawler/nightly': { suspendedOk: true }, 'trader/*': {} } } },
    sites: [{ url: 'https://shop.example' }, { url: 'https://api.other.example/health' }],
    hosts: [{ name: 'box1', ssh: 'box1' }],
    budgets: {},
  } as unknown as Config;
  assert.deepEqual(unknownNames(cfg, v).sort(), ['api.other.example', 'box1', 'other.example', 'trader']);
});

test('--redact --json over the broken fixture: no vocab term survives, keys intact, one probe:redact warn when a name is uncovered', async () => {
  const covered = vocabFile({ ...VOCAB, keep: ['default'] });
  const r = await runCli(['--redact', '--json'], { PULSE_REDACT: covered });
  assert.equal(r.code, 1, r.err);
  const j = JSON.parse(r.out);
  assert.ok(Array.isArray(j.findings) && j.summary && typeof j.summary.total === 'number');
  assert.doesNotMatch(r.out, /assistant|commerce|crawler/);
  assert.match(r.out, /svc-a/);
  assert.ok(!j.findings.some((x: Finding) => x.id.startsWith('probe:redact')), 'all config names are covered → no redact warning');
  const uncovered = vocabFile({ ...VOCAB, keep: [] }); // fixture config names k8s.context "default", now uncovered
  const u = await runCli(['--redact', '--json'], { PULSE_REDACT: uncovered });
  const uj = JSON.parse(u.out);
  const warn = uj.findings.filter((x: Finding) => x.id.startsWith('probe:redact'));
  assert.equal(warn.length, 1);
  assert.equal(warn[0].severity, 'warn');
  assert.doesNotMatch(warn[0].title + (warn[0].hint ?? ''), /\bdefault\b/); // stdout never names the uncovered term
  assert.match(u.err, /default/); // stderr does, for the operator
});

test('--redact with no vocab file exits 2 with the expected path on stderr and nothing on stdout', async () => {
  const missing = join(mkdtempSync(join(tmpdir(), 'pulse-vocab-')), 'redact.json');
  const r = await runCli(['--redact'], { PULSE_REDACT: missing });
  assert.equal(r.code, 2);
  assert.equal(r.out, '');
  assert.ok(r.err.includes(missing), r.err);
});

test('examples/redact.json is a FAKE vocab that loads, and README names the never-commit rule', async () => {
  const { loadVocab } = await redactMod();
  const { readFileSync } = await import('node:fs');
  const example = fileURLToPath(new URL('../../examples/redact.json', import.meta.url));
  const v = loadVocab(example) as { names: Record<string, string>; keep: string[] };
  assert.ok(Object.keys(v.names).length >= 2 && v.keep.includes('kube-system'));
  assert.doesNotMatch(readFileSync(example, 'utf8'), /\/Users\/(?!u\b|jane\b)[a-z]{2,}|@gmail\.com/i);
  const readme = readFileSync(fileURLToPath(new URL('../../README.md', import.meta.url)), 'utf8');
  assert.match(readme, /--redact/);
  assert.match(readme, /never commit/i);
});
