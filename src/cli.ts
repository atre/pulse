import { existsSync, readFileSync } from 'node:fs';
import { join } from 'node:path';
import { defaultK8sConfig, loadConfig } from './config.js';
import { cmdInit } from './init.js';
import { probeK8s, type K8sStats } from './probe/k8s.js';
import { evaluateHost, probeHosts, type HostResult } from './probe/hosts.js';
import { evaluateArtifact, probeArtifacts, type ArtifactRaw } from './probe/artifacts.js';
import { evaluateDomains, parseWhois, probeDomains, siteDomains, type WhoisEntry } from './probe/domains.js';
import { fixtureKubectl, realKubectl } from './probe/kubectl.js';
import { evaluateDisks, parsePromResponse, probeProm, type PromSample } from './probe/prom.js';
import { evaluateSite, probeSites } from './probe/sites.js';
import { renderJson, renderMd, renderText, type RenderMeta } from './render.js';
import { filterBySeverity } from './findings.js';
import { defaultVocabPath, loadVocab, redactString, unknownNames, type Vocab } from './redact.js';
import { applySince, defaultBase, diffFindings, readSnap, writeLastBrief, writeSnap } from './snap.js';
import { pkgVersion } from './util.js';
import type { Config, Finding, Severity, SiteResult } from './types.js';

const HELP = `pulse — runtime radar (k3s · cronjobs · nodes · sites · TLS · disks · backups · domains)

usage
  pulse                       one digest: red first, then warnings, green folded
  pulse --brief               hook mode: red/warn only (≤ 12 lines) or one green summary line, exit 1 when red
  pulse --json | --md         machine / markdown output
  pulse --all                 also list green items individually
  pulse --only <scope|substr> filter findings (k8s, cron, node, pvc, site, artifact, domain, or id substring)
  pulse --tokens N            hard output budget (trims warns first, never a crit)
  pulse --fixtures <dir>      run every probe from recorded JSON (no network/kubectl)
  pulse --config <file>       default ~/.config/pulse/config.json (see examples/config.json)
  pulse --context <ctx>       kubectl context override
  --problems            only warn+crit findings (header keeps the full count)
  --severity <lvl>      only findings at or above crit|warn|ok
  --redact              rewrite output through ~/.config/fleet/redact.json (fails closed)
  --redact-config <p>   vocab path (also PULSE_REDACT)
  pulse snap [name]           save current findings as $PULSE_HOME/snaps/<name>.json (default "last")
  pulse diff [name]           live run vs. a saved snap: new / resolved / changed
  pulse init --claude [--global] [--print]   wire the SessionStart hook (pulse --brief)
  -h, --help · -v, --version

env: PULSE_HOME — state dir for snaps + first-seen (default ~/.pulse)
exit code: 1 when anything is crit, 0 otherwise.`;

interface Args {
  config?: string;
  fixtures?: string;
  brief: boolean;
  json: boolean;
  md: boolean;
  all: boolean;
  tokens?: number;
  only?: string;
  context?: string;
  subcommand?: string;
  subArg?: string;
  global: boolean;
  print: boolean;
  severity?: Severity;
  redact: boolean;
  redactConfig?: string;
}

