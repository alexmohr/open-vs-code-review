import * as crypto from "crypto";
import * as fs from "fs";
import * as os from "os";
import * as path from "path";
import * as vscode from "vscode";
import { DiffFile, Hunk, Row } from "./backend";

// One hunk of a diff, where it lies on the new side, and its identity: the file and the lines it
// adds and removes. A hunk the author changes later gets a new identity, so it reads as unseen
// again, while one that only moved keeps its mark.
export interface Span {
  key: string; path: string; start: number; end: number; added: number; removed: number;
  // The first changed line, to tell hunks apart in a list.
  preview: string;
}

export function spans(file: DiffFile): Span[] {
  return file.hunks.flatMap((hunk) => {
    const changed = hunk.rows.filter(([sign]) => sign === "+" || sign === "-");
    if (!changed.length) return [];
    const added = hunk.rows.filter(([sign]) => sign === "+").map(([, , n]) => n as number);
    // Only removed lines: they sit before the next line of the new side, or after the last.
    const near = (): number => {
      const at = hunk.rows.findIndex(([sign]) => sign === "-");
      const after = hunk.rows.slice(at).find(([, , n]) => n !== null)?.[2];
      const before = [...hunk.rows.slice(0, at)].reverse().find(([, , n]) => n !== null)?.[2];
      return Math.max(1, after ?? before ?? 1);
    };
    const start = added.length ? Math.min(...added) : near();
    const end = added.length ? Math.max(...added) : start;
    const digest = crypto.createHash("sha256").update(file.path + "\0");
    for (const [sign, , , text] of changed) digest.update(`${sign}${text}\n`);
    const preview = (changed.find(([sign, , , text]) => sign === "+" && text.trim()) || changed.find(([, , , text]) => text.trim()) || changed[0]);
    return [{
      key: digest.digest("hex").slice(0, 32), path: file.path, start, end, added: added.length,
      removed: changed.length - added.length, preview: `${preview[0]} ${preview[3].trim()}`.slice(0, 120),
    }];
  });
}

// The index in spans(file) of the hunk at a line of one side: the one around it, else the last before.
export function indexAt(file: DiffFile, line: number, side: "old" | "new"): number {
  if (side === "new") {
    const all = spans(file);
    const inside = all.findIndex((span) => line >= span.start && line <= span.end);
    return inside >= 0 ? inside : all.filter((span) => span.start <= line).length - 1;
  }
  const starts = file.hunks.flatMap(({ rows }) => {
    if (!rows.some(([sign]) => sign === "+" || sign === "-")) return [];
    const removed = rows.find(([sign]) => sign === "-")?.[1];
    return [removed ?? rows.find(([, old]) => old !== null)?.[1] ?? 1];
  });
  return starts.filter((start) => start <= line).length - 1;
}

// `git diff` output in the server's shape: per file, hunks of [sign, old line, new line, text].
export function parseUnified(text: string): DiffFile[] {
  const files: DiffFile[] = [];
  let file: DiffFile | undefined;
  let hunk: Hunk | undefined;
  let oldLine = 0;
  let newLine = 0;
  let left = 0;
  let right = 0;
  for (const line of text.split("\n")) {
    if (left > 0 || right > 0) {
      const sign = line[0] || " ";
      if (sign === "\\") continue;
      const row: Row = [sign, sign === "+" ? null : oldLine, sign === "-" ? null : newLine, line.slice(1)];
      hunk!.rows.push(row);
      if (sign !== "+") { oldLine++; left--; }
      if (sign !== "-") { newLine++; right--; }
      continue;
    }
    const names = /^diff --git a\/(.*) b\/(.*)$/.exec(line);
    if (names) {
      file = { path: names[2], old: names[1], status: "modified", hunks: [] };
      files.push(file);
      continue;
    }
    const header = /^@@ -(\d+)(?:,(\d+))? \+(\d+)(?:,(\d+))? @@/.exec(line);
    if (file && header) {
      oldLine = Number(header[1]);
      left = header[2] === undefined ? 1 : Number(header[2]);
      newLine = Number(header[3]);
      right = header[4] === undefined ? 1 : Number(header[4]);
      hunk = { header: line, rows: [] };
      file.hunks.push(hunk);
    } else if (file && line === "--- /dev/null") {
      file.status = "added";
    } else if (file && line === "+++ /dev/null") {
      file.status = "deleted";
    } else if (file && line.startsWith("rename from ")) {
      file.status = "renamed";
    } else if (file && line.startsWith("Binary files ")) {
      file.status = "binary";
    }
  }
  return files;
}

// Seen hunks per PR (or per local review), under ~/.cache/review/hunks, so a later review of the
// same PR and every window share them. The file is watched, so marks written by another window
// or by an agent show without a reload.
export class Seen {
  private readonly file: string;
  private seen: Record<string, number> = {};
  private readonly emitter = new vscode.EventEmitter<void>();
  readonly onDidChange = this.emitter.event;
  // The keys another writer added or removed, for the GitHub "viewed" flags this window keeps.
  private readonly outside = new vscode.EventEmitter<string[]>();
  readonly onDidChangeOutside = this.outside.event;
  private readonly watcher: vscode.FileSystemWatcher;

  constructor(id: string, kind = "hunks") {
    const root = path.join(process.env.XDG_CACHE_HOME || path.join(os.homedir(), ".cache"), "review", kind);
    this.file = path.join(root, `${id.replace(/[^A-Za-z0-9._-]+/g, "_")}.json`);
    this.reload();
    // The folder must exist for the watcher to see the first write.
    fs.mkdirSync(root, { recursive: true });
    this.watcher = vscode.workspace.createFileSystemWatcher(new vscode.RelativePattern(vscode.Uri.file(root), path.basename(this.file)));
    const changed = () => {
      const keys = this.reload();
      if (!keys.length) return;
      this.emitter.fire();
      this.outside.fire(keys);
    };
    this.watcher.onDidChange(changed);
    this.watcher.onDidCreate(changed);
    this.watcher.onDidDelete(changed);
  }

  // Rereads the file and returns the keys whose mark changed; our own writes change none.
  reload(): string[] {
    let next: Record<string, number> = {};
    try {
      const data = JSON.parse(fs.readFileSync(this.file, "utf-8"));
      next = data && typeof data.seen === "object" ? data.seen : {};
    } catch {
      next = {};
    }
    const keys = [...new Set([...Object.keys(this.seen), ...Object.keys(next)])].filter((key) => (key in this.seen) !== (key in next));
    this.seen = next;
    return keys;
  }

  has(key: string): boolean {
    return key in this.seen;
  }

  set(keys: string[], seen: boolean): void {
    // Another window may have marked hunks since; merge with what is on disk.
    this.reload();
    for (const key of keys) {
      if (seen) this.seen[key] = Date.now();
      else delete this.seen[key];
    }
    fs.mkdirSync(path.dirname(this.file), { recursive: true });
    const temporary = `${this.file}.${process.pid}.tmp`;
    fs.writeFileSync(temporary, JSON.stringify({ seen: this.seen }));
    fs.renameSync(temporary, this.file);
    this.emitter.fire();
  }

  dispose(): void {
    this.watcher.dispose();
    this.emitter.dispose();
    this.outside.dispose();
  }
}
