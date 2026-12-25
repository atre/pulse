import test from 'node:test';
import assert from 'node:assert/strict';
import { existsSync, mkdtempSync, readFileSync, rmSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { fileURLToPath } from 'node:url';
import { parseWhois, probeDomains, registrableDomain, siteDomains, type PeepRunner } from '../src/probe/domains.js';
import { DEFAULT_BUDGETS, DEFAULT_DOMAINS, loadConfig } from '../src/config.js';
import type { SiteConfig } from '../src/types.js';

const NOW = Date.parse('2026-08-16T15:55:21Z');
const HOUR = 3_600_000;
const FX: Record<string, unknown> = JSON.parse(
  readFileSync(fileURLToPath(new URL('../../test/fixtures/whois.json', import.meta.url)), 'utf8'),
);
const site = (url: string, lan = false): SiteConfig => ({ url, expect: { status: [200], tlsDaysMin: 14 }, lan });

/** Runner backed by the recorded peep JSON; `calls` is the spy. */
function recorded(): { run: PeepRunner; calls: string[] } {
  const calls: string[] = [];
  return {
    calls,
    run: async (domain) => {
      calls.push(domain);
      return { stdout: JSON.stringify(FX[domain]) };
    },
  };
}
const tmp = (): string => mkdtempSync(join(tmpdir(), 'pulse-whois-'));

test('registrableDomain / siteDomains: subdomains collapse, LAN sites and IPs are skipped', () => {
  assert.equal(registrableDomain('www.shop.example.com'), 'example.com');
  assert.equal(registrableDomain('shop.example.co.uk'), 'example.co.uk');
  assert.equal(registrableDomain('203.0.113.10'), undefined);
  assert.equal(registrableDomain('localhost'), undefined);
  assert.deepEqual(
    siteDomains([
      site('https://example.com/'),
      site('https://www.example.com/api/ready'),
      site('https://staging.example.org/', true),
      site('https://203.0.113.10/'),
      site('https://app.example.net/'),
    ]),
    ['example.com', 'example.net'],
  );
});

test('expiresIn 5 → crit domain:example.com "expires in 5d"', async () => {
  const { run } = recorded();
  const { findings, count } = await probeDomains([site('https://example.com/')], DEFAULT_DOMAINS, DEFAULT_BUDGETS, NOW, { run });
  assert.equal(count, 1);
  assert.equal(findings.length, 1);
  assert.equal(findings[0].id, 'domain:example.com');
  assert.equal(findings[0].scope, 'domain');
  assert.equal(findings[0].severity, 'crit');
  assert.equal(findings[0].title, 'expires in 5d');
  assert.ok(findings[0].hint);
});

test('21d → warn, 400d → ok; thresholds are config', async () => {
  const { run } = recorded();
  const sites = [site('https://example.org/'), site('https://example.net/')];
  const a = await probeDomains(sites, DEFAULT_DOMAINS, DEFAULT_BUDGETS, NOW, { run });
  assert.deepEqual(
    a.findings.map((f) => [f.id, f.severity, f.title]),
    [
      ['domain:example.org', 'warn', 'expires in 21d'],
      ['domain:example.net', 'ok', 'expires in 400d'],
    ],
  );
  const b = await probeDomains(sites, { expiryDaysWarn: 10, expiryDaysCrit: 3 }, DEFAULT_BUDGETS, NOW, { run });
  assert.deepEqual(b.findings.map((f) => f.severity), ['ok', 'ok']);
});

test('cached file younger than 24 h → runner not called; older → called again', async () => {
  const dir = tmp();
  try {
    const first = recorded();
    await probeDomains([site('https://example.com/')], DEFAULT_DOMAINS, DEFAULT_BUDGETS, NOW, { run: first.run, cacheDir: dir });
    assert.deepEqual(first.calls, ['example.com']);
    assert.ok(existsSync(join(dir, 'example.com.json')));

    const second = recorded();
    const r = await probeDomains([site('https://example.com/')], DEFAULT_DOMAINS, DEFAULT_BUDGETS, NOW + 23 * HOUR, {
      run: second.run,
      cacheDir: dir,
    });
    assert.deepEqual(second.calls, [], 'runner must not be called inside 24 h');
    assert.equal(r.findings[0].title, 'expires in 4d', 'days are recomputed from the cached expiry date');

    const third = recorded();
    await probeDomains([site('https://example.com/')], DEFAULT_DOMAINS, DEFAULT_BUDGETS, NOW + 25 * HOUR, { run: third.run, cacheDir: dir });
    assert.deepEqual(third.calls, ['example.com']);
  } finally {
    rmSync(dir, { recursive: true, force: true });
  }
});

test('whois null + errors[] (peep exits red) → one probe:whois warn, never a crit; failure is cached for an hour only', async () => {
  const dir = tmp();
  try {
    const a = recorded();
    const sites = [site('https://example.dev/'), site('https://example.net/')];
    const r = await probeDomains(sites, DEFAULT_DOMAINS, DEFAULT_BUDGETS, NOW, { run: a.run, cacheDir: dir });
    assert.deepEqual(
      r.findings.map((f) => [f.id, f.severity]),
      [
        ['domain:example.net', 'ok'],
        ['probe:whois', 'warn'],
      ],
    );
    assert.match(r.findings[1].title, /expiry unknown for 1 domain: example\.dev/);
    assert.equal(parseWhois(JSON.stringify(FX['example.dev']), NOW).error, 'unavailable: RDAP query failed: 403');

    const b = recorded();
    await probeDomains(sites, DEFAULT_DOMAINS, DEFAULT_BUDGETS, NOW + 30 * 60_000, { run: b.run, cacheDir: dir });
    assert.deepEqual(b.calls, []);
    const c = recorded();
    await probeDomains(sites, DEFAULT_DOMAINS, DEFAULT_BUDGETS, NOW + 2 * HOUR, { run: c.run, cacheDir: dir });
    assert.deepEqual(c.calls, ['example.dev']);
  } finally {
    rmSync(dir, { recursive: true, force: true });
  }
});

test('peep missing: silent in auto mode, one probe:peep warn when enabled: true, nothing cached', async () => {
  const dir = tmp();
  try {
    const missing: PeepRunner = async () => ({ missing: true });
    const sites = [site('https://example.com/'), site('https://example.net/')];
    const auto = await probeDomains(sites, DEFAULT_DOMAINS, DEFAULT_BUDGETS, NOW, { run: missing, cacheDir: dir });
    assert.deepEqual(auto, { findings: [], count: 0 });
    const on = await probeDomains(sites, { ...DEFAULT_DOMAINS, enabled: true }, DEFAULT_BUDGETS, NOW, { run: missing, cacheDir: dir });
    assert.deepEqual(
      on.findings.map((f) => [f.id, f.severity]),
      [['probe:peep', 'warn']],
    );
    assert.equal(existsSync(join(dir, 'example.com.json')), false);
  } finally {
    rmSync(dir, { recursive: true, force: true });
  }
});

test('enabled: false → runner never called; runner throwing or printing garbage → warn only', async () => {
  const spy = recorded();
  const off = await probeDomains([site('https://example.com/')], { ...DEFAULT_DOMAINS, enabled: false }, DEFAULT_BUDGETS, NOW, { run: spy.run });
  assert.deepEqual(off, { findings: [], count: 0 });
  assert.deepEqual(spy.calls, []);

  const boom: PeepRunner = async (d) => {
    if (d === 'example.com') throw new Error('timeout');
    return { stdout: 'not json' };
  };
  const r = await probeDomains([site('https://example.com/'), site('https://example.org/')], DEFAULT_DOMAINS, DEFAULT_BUDGETS, NOW, { run: boom });
  assert.deepEqual(
    r.findings.map((f) => [f.id, f.severity]),
    [['probe:whois', 'warn']],
  );
  assert.match(r.findings[0].title, /2 domains: example\.com, example\.org/);
});

test('config: domains defaults and overrides', () => {
  const dir = tmp();
  try {
    const p = join(dir, 'c.json');
    writeFileSync(p, JSON.stringify({ domains: { enabled: false, expiryDaysWarn: 45 } }));
    assert.deepEqual(loadConfig(p).domains, { enabled: false, expiryDaysWarn: 45, expiryDaysCrit: 7 });
    writeFileSync(p, '{}');
    assert.deepEqual(loadConfig(p).domains, { expiryDaysWarn: 30, expiryDaysCrit: 7 });
  } finally {
    rmSync(dir, { recursive: true, force: true });
  }
});
