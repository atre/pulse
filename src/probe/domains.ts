import { execFile } from 'node:child_process';
import { mkdirSync, readFileSync, writeFileSync } from 'node:fs';
import { isIP } from 'node:net';
import { join } from 'node:path';
import type { Budgets, DomainsConfig, Finding, SiteConfig } from '../types.js';
import { pool } from '../util.js';

/** One `peep scan <domain> --only whois -j` call. `missing` = peep is not on PATH. */
export interface PeepResult {
  stdout?: string;
  error?: string;
  missing?: boolean;
}
export type PeepRunner = (domain: string, budgets: Budgets) => Promise<PeepResult>;

/** What is kept per domain, in memory and in `<cacheDir>/<domain>.json`. */
export interface WhoisEntry {
  ts: number;
  expiryDate?: string;
  expiresIn?: number;
  error?: string;
}

export interface DomainsOpts {
  run?: PeepRunner;
  /** `$PULSE_HOME/whois`; undefined → no cache read or write (fixture runs). */
  cacheDir?: string;
}

const DAY = 86_400_000;
export const WHOIS_CACHE_MS = DAY;
/** A failed lookup is retried sooner — an offline hour must not hide expiry for a day. */
export const WHOIS_FAIL_CACHE_MS = DAY / 24;
// second-level labels that are registry suffixes under a two-letter TLD (`shop.co.uk` → `shop.co.uk`)
const SECOND_LEVEL = new Set(['co', 'com', 'org', 'net', 'ac', 'gov', 'edu']);

/** `www.shop.example.com` → `example.com`; IPs and single-label hosts → undefined. No public-suffix list on purpose. */
export function registrableDomain(host: string): string | undefined {
  const h = host.toLowerCase().replace(/\.$/, '');
  if (!h || isIP(h) || h.startsWith('[')) return undefined;
  const labels = h.split('.');
  if (labels.length < 2) return undefined;
  const tld = labels[labels.length - 1];
  const n = labels.length >= 3 && tld.length === 2 && SECOND_LEVEL.has(labels[labels.length - 2]) ? 3 : 2;
  return labels.slice(-n).join('.');
}

/** Unique registrable domains of the non-LAN sites, in config order. */
export function siteDomains(sites: SiteConfig[]): string[] {
  const out = new Set<string>();
  for (const s of sites) {
    if (s.lan) continue;
    try {
      const d = registrableDomain(new URL(s.url).hostname);
      if (d) out.add(d);
    } catch {
      // not a URL — the sites probe reports it
    }
  }
  return [...out];
}

/** Tolerant read of peep's scan JSON: only `whois.expiresIn` / `whois.expiryDate` and `errors[]` are looked at. */
export function parseWhois(stdout: string, now: number): WhoisEntry {
  let j: any;
  try {
    j = JSON.parse(stdout);
  } catch {
    return { ts: now, error: 'peep printed no JSON' };
  }
  const w = j?.whois;
  const expiresIn = typeof w?.expiresIn === 'number' ? w.expiresIn : undefined;
  const expiryDate = typeof w?.expiryDate === 'string' && !Number.isNaN(Date.parse(w.expiryDate)) ? w.expiryDate : undefined;
  if (expiresIn === undefined && expiryDate === undefined) {
    const err = Array.isArray(j?.errors) ? j.errors.find((e: any) => e?.scanner === 'whois')?.error : undefined;
    return { ts: now, error: typeof err === 'string' ? err.split('\n')[0] : 'no expiry in whois' };
  }
  return { ts: now, expiryDate, expiresIn };
}

export function daysLeft(e: WhoisEntry, now: number): number | undefined {
  if (e.expiryDate) return Math.floor((Date.parse(e.expiryDate) - now) / DAY);
  if (e.expiresIn !== undefined) return e.expiresIn - Math.floor((now - e.ts) / DAY);
  return undefined;
}