export function parseArgs(argv: string[]): Args | { exit: number; out: string } {
  const a: Args = { brief: false, json: false, md: false, all: false, global: false, print: false, redact: false };
  const usage = (): { exit: number; out: string } => ({ exit: 2, out: `use one of --problems / --severity\n\n${HELP}` });
  for (let i = 0; i < argv.length; i++) {
    const arg = argv[i];
    const next = (): string => {
      if (i + 1 >= argv.length) throw new Error(`${arg} needs a value`);
      return argv[++i];
    };
    if (arg === '-h' || arg === '--help') return { exit: 0, out: HELP };
    else if (arg === '-v' || arg === '--version') return { exit: 0, out: pkgVersion() };
    else if (arg === '--config') a.config = next();
    else if (arg === '--fixtures') a.fixtures = next();
    else if (arg === '--brief') a.brief = true;
    else if (arg === '--json') a.json = true;
    else if (arg === '--md') a.md = true;
    else if (arg === '--all') a.all = true;
    else if (arg === '--tokens') a.tokens = Number(next()) || undefined;
    else if (arg === '--only') a.only = next();
    else if (arg === '--context') a.context = next();
    else if (arg === '--global') a.global = true;
    else if (arg === '--print') a.print = true;
    else if (arg === '--claude') continue; // pulse init --claude — marker flag, no-op
    else if (arg === '--problems') {
      if (a.severity) return usage();
      a.severity = 'warn';
    } else if (arg === '--severity') {
      if (a.severity) return usage();
      const v = next();
      if (v !== 'crit' && v !== 'warn' && v !== 'ok') return { exit: 2, out: `--severity must be crit, warn or ok\n\n${HELP}` };
      a.severity = v;
    } else if (arg === '--redact') a.redact = true;
    else if (arg === '--redact-config') a.redactConfig = next();
    else if (!arg.startsWith('-') && !a.subcommand) a.subcommand = arg;
    else if (!arg.startsWith('-') && a.subcommand && !a.subArg) a.subArg = arg;
    else return { exit: 2, out: `unknown flag ${arg}\n\n${HELP}` };
  }
  return a;
}

export async function main(argv: string[]): Promise<number> {
  let args: Args;
  try {
    const parsed = parseArgs(argv);
    if ('exit' in parsed) {
      if (parsed.exit === 0) console.log(parsed.out);
      else console.error(parsed.out);
      return parsed.exit;
    }
    args = parsed;
  } catch (e) {
    console.error((e as Error).message);
    return 2;
  }

  let vocab: Vocab | undefined;
  let vocabPath = '';
  if (args.redact) {
    vocabPath = args.redactConfig ?? defaultVocabPath();
    try {
      vocab = loadVocab(vocabPath);
    } catch (e) {
      console.error(`pulse: ${e instanceof Error ? e.message : String(e)}`);
      return 2;
    }
  }

  if (args.subcommand === 'init') return cmdInit({ global: args.global, print: args.print });

  if (args.subcommand && args.subcommand !== 'snap' && args.subcommand !== 'diff') {
    console.error(`unknown subcommand ${args.subcommand}\n\n${HELP}`);
    return 2;
  }

  let gathered: { findings: Finding[]; meta: RenderMeta; config: Config };
  try {
    gathered = await gather(args);
  } catch (e) {
    console.error((e as Error).message);
    return 2;
  }
  let { findings } = gathered;
  const { meta, config } = gathered;

  // fixture runs never touch state.json — `since` is wall-clock and would only smear fixture ids into
  // real state — and only write `last` when PULSE_HOME points somewhere explicit: a fixture last.json
  // in the real ~/.pulse made brief show a false `runtime ✗` (2026-08-17).
  if (!args.fixtures) findings = applySince(findings, meta.ts);
  // `diff` reads its baseline BEFORE this run overwrites `last`: read after the write, the default
  // `pulse diff` compared the run with itself and always printed "0 new" (found 2026-12-25).
  const baseline = args.subcommand === 'diff' ? readSnap(args.subArg ?? 'last') : undefined;
  if (!args.fixtures || process.env.PULSE_HOME) writeSnap('last', findings, meta.ts);

  if (args.subcommand === 'snap') {
    const name = args.subArg ?? 'last';
    if (name !== 'last') writeSnap(name, findings, meta.ts);
    console.log(`pulse: wrote ${findings.length} findings to ${join(defaultBase(), 'snaps', `${name}.json`)}`);
    console.log(`run "pulse diff${name === 'last' ? '' : ` ${name}`}" after`);
    return 0;
  }

  if (args.subcommand === 'diff') {
    const name = args.subArg ?? 'last';
    const snap = baseline;
    if (!snap) {
      console.error(`pulse: no snap "${name}" — run "pulse snap${name === 'last' ? '' : ` ${name}`}" first`);
      return 2;
    }
    const d = diffFindings(snap.findings, findings);
    for (const f of d.added) console.log(`+ ${f.severity.padEnd(4)} ${f.id}  ${f.title}`);
    for (const f of d.resolved) console.log(`- resolved ${f.id}  ${f.title}`);
    for (const c of d.changed) console.log(`~ ${c.id}  ${c.from} → ${c.to}  ${c.title}`);
    console.log(`${d.added.length} new · ${d.resolved.length} resolved · ${d.changed.length} changed · ${d.unchanged} unchanged`);
    return d.added.some((f) => f.severity === 'crit') || d.changed.some((c) => c.to === 'crit') ? 1 : 0;
  }

  if (vocab) {
    const unknown = unknownNames(config, vocab);
    if (unknown.length) {
      findings.push({
        id: 'probe:redact',
        scope: 'probe',
        severity: 'warn',
        title: `${unknown.length} config-derived name(s) have no redact entry — output is not safe to share`,
        hint: `add them to ${vocabPath} (names/domains/addrs) or keep[]; names are on stderr`,
      });
      console.error(`pulse --redact: no vocab entry for: ${unknown.join(', ')}`);
    }
  }

  const onlyFiltered = args.only ? findings.filter((f) => f.scope === args.only || f.id.includes(args.only!)) : findings;
  const shown = args.severity ? filterBySeverity(onlyFiltered, args.severity) : onlyFiltered;
  if (args.severity) meta.filter = { severity: args.severity, shown: shown.length, total: findings.length };
  if (args.brief && (!args.fixtures || process.env.PULSE_HOME)) writeLastBrief(meta.ts, meta.elapsedMs, shown, defaultBase());

  let out = args.json
    ? renderJson(shown, meta, findings)
    : args.md
      ? renderMd(shown, meta)
      : renderText(shown, meta, { brief: args.brief, all: args.all, tokens: args.tokens });
  if (vocab) out = redactString(out, vocab);
  if (out) console.log(out);

  return findings.some((f) => f.severity === 'crit') ? 1 : 0;
}

