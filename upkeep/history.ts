#!/usr/bin/env bun
import { Database } from "bun:sqlite";
import { constants } from "node:fs";
import { copyFile, lstat, mkdir, open, readdir, readFile, rename, rm, stat, utimes, writeFile } from "node:fs/promises";
import { homedir } from "node:os";
import { basename, dirname, join } from "node:path";
import { parseArgs } from "node:util";

const usage = `Usage: history.ts <command> [--volume "SilverDisk"]
  backup                      Copy new and changed agent history to the volume. Never deletes.
  offload [--days 30] [--apply]
                              Remove idle local Codex and Claude sessions that are verified on
                              the volume. Previews unless --apply is given.
  restore <text>              Copy sessions whose path contains <text> back. Never overwrites.`;

const { values, positionals } = parseArgs({
  allowPositionals: true,
  options: {
    volume: { type: "string", default: "SilverDisk" },
    days: { type: "string", default: "30" },
    apply: { type: "boolean" },
    help: { type: "boolean", short: "h" },
  },
});
const [action, query] = positionals;
const days = Number(values.days);
if (values.help) {
  console.log(usage);
  process.exit(0);
}
if (!["backup", "offload", "restore"].includes(action) || (action === "restore" && !query) ||
    !Number.isSafeInteger(days) || days < 1) {
  console.error(usage);
  process.exit(2);
}

const home = homedir();
const mount = join("/Volumes", values.volume);
const store = join(mount, "Traces");
const manifestPath = join(store, "manifest.json");

// Paths are relative to home and keep the same layout on the volume.
const sources = [
  ".claude/projects", ".claude/history.jsonl",
  "Library/Application Support/Claude/claude-code-sessions",
  ".codex/sessions", ".codex/archived_sessions", ".codex/history.jsonl", ".codex/session_index.jsonl",
  ".codex/state_5.sqlite", ".codex/thread_history_1.sqlite",
  ...["antigravity", "antigravity-cli"].flatMap(app =>
    ["conversations", "brain", "annotations", "conversation_summaries.db", "history.jsonl"]
      .map(name => `.gemini/${app}/${name}`)),
];
const isDB = (path: string) => /\.(db|sqlite)$/.test(path);
const isMissing = (error: unknown) => (error as NodeJS.ErrnoException)?.code === "ENOENT";
const gigabytes = (bytes: number) => `${(bytes / 1e9).toFixed(2)} GB`;
const errors: string[] = [];

async function info(path: string) {
  return lstat(path).catch(error => {
    if (isMissing(error)) return undefined;
    throw error;
  });
}

async function* files(path: string): AsyncGenerator<string> {
  const entry = await info(join(home, path));
  if (entry?.isFile()) yield path;
  if (!entry?.isDirectory()) return;
  for (const child of await readdir(join(home, path))) {
    if (!/\.(db|sqlite)-(wal|shm|journal)$/.test(child)) yield* files(join(path, child));
  }
}

async function signature(path: string) {
  const parts = [];
  for (const file of isDB(path) ? [path, `${path}-wal`] : [path]) {
    const entry = await info(file);
    parts.push(entry ? `${entry.size}:${entry.mtimeMs}` : "none");
  }
  return parts.join("|");
}

// Antigravity clears the oldest steps of a long chat, which can leave the file size unchanged.
function clearedSteps(path: string) {
  const db = new Database(`file:${path}?immutable=1`, { readonly: true });
  try {
    return (db.query("select count(*) as n from steps where status = 5").get() as { n: number }).n;
  } finally {
    db.close();
  }
}

async function losesContent(path: string, current: string, next: string) {
  if (path.includes("/conversations/") && isDB(path)) return clearedSteps(next) > clearedSteps(current);
  return !isDB(path) && (await stat(next)).size < (await stat(current)).size;
}

async function snapshot(source: string, target: string) {
  const wal = await info(`${source}-wal`);
  if (!isDB(source) || !wal?.size) {
    const before = await signature(source);
    await copyFile(source, target);
    // An append-only log caught mid-write is completed by the next run; a torn database is useless.
    if (isDB(source) && await signature(source) !== before) throw new Error("database changed during copy");
    return;
  }
  const db = new Database(source, { readonly: true });
  try {
    db.query("vacuum into ?").run(target);
  } finally {
    db.close();
  }
}