/** Severity rules for the looked-up domains — pure, fixture-testable. Lookup failures fold into one `probe:whois` warn. */
export function evaluateDomains(entries: Array<[string, WhoisEntry]>, cfg: DomainsConfig, now: number): Finding[] {
  const findings: Finding[] = [];
  const unknown: string[] = [];
  for (const [domain, e] of entries) {
    const d = daysLeft(e, now);
    if (d === undefined) {
      unknown.push(domain);
      continue;
    }
    const id = `domain:${domain}`;
    const hint = `renew at the registrar — peep scan ${domain} --only whois`;
    if (d < 0) findings.push({ id, scope: 'domain', severity: 'crit', title: `expired ${-d}d ago`, hint });
    else if (d < cfg.expiryDaysCrit) findings.push({ id, scope: 'domain', severity: 'crit', title: `expires in ${d}d`, hint });
    else if (d < cfg.expiryDaysWarn) findings.push({ id, scope: 'domain', severity: 'warn', title: `expires in ${d}d`, hint });
    else findings.push({ id, scope: 'domain', severity: 'ok', title: `expires in ${d}d` });
  }
  if (unknown.length) {
    findings.push({
      id: 'probe:whois',
      scope: 'probe',
      severity: 'warn',
      title: `expiry unknown for ${unknown.length} domain${unknown.length === 1 ? '' : 's'}: ${unknown.join(', ')}`,
      hint: `peep scan ${unknown[0]} --only whois`,
    });
  }
  return findings;
}

/**
 * Domain expiry via peep's whois scanner, at most one lookup per domain per 24 h (failed lookups: per hour),
 * cached on disk so a session-start hook never waits on WHOIS twice a day.
 */
export async function probeDomains(
  sites: SiteConfig[],
  cfg: DomainsConfig,
  budgets: Budgets,
  now: number,
  opts: DomainsOpts = {},
): Promise<{ findings: Finding[]; count: number }> {
  if (cfg.enabled === false) return { findings: [], count: 0 };
  const run = opts.run ?? realPeep;
  const domains = siteDomains(sites);
  const entries = new Map<string, WhoisEntry>();
  const todo: string[] = [];
  for (const d of domains) {
    const cached = opts.cacheDir ? readCache(opts.cacheDir, d) : undefined;
    const ttl = cached?.error !== undefined ? WHOIS_FAIL_CACHE_MS : WHOIS_CACHE_MS;
    if (cached && now >= cached.ts && now - cached.ts < ttl) entries.set(d, cached);
    else todo.push(d);
  }

  let missing = false;
  await pool(todo, budgets.concurrency, async (d) => {
    let r: PeepResult;
    try {
      r = await run(d, budgets);
    } catch (e) {
      r = { error: e instanceof Error ? e.message : String(e) };
    }
    if (r.missing) {
      missing = true;
      return;
    }
    const entry: WhoisEntry =
      r.stdout === undefined ? { ts: now, error: (r.error ?? 'peep failed').split('\n')[0] } : parseWhois(r.stdout, now);
    entries.set(d, entry);
    if (opts.cacheDir) writeCache(opts.cacheDir, d, entry);
  });

  const findings = evaluateDomains(
    domains.filter((d) => entries.has(d)).map((d) => [d, entries.get(d)!]),
    cfg,
    now,
  );
  // auto mode stays silent without peep; an explicit `enabled: true` asks for the nag
  if (missing && cfg.enabled === true) {
    findings.push({
      id: 'probe:peep',
      scope: 'probe',
      severity: 'warn',
      title: 'peep unavailable — domain expiry not checked',
      hint: 'install peep, or set domains.enabled to false',
    });
  }
  return { findings, count: domains.filter((d) => entries.has(d)).length };
}

function cacheFile(dir: string, domain: string): string {
  return join(dir, `${domain.replace(/[^a-z0-9.-]/g, '_')}.json`);
}

function readCache(dir: string, domain: string): WhoisEntry | undefined {
  try {
    const e = JSON.parse(readFileSync(cacheFile(dir, domain), 'utf8')) as WhoisEntry;
    return typeof e?.ts === 'number' ? e : undefined;
  } catch {
    return undefined;
  }
}

function writeCache(dir: string, domain: string, e: WhoisEntry): void {
  try {
    mkdirSync(dir, { recursive: true });
    writeFileSync(cacheFile(dir, domain), `${JSON.stringify(e)}\n`);
  } catch {
    // an unwritable cache only costs the next run a lookup
  }
}

/** peep exits 1 when its own findings are red (a failed whois scanner is one) — stdout still carries the JSON. */
export const realPeep: PeepRunner = (domain, budgets) =>
  new Promise((resolve) => {
    execFile(
      'peep',
      ['scan', domain, '--only', 'whois', '-j'],
      { timeout: budgets.siteTimeoutMs, maxBuffer: 4 * 1024 * 1024 },
      (err, stdout, stderr) => {
        if (err && (err as NodeJS.ErrnoException).code === 'ENOENT') resolve({ missing: true });
        else if (stdout.trim().startsWith('{')) resolve({ stdout });
        else resolve({ error: err?.killed ? 'timeout' : (stderr || err?.message || 'no output').split('\n')[0].trim() });
      },
    );
  });
