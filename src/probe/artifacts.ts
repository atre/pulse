import { execFile } from 'node:child_process';
import { readdirSync, statSync } from 'node:fs';
import { basename, dirname, join } from 'node:path';
import type { ArtifactConfig, ArtifactKind, Budgets, Finding } from '../types.js';
import { fmtDur, pool } from '../util.js';

/** Raw lister output for one artifact store — fixtures are exactly this. */
export interface ArtifactRaw {
  stdout?: string;
  error?: string;
}
export type ArtifactLister = (a: ArtifactConfig, budgets: Budgets) => Promise<ArtifactRaw>;

export interface NewestObject {
  name: string;
  mtimeMs: number;
  size: number;
}

const HOUR = 3_600_000;

export async function probeArtifacts(
  artifacts: ArtifactConfig[],
  budgets: Budgets,
  now: number,
  lister: ArtifactLister = realLister,
): Promise<Finding[]> {
  const raws = await pool(artifacts, budgets.concurrency, async (a): Promise<ArtifactRaw> => {
    try {
      return await lister(a, budgets);
    } catch (e) {
      return { error: firstLine(e instanceof Error ? e.message : String(e)) };
    }
  });
  return artifacts.flatMap((a, i) => evaluateArtifact(a, raws[i], now));
}

/** Severity rules for one store's raw listing — pure, fixture-testable. */
export function evaluateArtifact(a: ArtifactConfig, raw: ArtifactRaw, now: number): Finding[] {
  const id = `artifact:${a.name}`;
  const hint = listHint(a);
  if (raw.error !== undefined) {
    return [{ id, scope: 'artifact', severity: 'warn', title: `unreachable — ${raw.error}`, hint }];
  }
  const newest = parseNewest(a.kind, raw.stdout ?? '');
  if (!newest) {
    return [{ id, scope: 'artifact', severity: 'crit', title: `nothing found at ${where(a)}`, hint }];
  }
  const ageMs = Math.max(0, now - newest.mtimeMs);
  const age = fmtDur(ageMs);
  if (newest.size < a.minBytes) {
    const title = newest.size === 0 ? `0 bytes — newest ${newest.name}` : `${newest.size} bytes (min ${a.minBytes}) — newest ${newest.name}`;
    return [{ id, scope: 'artifact', severity: 'crit', title, detail: `${age} old`, hint }];
  }
  if (ageMs > a.maxAgeH * HOUR) {
    return [
      {
        id,
        scope: 'artifact',
        severity: 'crit',
        title: `newest ${age} old (max ${a.maxAgeH}h)`,
        detail: `${newest.name}, ${fmtBytes(newest.size)}`,
        hint,
      },
    ];
  }
  return [{ id, scope: 'artifact', severity: 'ok', title: `newest ${age} old, ${fmtBytes(newest.size)} — ${newest.name}` }];
}

/**
 * ssh → first file line of `ls -lt --time-style=+%s` (size, epoch seconds, name);
 * s3 / local → one JSON object `{Key, LastModified, Size}` (the `aws s3api` shape), or `null` when empty.
 */
export function parseNewest(kind: ArtifactKind, stdout: string): NewestObject | undefined {
  if (kind === 'ssh') {
    for (const l of stdout.split(/\r?\n/)) {
      const m = /^[-l]\S*\s+\d+\s+\S+\s+\S+\s+(\d+)\s+(\d{9,})\s+(.+)$/.exec(l.trim());
      if (m) return { name: basename(m[3].replace(/ -> .*$/, '')), mtimeMs: Number(m[2]) * 1000, size: Number(m[1]) };
    }
    return undefined;
  }
  try {
    const o = JSON.parse(stdout) as { Key?: unknown; LastModified?: unknown; Size?: unknown } | null;
    if (!o || typeof o.Key !== 'string') return undefined;
    const mtimeMs = typeof o.LastModified === 'number' ? o.LastModified : Date.parse(String(o.LastModified));
    if (Number.isNaN(mtimeMs)) return undefined;
    return { name: basename(o.Key), mtimeMs, size: typeof o.Size === 'number' ? o.Size : 0 };
  } catch {
    return undefined;
  }
}