async function readManifest(): Promise<Record<string, string>> {
  try {
    return JSON.parse(await readFile(manifestPath, "utf8"));
  } catch (error) {
    if (isMissing(error)) return {};
    throw error;
  }
}

async function saveManifest(manifest: Record<string, string>) {
  await writeFile(`${manifestPath}.partial`, JSON.stringify(manifest));
  await rename(`${manifestPath}.partial`, manifestPath);
}

async function backup() {
  await mkdir(store, { recursive: true });
  const manifest = await readManifest();
  let copied = 0, bytes = 0, unchanged = 0, kept = 0;
  try {
    for (const root of sources) {
      for await (const path of files(root)) {
        const source = join(home, path), target = join(store, path), partial = `${target}.partial`;
        try {
          const current = await signature(source);
          const existing = await info(target);
          if (manifest[path] === current && existing) {
            unchanged++;
            continue;
          }
          await mkdir(dirname(target), { recursive: true });
          await rm(partial, { force: true });
          const { atime, mtime } = await stat(source);
          await snapshot(source, partial);
          if (existing && await losesContent(path, target, partial)) {
            await rename(target, `${target}.${Date.now()}.kept`);
            kept++;
          }
          await utimes(partial, atime, mtime);
          await rename(partial, target);
          manifest[path] = current;
          copied++;
          bytes += (await stat(target)).size;
          if (copied % 2000 === 0) {
            await saveManifest(manifest);
            console.log(`${copied} files copied, ${gigabytes(bytes)}`);
          }
        } catch (error) {
          if (!await info(mount)) throw new Error(`${values.volume} was disconnected`);
          if (isMissing(error) && !await info(source)) continue;
          errors.push(`${path}: ${error}`);
        }
      }
    }
  } finally {
    if (await mounted()) await saveManifest(manifest);
  }
  console.log(`${copied} files copied (${gigabytes(bytes)}), ${unchanged} unchanged, ${kept} fuller versions kept`);
}

// The desktop app refreshes Claude transcript mtimes daily, so only message timestamps show real age.
async function lastMessage(path: string) {
  const file = await open(path);
  try {
    const { size } = await file.stat();
    const length = Math.min(size, 1 << 20);
    const { buffer } = await file.read(Buffer.alloc(length), 0, length, size - length);
    const times = [...buffer.toString("utf8").matchAll(/"timestamp":"([^"]+)"/g)]
      .map(match => Date.parse(match[1])).filter(Number.isFinite);
    return times.length ? Math.max(...times) : Infinity;
  } finally {
    await file.close();
  }
}

type Session = { files: string[]; lastActive: number };

async function collect(root: string) {
  const found = [];
  for await (const path of files(root)) found.push(path);
  return found;
}

async function sessions() {
  const found: Session[] = [];
  for (const root of [".codex/sessions", ".codex/archived_sessions"]) {
    for (const path of await collect(root)) {
      if (/\/rollout-[^/]+\.jsonl(\.zst)?$/.test(path)) {
        found.push({ files: [path], lastActive: (await stat(join(home, path))).mtimeMs });
      }
    }
  }
  const projects = ".claude/projects";
  for (const project of await readdir(join(home, projects)).catch(() => [])) {
    const folder = join(projects, project);
    if (!(await info(join(home, folder)))?.isDirectory()) continue;
    for (const name of await readdir(join(home, folder))) {
      if (!/^[0-9a-f-]{36}\.jsonl$/.test(name)) continue;
      const transcript = join(folder, name);
      const all = [transcript, ...await collect(transcript.slice(0, -".jsonl".length))];
      const times = await Promise.all(all.filter(path => path.endsWith(".jsonl") && basename(path) !== "journal.jsonl")
        .map(path => lastMessage(join(home, path))));
      found.push({ files: all, lastActive: Math.max(...times) });
    }
  }
  return found;
}

