#!/usr/bin/env bun
import { lstat, readdir, readFile, realpath, rm, stat } from "node:fs/promises";
import { basename, dirname, relative, join } from "node:path";
import { parseArgs } from "node:util";

const roots = [["/Volumes/Code", "/Volumes/Code"], ["/Volumes/Archive", "/Volumes/Archive/Code"]];
const names = new Set(["node_modules", ".venv", ".next", "target"]);
const excluded = new Set([".git", ".cache", ".caches", ".pnpm-store", ".migration-recovery",
  ".pilot-tests", "Caches", ".svelte-kit", ".turbo", "__pycache__"]);
const locks = ["bun.lock", "bun.lockb", "pnpm-lock.yaml", "package-lock.json",
  "npm-shrinkwrap.json", "yarn.lock"];
const { values } = parseArgs({
  options: {
    "dry-run": { type: "boolean" },
    apply: { type: "boolean" },
    only: { type: "string", multiple: true },
    days: { type: "string", default: "14" },
    workers: { type: "string", default: "8" },
    json: { type: "boolean" },
    help: { type: "boolean", short: "h" },
  },
});
if (values.help) {
  console.log("Usage: storage.ts [--dry-run | --apply] [--only PATH ...] [--days 14] [--workers 8] [--json]");
  process.exit(0);
}
if ((values.apply && values["dry-run"]) || (values.only && !values.apply)) {
  console.error("Use either --dry-run or --apply. --only requires --apply.");
  process.exit(2);
}
const days = Number(values.days);
const workers = Number(values.workers);
if (![days, workers].every(value => Number.isSafeInteger(value) && value > 0)) {
  console.error("--days and --workers must be positive integers");
  process.exit(2);
}
const cutoff = Date.now() - days * 86_400_000;
const errors: string[] = [];
type Candidate = { path: string; repo: string; device: number };
type Seed = [path: string, device: number];

function errorCode(error: unknown) {
  return (error as NodeJS.ErrnoException | undefined)?.code;
}

async function parallel<T>(items: T[], run: (item: T) => Promise<void>) {
  let index = 0;
  await Promise.all(Array.from({length: Math.min(workers, items.length)}, async () => {
    while (index < items.length) await run(items[index++]);
  }));
}

async function discover(seeds: Seed[]) {
  const rootDevices = new Map<string, { path: string; device: number }>();
  await parallel(seeds, async ([path, device]) => {
    const info = await lstat(path);
    if (info.isDirectory() && info.dev === device) {
      rootDevices.set(await realpath(path), { path, device });
    }
  });
  if (!rootDevices.size) return [];

  // Prune matches so fd only discovers Git markers and artifact roots.
  const pattern = "^(?:[.]git|[.]next|[.]venv|node_modules|target)$";
  const exclusions = [...excluded].filter(name => name !== ".git").flatMap(name => ["--exclude", name]);
  const output = await command(["fd", "--hidden", "--no-ignore", "--case-sensitive", "--absolute-path",
    "--print0", "--prune", "--one-file-system", "--show-errors", "--threads",
    String(workers), ...exclusions, pattern, ...rootDevices.keys()]);
  if (output.status !== 0) throw new Error(output.stderr || "fd failed");
  if (output.stderr) errors.push(...output.stderr.trimEnd().split("\n"));
  const repos = new Set<string>();
  const artifacts: {path: string; device: number}[] = [];
  await parallel(output.stdout.split("\0").filter(Boolean), async rawPath => {
    const path = rawPath.replace(/\/$/, "");
    try {
      const info = await lstat(path);
      if (basename(path) === ".git") {
        if (info.isDirectory() || info.isFile()) repos.add(dirname(path));
      } else if (info.isDirectory()) artifacts.push({path, device: info.dev});
    } catch (error) {
      errors.push(String(error));
    }
  });
  const candidates: Candidate[] = [];
  for (const {path, device} of artifacts) {
    let repo: string | undefined;
    for (let parent = dirname(path); parent !== "/"; parent = dirname(parent)) {
      if (!repo && repos.has(parent)) repo = parent;
      const seed = rootDevices.get(parent);
      if (!seed) continue;
      if (repo && seed.device === device) {
        candidates.push({
          path: join(seed.path, relative(parent, path)),
          repo: join(seed.path, relative(parent, repo)),
          device,
        });
      }
      break;
    }
  }
  return candidates;
}

async function hasFile(path: string) {
  try {
    return (await stat(path)).isFile();
  } catch (error) {
    if (["ENOENT", "ENOTDIR"].includes(errorCode(error) ?? "")) return false;
    throw error;
  }
}

async function hasMarker(dir: string, markers: string[]) {
  return (await Promise.all(markers.map(marker => hasFile(join(dir, marker))))).some(Boolean);
}

