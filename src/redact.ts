import { readFileSync } from 'node:fs';
import { homedir } from 'node:os';
import { join } from 'node:path';
import { registrableDomain } from './probe/domains.js';
import type { Config } from './types.js';

export interface Vocab {
  names: Record<string, string>;
  domains: Record<string, string>;
  addrs: Record<string, string>;
  identity: string[];
  keep: string[];
}

export function defaultVocabPath(): string {
  return process.env.PULSE_REDACT || join(homedir(), '.config', 'fleet', 'redact.json');
}

function escapeRegExp(s: string): string {
  return s.replace(/[.*+?^${}()|[\]\\]/g, '\\$&');
}

const byLen = (o: Record<string, string>): string[] => Object.keys(o).sort((a, b) => b.length - a.length);

/**
 * Missing/empty/unparseable/non-object/zero-entry vocab all throw naming `path` — `--redact`
 * fails closed rather than falling back to unredacted output.
 */
export function loadVocab(path: string): Vocab {
  let raw: string;
  try {
    raw = readFileSync(path, 'utf8');
  } catch (e) {
    if ((e as NodeJS.ErrnoException).code === 'ENOENT') throw new Error(`redact vocab ${path}: missing`);
    throw e;
  }
  if (raw.trim() === '') throw new Error(`redact vocab ${path}: empty`);
  let json: unknown;
  try {
    json = JSON.parse(raw);
  } catch {
    throw new Error(`redact vocab ${path}: invalid JSON`);
  }
  if (typeof json !== 'object' || json === null || Array.isArray(json)) throw new Error(`redact vocab ${path}: not an object`);
  const j = json as Record<string, unknown>;
  const rec = (v: unknown): Record<string, string> =>
    v && typeof v === 'object' && !Array.isArray(v) ? (v as Record<string, string>) : {};
  const arr = (v: unknown): string[] => (Array.isArray(v) ? v.filter((x): x is string => typeof x === 'string') : []);

  const names = rec(j.names);
  const domains = rec(j.domains);
  const addrs = rec(j.addrs);
  const identity = arr(j.identity);
  const keep = arr(j.keep);

  if (Object.keys(names).length + Object.keys(domains).length + Object.keys(addrs).length + identity.length === 0) {
    throw new Error(`redact vocab ${path}: no names/domains/addrs/identity entries`);
  }
  return { names, domains, addrs, identity, keep };
}

/** Rewrites `s` through `v`: domains → addrs → names (word-boundary) → identity (shape-based placeholder). */
export function redactString(s: string, v: Vocab): string {
  let out = s;
  for (const k of byLen(v.domains)) out = out.split(k).join(v.domains[k]);
  for (const k of byLen(v.addrs)) out = out.split(k).join(v.addrs[k]);
  for (const k of byLen(v.names)) {
    const re = new RegExp(`(?<![A-Za-z0-9_])${escapeRegExp(k)}(?![A-Za-z0-9_])`, 'g');
    out = out.replace(re, v.names[k]);
  }
  for (const entry of v.identity) {
    if (entry.includes('@')) out = out.split(entry).join('<email>');
    else if (entry.startsWith('/')) out = out.split(entry).join('~');
    else out = out.split(entry).join('<name>');
  }
  return out;
}

/** Every name pulse's own config implies — hostnames, host/ssh names, container names, k8s context, cronjob/scaledToZeroOk namespace prefixes, Prometheus instances. Deduplicated. */
export function configNames(c: Config): string[] {
  const names: string[] = [];
  const push = (n?: string | null): void => {
    if (n) names.push(n);
  };
  const domainsOn = c.domains?.enabled !== false;
  for (const s of c.sites ?? []) {
    try {
      const host = new URL(s.url).hostname;
      push(host);
      // the domain probe emits `domain:<registrable>` for non-LAN sites: a vocab that only knows the
      // full hostname would let that id through unredacted and unwarned
      if (domainsOn && !s.lan) push(registrableDomain(host));
    } catch {
      push(s.url);
    }
  }
  for (const h of c.hosts ?? []) {
    push(h.name);
    push(h.ssh);
    for (const cn of h.containers ?? []) push(cn);
  }
  if (c.k8s) {
    push(c.k8s.context);
    for (const key of Object.keys(c.k8s.cronjobs?.override ?? {})) push(key.split('/')[0]);
    for (const entry of c.k8s.scaledToZeroOk ?? []) push(entry.split('/')[0]);
  }
  for (const d of c.prometheus?.disks ?? []) push(d.instance);
  for (const a of c.artifacts ?? []) {
    push(a.name);
    push(a.host);
    push(a.path);
    push(a.bucket);
    push(a.prefix);
  }
  return [...new Set(names.filter((n) => n !== ''))];
}

/** Config-derived names with no rewrite entry in `v` — the "silent lag" the redact warning exists to catch. */
export function unknownNames(c: Config, v: Vocab): string[] {
  return configNames(c).filter((n) => !(n in v.names) && !(n in v.domains) && !(n in v.addrs) && !v.keep.includes(n));
}
