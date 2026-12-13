import { readdir, stat } from "node:fs/promises";
import { homedir } from "node:os";
import { dirname, resolve } from "node:path";
import type { BrowseEntry, BrowseResult } from "../shared/contracts";

/**
 * Lists a directory on the daemon host for the script picker. The UI runs on a client, but jobs
 * run on the daemon, so the picker must browse the daemon's filesystem.
 */

const MAX_ENTRIES = 300;
const SKIP = new Set([".git", "node_modules", ".DS_Store"]);

export function expandHome(path: string): string {
  if (path === "~") return homedir();
  if (path.startsWith("~/") || path.startsWith("~\\")) {
    return resolve(homedir(), path.slice(2));
  }
  return path;
}

export async function browseDirectory(input?: string): Promise<BrowseResult> {
  const requested = input?.trim() ? expandHome(input.trim()) : homedir();
  const path = resolve(requested);
  let dirents;
  try {
    dirents = await readdir(path, { withFileTypes: true });
  } catch (error) {
    const code = (error as NodeJS.ErrnoException).code;
    return {
      path,
      parent: path === "/" ? null : dirname(path),
      entries: [],
      error:
        code === "ENOENT"
          ? "That folder does not exist on this host."
          : code === "EACCES"
            ? "Permission denied for that folder."
            : error instanceof Error
              ? error.message
              : String(error),
    };
  }

  const visible = dirents
    .filter((entry) => !SKIP.has(entry.name))
    .slice(0, MAX_ENTRIES);
  const entries: BrowseEntry[] = await Promise.all(
    visible.map(async (entry) => {
      const entryPath = resolve(path, entry.name);
      const kind: BrowseEntry["kind"] = entry.isDirectory()
        ? "dir"
        : entry.isFile()
          ? "file"
          : "other";
      let executable = false;
      if (kind === "file") {
        try {
          const info = await stat(entryPath);
          executable = (info.mode & 0o111) !== 0;
        } catch {
          executable = false;
        }
      }
      return { name: entry.name, path: entryPath, kind, executable };
    }),
  );
  entries.sort((a, b) => {
    if (a.kind === "dir" && b.kind !== "dir") return -1;
    if (a.kind !== "dir" && b.kind === "dir") return 1;
    return a.name.localeCompare(b.name);
  });

  return {
    path,
    parent: path === "/" ? null : dirname(path),
    entries,
    error: null,
  };
}