async function evidence(path: string, repo: string) {
  const parent = dirname(path);
  const name = basename(path);
  if (name === ".venv") {
    return await hasFile(join(path, "pyvenv.cfg")) && await hasMarker(parent,
      ["uv.lock", "poetry.lock", "Pipfile.lock", "requirements.txt", "requirements.lock", "pdm.lock"]);
  }
  if (name === "target") return hasFile(join(parent, "Cargo.toml"));
  if (!await hasFile(join(parent, "package.json"))) return false;
  let locked = false;
  for (let ancestor = parent; ; ancestor = dirname(ancestor)) {
    locked ||= await hasMarker(ancestor, locks);
    if (ancestor === repo || ancestor === "/") break;
  }
  if (!locked) return false;
  if (name !== ".next") return true;
  const manifest = JSON.parse(await readFile(join(parent, "package.json"), "utf8"));
  return ["dependencies", "devDependencies", "peerDependencies"]
    .some(field => Object.hasOwn(manifest[field] ?? {}, "next"));
}

const gitEnvironment = Object.fromEntries(
  Object.entries(process.env).filter(([key]) => !key.startsWith("GIT_")));
async function command(args: string[], env = process.env, timeout?: number) {
  const child = Bun.spawn(args, {
    env,
    stdout: "pipe",
    stderr: "pipe",
    signal: timeout === undefined ? undefined : AbortSignal.timeout(timeout),
  });
  const [stdout, stderr, status] = await Promise.all(
    [child.stdout.text(), child.stderr.text(), child.exited]);
  return {stdout, stderr, status};
}

async function measure(path: string, device: number): Promise<[string, number]> {
  let allocated = 0;
  const stack = [path];
  while (stack.length) {
    const current = stack.pop()!;
    const info = await lstat(current);
    if (info.dev !== device || basename(current) === ".git" ||
        !(info.isDirectory() || info.isFile() || info.isSymbolicLink()) ||
        (current === path && !info.isDirectory())) return ["unsafe contents", 0];
    // Scanning can itself change directory atime. Only use atime for files.
    const seen = Math.max(info.mtimeMs, info.ctimeMs, info.isFile() ? info.atimeMs : 0);
    if (seen >= cutoff) return ["recent timestamps", 0];
    allocated += info.blocks * 512;
    if (info.isDirectory()) {
      for (const child of await readdir(current)) stack.push(join(current, child));
    }
  }
  return ["eligible", allocated];
}

async function assess({path, repo, device}: Candidate, busy: Set<string>): Promise<[string, number]> {
  if (busy.has(repo)) return ["open repo", 0];
  if (!await evidence(path, repo)) return ["missing rebuild evidence", 0];
  const local = relative(repo, path);
  const tracked = await command(["git", "-C", repo, "--literal-pathspecs", "ls-files", "-z", "--", local],
    gitEnvironment, 15_000);
  if (tracked.status !== 0) throw new Error(tracked.stderr || "git ls-files failed");
  if (tracked.stdout) return ["tracked files", 0];
  const ignored = await command(["git", "-C", repo, "check-ignore", "--quiet", "--", local + "/"],
    gitEnvironment, 15_000);
  if (ignored.status === 1) return ["not ignored", 0];
  if (ignored.status !== 0) throw new Error(ignored.stderr || "git check-ignore failed");
  return measure(path, device);
}

async function openRepos(repos: Set<string>) {
  const uid = process.getuid();
  const lsof = await command(
    ["/usr/sbin/lsof", "-nP", "-a", "-u", String(uid), "-F0fn"], process.env, 30_000);
  if (lsof.status !== 0) throw new Error(lsof.stderr || "lsof failed");
  const found = new Set<string>();
  const paths = lsof.stdout.split("\0").map(field => field.replace(/^\n/, ""))
    .filter(field => field.startsWith("n/")).map(field => field.slice(1));
  await parallel([...new Set(paths)], async raw => {
    const path = await realpath(raw).catch(() => raw);
    for (let parent = path; parent !== "/"; parent = dirname(parent)) {
      if (repos.has(parent)) found.add(parent);
    }
  });
  return found;
}