async function digest(path: string) {
  const hash = new Bun.CryptoHasher("sha256");
  for await (const chunk of Bun.file(path).stream()) hash.update(chunk);
  return hash.digest("hex");
}

async function verified(path: string) {
  const target = join(store, path);
  if (!await info(target)) return false;
  const [local, remote] = await Promise.all([digest(join(home, path)), digest(target)]);
  return local === remote;
}

async function openFiles() {
  const lsof = Bun.spawn(["/usr/sbin/lsof", "-nP", "-a", "-u", String(process.getuid!()), "-F0n"],
    { stdout: "pipe", stderr: "ignore" });
  const output = await lsof.stdout.text();
  if (!output) throw new Error("lsof returned nothing, so open sessions can't be detected");
  return new Set(output.split("\0").map(field => field.trim()).filter(field => field.startsWith("n/"))
    .map(field => field.slice(1)));
}

async function offload() {
  const cutoff = Date.now() - days * 86_400_000;
  const idle = (await sessions()).filter(session => session.lastActive < cutoff);
  const busy = await openFiles();
  let count = 0, bytes = 0, unverified = 0;
  for (const session of idle) {
    const paths = session.files.map(path => join(home, path));
    if (paths.some(path => busy.has(path))) continue;
    try {
      const before = await Promise.all(paths.map(signature));
      if (!(await Promise.all(session.files.map(verified))).every(Boolean)) {
        unverified++;
        continue;
      }
      const sizes = await Promise.all(paths.map(async path => (await stat(path)).size));
      if (values.apply) {
        const after = await Promise.all(paths.map(signature));
        if (after.some((value, index) => value !== before[index])) continue;
        // Remove the main transcript last so an interrupted run leaves a session that is still listed.
        for (const path of paths.reverse()) await rm(path);
      }
      count++;
      bytes += sizes.reduce((sum, size) => sum + size, 0);
    } catch (error) {
      errors.push(`${session.files[0]}: ${error}`);
    }
  }
  console.log(`${values.apply ? "Offloaded" : "Would offload"} ${count} sessions idle for ${days}+ days, ${gigabytes(bytes)}`);
  if (unverified) console.log(`${unverified} left alone because the volume has no identical copy; run backup first`);
  if (!values.apply && count) console.log("Nothing was removed. Add --apply to remove the local copies.");
}

async function restore(text: string) {
  let count = 0, present = 0;
  for (const path of Object.keys(await readManifest())) {
    if (!/^\.(codex\/(archived_)?sessions|claude\/projects)\//.test(path) || !path.includes(text)) continue;
    const target = join(home, path);
    if (await info(target)) {
      present++;
      continue;
    }
    await mkdir(dirname(target), { recursive: true });
    await copyFile(join(store, path), target, constants.COPYFILE_EXCL);
    const { atime, mtime } = await stat(join(store, path));
    await utimes(target, atime, mtime);
    count++;
  }
  console.log(`${count} files restored, ${present} already present`);
}

// Without this check, an unplugged disk would mean filling a plain folder on the boot volume.
async function mounted() {
  const volume = await info(mount);
  return Boolean(volume?.isDirectory() && volume.dev !== (await stat("/Volumes")).dev);
}

async function main() {
  if (!await mounted()) {
    console.log(`${values.volume} isn't connected, nothing to do`);
    if (action !== "backup") process.exitCode = 1;
    return;
  }
  // SQLite releases this lock even if the process is killed.
  await mkdir(join(home, "Library/Caches"), { recursive: true });
  const lock = new Database(join(home, "Library/Caches/agent-history.lock"));
  try {
    lock.exec("begin exclusive");
  } catch {
    console.error("Another history run is in progress");
    process.exitCode = 1;
    return;
  }
  console.log(`[${new Date().toISOString()}] ${action}`);
  if (action === "backup") await backup();
  if (action === "offload") await offload();
  if (action === "restore") await restore(query);
  for (const error of errors) console.error(`  problem: ${error}`);
  if (errors.length) process.exitCode = 1;
}

main().catch(error => {
  console.error(error);
  process.exitCode = 1;
});