/** Runs every configured probe (real, or from --fixtures) and returns raw findings + render metadata. */
async function gather(args: Args): Promise<{ findings: Finding[]; meta: RenderMeta; config: Config }> {
  const cfg: Config = loadConfig(args.config ?? fixtureConfigPath(args.fixtures));
  // fixture runs must be able to probe even with no config anywhere
  if (args.fixtures && !cfg.k8s) cfg.k8s = defaultK8sConfig();
  if (args.context && cfg.k8s) cfg.k8s.context = args.context;

  const now = fixtureNow(args.fixtures) ?? Date.now();
  const started = Date.now();
  const findings: Finding[] = [];
  let stats: K8sStats | undefined;

  const jobs: Array<Promise<void>> = [];
  if (cfg.k8s) {
    const loader = args.fixtures
      ? fixtureKubectl(args.fixtures)
      : realKubectl({ context: cfg.k8s.context, timeoutS: cfg.budgets.kubectlTimeoutS });
    jobs.push(
      probeK8s(loader, cfg.k8s, now).then((r) => {
        findings.push(...r.findings);
        stats = r.stats;
      }),
    );
  }

  let siteCount = 0;
  if (args.fixtures) {
    // recorded results only — fixture mode never touches the network
    const p = join(args.fixtures, 'sites.json');
    if (existsSync(p)) {
      const recorded: SiteResult[] = JSON.parse(readFileSync(p, 'utf8'));
      const byUrl = new Map(recorded.map((r) => [r.url, r]));
      for (const site of cfg.sites) {
        const r = byUrl.get(site.url);
        if (r) {
          siteCount++;
          findings.push(...evaluateSite(site, r));
        }
      }
    }
  } else if (cfg.sites.length) {
    siteCount = cfg.sites.length;
    jobs.push(probeSites(cfg.sites, cfg.budgets).then((f) => void findings.push(...f)));
  }

  let diskCount = 0;
  const disks = cfg.prometheus?.disks ?? [];
  if (args.fixtures) {
    const p = join(args.fixtures, 'prom.json');
    if (existsSync(p) && disks.length) {
      const raw: Record<string, unknown> = JSON.parse(readFileSync(p, 'utf8'));
      const query = async (expr: string): Promise<PromSample[]> => parsePromResponse(raw[expr]);
      diskCount = disks.length;
      jobs.push(evaluateDisks(disks, cfg.prometheus?.warnPctDefault, query).then((f) => void findings.push(...f)));
    }
  } else if (disks.length) {
    diskCount = disks.length;
    jobs.push(probeProm(cfg.prometheus!, cfg.budgets).then((f) => void findings.push(...f)));
  }

  let hostCount = 0;
  if (args.fixtures) {
    const p = join(args.fixtures, 'hosts.json');
    if (existsSync(p) && cfg.hosts.length) {
      const recorded: Array<{ name: string } & HostResult> = JSON.parse(readFileSync(p, 'utf8'));
      const byName = new Map(recorded.map((r) => [r.name, r]));
      for (const host of cfg.hosts) {
        const r = byName.get(host.name);
        if (r) {
          hostCount++;
          findings.push(...evaluateHost(host, r));
        }
      }
    }
  } else if (cfg.hosts.length) {
    hostCount = cfg.hosts.length;
    jobs.push(probeHosts(cfg.hosts, cfg.budgets).then((f) => void findings.push(...f)));
  }

  let artifactCount = 0;
  if (args.fixtures) {
    const p = join(args.fixtures, 'artifacts.json');
    if (existsSync(p) && cfg.artifacts.length) {
      const recorded: Record<string, ArtifactRaw> = JSON.parse(readFileSync(p, 'utf8'));
      for (const a of cfg.artifacts) {
        const r = recorded[a.name];
        if (r) {
          artifactCount++;
          findings.push(...evaluateArtifact(a, r, now));
        }
      }
    }
  } else if (cfg.artifacts.length) {
    artifactCount = cfg.artifacts.length;
    jobs.push(probeArtifacts(cfg.artifacts, cfg.budgets, now).then((f) => void findings.push(...f)));
  }

  let domainCount = 0;
  if (args.fixtures) {
    // recorded peep output only — fixture mode never spawns peep or touches the whois cache
    const p = join(args.fixtures, 'whois.json');
    if (existsSync(p) && cfg.domains.enabled !== false) {
      const recorded: Record<string, unknown> = JSON.parse(readFileSync(p, 'utf8'));
      const entries = siteDomains(cfg.sites)
        .filter((d) => d in recorded)
        .map((d): [string, WhoisEntry] => [d, parseWhois(JSON.stringify(recorded[d]), now)]);
      domainCount = entries.length;
      findings.push(...evaluateDomains(entries, cfg.domains, now));
    }
  } else if (cfg.sites.length && cfg.domains.enabled !== false) {
    jobs.push(
      probeDomains(cfg.sites, cfg.domains, cfg.budgets, now, { cacheDir: join(defaultBase(), 'whois') }).then((r) => {
        domainCount = r.count;
        findings.push(...r.findings);
      }),
    );
  }

  await Promise.all(jobs);

  const meta: RenderMeta = {
    ts: now,
    elapsedMs: Date.now() - started,
    configPath: cfg.path,
    triedPath: cfg.triedPath,
    ctx: cfg.k8s?.context,
    sections: {
      k8s: Boolean(cfg.k8s),
      sites: siteCount > 0,
      disks: diskCount > 0,
      hosts: hostCount > 0,
      artifacts: artifactCount > 0,
      domains: domainCount > 0,
    },
    stats,
    siteCount,
    diskCount,
    hostCount,
    artifactCount,
    domainCount,
  };
  return { findings, meta, config: cfg };
}

function fixtureConfigPath(fixtures?: string): string | undefined {
  if (!fixtures) return undefined;
  const p = join(fixtures, 'config.json');
  return existsSync(p) ? p : undefined;
}

function fixtureNow(fixtures?: string): number | undefined {
  if (!fixtures) return undefined;
  try {
    const meta = JSON.parse(readFileSync(join(fixtures, 'meta.json'), 'utf8')) as { now?: string };
    const t = Date.parse(meta.now ?? '');
    return Number.isNaN(t) ? undefined : t;
  } catch {
    return undefined;
  }
}