async function main() {
  const started = performance.now();
  const seeds: Seed[] = [];
  const mounts = [];
  for (const [mount, root] of roots) {
    try {
      const volume = await lstat(mount).catch(error => {
        if (errorCode(error) === "ENOENT") return undefined;
        throw error;
      });
      if (!volume || volume.isSymbolicLink() || volume.dev === (await stat(dirname(mount))).dev) {
        mounts.push({path: root, status: "unmounted"});
        continue;
      }
      const base = await lstat(root);
      if (base.isSymbolicLink() || base.dev !== volume.dev) throw new Error("invalid scan root");
      const children = await readdir(root, {withFileTypes: true});
      if (children.some(entry => entry.name === ".git")) seeds.push([root, volume.dev]);
      else {
        for (const entry of children) {
          if (entry.isDirectory() && (!entry.name.startsWith(".") || entry.name === ".worktrees") &&
              !excluded.has(entry.name)) seeds.push([join(root, entry.name), volume.dev]);
        }
      }
      mounts.push({path: root, status: "scanned"});
    } catch (error) {
      errors.push(`${root}: ${error}`);
      mounts.push({ path: root, status: "unavailable" });
    }
  }
  let candidates: Candidate[] = [];
  try {
    candidates = await discover(seeds);
  } catch (error) {
    errors.push(`fd discovery failed: ${error}`);
  }
  const discoveryDone = performance.now();
  const counts: Record<string, number> = {};
  const busy = new Set<string>();
  if (errors.length) {
    counts["discovery incomplete"] = candidates.length;
    candidates = [];
  }
  if (candidates.length) {
    try {
      for (const repo of await openRepos(new Set(candidates.map(item => item.repo)))) busy.add(repo);
    } catch (error) {
      errors.push(`Open-file inspection failed: ${error}`);
      counts["open-file visibility unavailable"] = candidates.length;
      candidates = [];
    }
  }
  const activityDone = performance.now();
  const eligible: {path: string; allocated_bytes: number}[] = [];
  const totals: Record<string, number> = {};
  await parallel(candidates, async candidate => {
    let status: string;
    let size = 0;
    try {
      [status, size] = await assess(candidate, busy);
    } catch (error) {
      status = "could not inspect";
      errors.push(`${candidate.path}: ${error}`);
    }
    counts[status] = (counts[status] ?? 0) + 1;
    if (status === "eligible") {
      eligible.push({path: candidate.path, allocated_bytes: size});
      const [volume] = roots.find(([, root]) => candidate.path.startsWith(root + "/"))!;
      totals[volume] = (totals[volume] ?? 0) + size;
    }
  });
  eligible.sort((a, b) => b.allocated_bytes - a.allocated_bytes || a.path.localeCompare(b.path));
  const removed: typeof eligible = [];
  const skippedApply: { path: string; reason: string }[] = [];
  if (values.apply && !errors.length && mounts[0].status === "scanned") {
    const approved = values.only ? new Set(values.only) : undefined;
    const selected = eligible.filter(({ path }) => !approved || approved.has(path));
    const byPath = new Map(candidates.map(candidate => [candidate.path, candidate]));
    for (const path of approved ?? []) {
      if (!selected.some(row => row.path === path)) {
        skippedApply.push({ path, reason: "not eligible on this run" });
      }
    }
    if (selected.length) {
      const active = await openRepos(new Set(selected.map(row => byPath.get(row.path)!.repo)));
      for (const row of selected) {
        const candidate = byPath.get(row.path)!;
        if (active.has(candidate.repo)) {
          skippedApply.push({ path: row.path, reason: "repo opened during scan" });
          continue;
        }
        try {
          const info = await lstat(row.path);
          if (!info.isDirectory() || info.dev !== candidate.device ||
              await realpath(row.path) !== row.path ||
              Math.max(info.mtimeMs, info.ctimeMs) >= cutoff) {
            skippedApply.push({ path: row.path, reason: "directory changed during scan" });
            continue;
          }
          await rm(row.path, { recursive: true });
          removed.push(row);
        } catch (error) {
          errors.push(`${row.path}: removal failed: ${error}`);
          break;
        }
      }
    }
  }

  const done = performance.now();
  const seconds = (ms: number) => Math.round(ms / 10) / 100;
  const report = {
    mode: values.apply ? "apply" : "dry-run", minimum_age_days: days, workers, mounts, counts, eligible,
    removed, skipped_apply: skippedApply,
    allocated_bytes_by_volume: totals, errors: errors.sort(),
    elapsed_seconds: seconds(done - started),
    phase_seconds: {discovery: seconds(discoveryDone - started),
      activity: seconds(activityDone - discoveryDone), inspection: seconds(done - activityDone)},
  };
  if (values.json) {
    console.log(JSON.stringify(report, null, 2));
  } else {
    console.log(`${values.apply ? "Apply" : "Dry run"} (${days} days, ${report.elapsed_seconds.toFixed(2)}s)`);
    for (const mount of mounts) console.log(`${mount.path}: ${mount.status}`);
    for (const row of eligible) {
      console.log(`${(row.allocated_bytes / 2 ** 20).toFixed(1).padStart(10)} MiB  ${row.path}`);
    }
    const allocated = Object.values(totals).reduce((sum, bytes) => sum + bytes, 0);
    console.log(`${eligible.length} eligible, ${(allocated / 2 ** 30).toFixed(2)} GiB allocated`);
    for (const [status, count] of Object.entries(counts).sort()) {
      if (status !== "eligible") console.log(`  ${count} skipped: ${status}`);
    }
    if (values.apply) {
      console.log(`${removed.length} removed`);
      for (const row of removed) console.log(`  removed: ${row.path}`);
      for (const row of skippedApply) console.log(`  skipped: ${row.path} (${row.reason})`);
    }
    for (const error of errors) console.log(`  scan issue: ${error}`);
  }
  if (errors.length || skippedApply.length || mounts[0].status !== "scanned") process.exitCode = 1;
}

main().catch(error => { console.error(error); process.exitCode = 1; });
