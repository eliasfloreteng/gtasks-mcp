import { promises as fs } from "node:fs";
import path from "node:path";
import { getAuthedClient, NotAuthenticatedError } from "./auth.js";
import { getGroupedTasks } from "./tasks.js";

/**
 * Periodic JSON snapshots of every list and task (including completed,
 * hidden and assigned tasks) written to BACKUP_DIR. Each file has the same
 * shape as `GET /tasks`. Deleted tasks are left out: they are a restorable
 * state in Google, not part of the live data.
 */

const FILE_PREFIX = "tasks-";
const FILE_SUFFIX = ".json";
/** How often the scheduler checks whether a backup is due. */
const CHECK_INTERVAL_MS = 15 * 60 * 1000;

export interface BackupConfig {
  dir: string;
  /** Hours between backups; 0 disables them. */
  intervalHours: number;
  /** Number of most recent backups to keep. */
  keep: number;
}

function numberEnv(name: string, fallback: number): number {
  const raw = process.env[name]?.trim();
  if (!raw) return fallback;
  const n = Number(raw);
  if (!Number.isFinite(n) || n < 0) throw new Error(`${name} must be a non-negative number, got "${raw}".`);
  return n;
}

export function getBackupConfig(): BackupConfig {
  return {
    dir: path.resolve(process.cwd(), process.env.BACKUP_DIR?.trim() || "backups"),
    intervalHours: numberEnv("BACKUP_INTERVAL_HOURS", 24),
    keep: Math.max(1, Math.floor(numberEnv("BACKUP_KEEP", 30))),
  };
}

/** `2026-11-30T12:34:56.789Z` → `tasks-2026-11-30T12-34-56Z.json` (filesystem-safe, sorts chronologically). */
function fileNameFor(date: Date): string {
  const stamp = date.toISOString().replace(/\.\d{3}Z$/, "Z").replace(/:/g, "-");
  return `${FILE_PREFIX}${stamp}${FILE_SUFFIX}`;
}

function dateFromFileName(name: string): Date | null {
  const m = /^tasks-(\d{4}-\d{2}-\d{2})T(\d{2})-(\d{2})-(\d{2})Z\.json$/.exec(name);
  if (!m) return null;
  const date = new Date(`${m[1]}T${m[2]}:${m[3]}:${m[4]}Z`);
  return Number.isNaN(date.getTime()) ? null : date;
}

export interface BackupFile {
  file: string;
  takenAt: Date;
}

/** Existing backups, newest first. */
export async function listBackups(config = getBackupConfig()): Promise<BackupFile[]> {
  let names: string[];
  try {
    names = await fs.readdir(config.dir);
  } catch (err) {
    if ((err as NodeJS.ErrnoException).code === "ENOENT") return [];
    throw err;
  }
  return names
    .map((name) => ({ name, takenAt: dateFromFileName(name) }))
    .filter((b): b is { name: string; takenAt: Date } => b.takenAt !== null)
    .map(({ name, takenAt }) => ({ file: path.join(config.dir, name), takenAt }))
    .sort((a, b) => b.takenAt.getTime() - a.takenAt.getTime());
}

/** Takes one snapshot now and prunes old ones. Returns the new file's path. */
export async function runBackup(config = getBackupConfig()): Promise<string> {
  const auth = await getAuthedClient();
  const snapshot = await getGroupedTasks(auth, { includeCompleted: true, includeAssigned: true });

  await fs.mkdir(config.dir, { recursive: true });
  const file = path.join(config.dir, fileNameFor(new Date(snapshot.fetchedAt)));
  // Write then rename, so an interrupted run never leaves a truncated backup.
  const tmp = `${file}.tmp`;
  await fs.writeFile(tmp, JSON.stringify(snapshot, null, 2));
  await fs.rename(tmp, file);

  const stale = (await listBackups(config)).slice(config.keep);
  await Promise.all(stale.map((b) => fs.unlink(b.file)));
  return file;
}

/**
 * Starts the background schedule. A backup is taken whenever the newest one
 * is older than the interval, so restarts neither skip nor double up on runs.
 */
export function startBackupSchedule(config = getBackupConfig()): void {
  if (config.intervalHours === 0) {
    console.log("Backups disabled (BACKUP_INTERVAL_HOURS=0).");
    return;
  }
  const intervalMs = config.intervalHours * 60 * 60 * 1000;
  let running = false;
  let warnedUnauthenticated = false;

  const tick = async () => {
    if (running) return;
    running = true;
    try {
      const [latest] = await listBackups(config);
      if (latest && Date.now() - latest.takenAt.getTime() < intervalMs) return;
      const file = await runBackup(config);
      warnedUnauthenticated = false;
      console.log(`Backup written: ${path.basename(file)}`);
    } catch (err) {
      if (err instanceof NotAuthenticatedError) {
        if (!warnedUnauthenticated) console.warn("Skipping backup: server is not linked to Google yet.");
        warnedUnauthenticated = true;
      } else {
        console.error(`Backup failed: ${(err as Error).message}`);
      }
    } finally {
      running = false;
    }
  };

  console.log(`Backups every ${config.intervalHours}h to ${config.dir} (keeping ${config.keep}).`);
  void tick();
  setInterval(() => void tick(), Math.min(CHECK_INTERVAL_MS, intervalMs));
}