export function fmtBytes(n: number): string {
  if (n < 1000) return `${n} bytes`;
  const units = ['kB', 'MB', 'GB', 'TB'];
  let v = n / 1000;
  let u = 0;
  while (v >= 1000 && u < units.length - 1) {
    v /= 1000;
    u++;
  }
  return `${v >= 100 ? Math.round(v) : v.toFixed(1)} ${units[u]}`;
}

/** The remote command for kind `ssh` — newest first, GNU ls; config validation keeps `path` to path/glob characters. */
export function sshListCommand(path: string): string {
  return `ls -lt --time-style=+%s -- ${path} | head -n 5`;
}

function where(a: ArtifactConfig): string {
  if (a.kind === 's3') return `s3://${a.bucket}/${a.prefix ?? ''}`;
  return a.kind === 'ssh' ? `${a.host}:${a.path}` : `${a.path}`;
}

function listHint(a: ArtifactConfig): string {
  if (a.kind === 's3') return `aws s3 ls s3://${a.bucket}/${a.prefix ?? ''} — then check the job that writes it`;
  if (a.kind === 'ssh') return `ssh ${a.host} 'ls -lt ${a.path} | head' — then check the job that writes it`;
  return `ls -lt ${a.path} | head — then check the job that writes it`;
}

function firstLine(s: string): string {
  return s.split('\n')[0].trim() || 'failed';
}

export const realLister: ArtifactLister = (a, budgets) => {
  if (a.kind === 'local') return Promise.resolve(listLocal(a.path ?? ''));
  const timeout = (budgets.sshTimeoutS + 2) * 1000;
  const [cmd, args] =
    a.kind === 'ssh'
      ? ['ssh', ['-o', 'BatchMode=yes', '-o', `ConnectTimeout=${budgets.sshTimeoutS}`, a.host ?? '', sshListCommand(a.path ?? '')]]
      : [
          'aws',
          [
            's3api',
            'list-objects-v2',
            '--bucket',
            a.bucket ?? '',
            ...(a.prefix ? ['--prefix', a.prefix] : []),
            '--query',
            'sort_by(Contents,&LastModified)[-1]',
            '--output',
            'json',
          ],
        ];
  return new Promise((resolve) => {
    execFile(cmd as string, args as string[], { timeout, maxBuffer: 1024 * 1024 }, (err, stdout, stderr) => {
      // `ls` on a missing path still exits 0 through the pipe: empty stdout + stderr is "nothing found", not unreachable
      if (err) resolve({ error: firstLine(stderr || err.message) });
      else resolve({ stdout });
    });
  });
};

/** Local store: a file, a directory (its files) or `dir/<glob>` — emitted in the s3 JSON shape. */
export function listLocal(path: string): ArtifactRaw {
  try {
    const base = basename(path);
    let files: string[];
    if (/[*?]/.test(base)) {
      const re = new RegExp(`^${base.replace(/[.+^${}()|[\]\\]/g, '\\$&').replace(/\*/g, '.*').replace(/\?/g, '.')}$`);
      files = readdirSync(dirname(path))
        .filter((n) => re.test(n))
        .map((n) => join(dirname(path), n));
    } else if (statSync(path).isDirectory()) {
      files = readdirSync(path).map((n) => join(path, n));
    } else {
      files = [path];
    }
    let newest: NewestObject | undefined;
    for (const f of files) {
      const st = statSync(f);
      if (!st.isFile()) continue;
      if (!newest || st.mtimeMs > newest.mtimeMs) newest = { name: f, mtimeMs: st.mtimeMs, size: st.size };
    }
    return {
      stdout: JSON.stringify(newest ? { Key: newest.name, LastModified: new Date(newest.mtimeMs).toISOString(), Size: newest.size } : null),
    };
  } catch (e) {
    return { error: firstLine((e as Error).message) };
  }
}
