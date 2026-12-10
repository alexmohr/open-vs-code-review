import * as fs from "fs";
import * as os from "os";
import * as path from "path";
import { DiffFile, Row } from "./backend";
import * as gitx from "./git";
import { parseUnified } from "./hunks";

// Git trees of what the review read (`head`) and of what that was compared against (`base`).
// `base` is missing when the stored diff does not apply to the reviewed commit.
export interface Trees { head: string; base?: string }

// The user's own git settings must not change how hunks are cut: their marks hang on it.
const DIFF = ["-c", "core.quotePath=false", "-c", "diff.interHunkContext=0", "diff", "--no-color", "--no-ext-diff",
  "--no-textconv", "--diff-algorithm=myers", "--src-prefix=a/", "--dst-prefix=b/", "-M", "-U3"];

async function scratch<T>(run: (dir: string) => Promise<T>): Promise<T> {
  const dir = await fs.promises.mkdtemp(path.join(os.tmpdir(), "review-index-"));
  try {
    return await run(dir);
  } finally {
    await fs.promises.rm(dir, { recursive: true, force: true });
  }
}

// GitLab's diffs lack the headers that git needs to apply a rename, an added or a deleted file.
function withHeaders(part: string): string {
  const [head] = part.split(/^@@ /m, 1);
  if (/^(rename from|new file mode|deleted file mode) /m.test(head)) return part;
  const names = /^diff --git a\/(.*) b\/(.*)$/m.exec(head);
  const extra = /^--- \/dev\/null$/m.test(head) ? "new file mode 100644"
    : /^\+\+\+ \/dev\/null$/m.test(head) ? "deleted file mode 100644"
    : names && names[1] !== names[2] ? `rename from ${names[1]}\nrename to ${names[2]}` : "";
  // A function, since a name may hold a "$".
  return extra ? part.replace("\n", () => `\n${extra}\n`) : part;
}

// `commit` with the diff applied, or taken back, in an index of its own.
async function applied(repo: string, commit: string, diff: string, reverse: boolean): Promise<string | undefined> {
  // Nothing to apply in a binary file's diff, nor in the bare header GitLab has for one it leaves out.
  const parts = diff.split(/^(?=diff --git )/m).map(withHeaders)
    .filter((part) => part.trim().includes("\n") && !/^Binary files /m.test(part));
  if (!parts.length) return commit;
  return scratch(async (dir) => {
    const env = { GIT_INDEX_FILE: path.join(dir, "index") };
    const patch = path.join(dir, "patch");
    await fs.promises.writeFile(patch, parts.join(""), "latin1");
    await gitx.git(repo, ["read-tree", commit], undefined, env);
    try {
      await gitx.git(repo, ["apply", "--cached", "--whitespace=nowarn", ...(reverse ? ["-R"] : []), patch], undefined, env);
    } catch {
      return undefined;
    }
    return (await gitx.git(repo, ["write-tree"], undefined, env)).trim();
  });
}

// A PR's diff leads up to its commit. A local review's either does too (a branch) or starts from
// it (uncommitted changes).
export async function trees(repo: string, commit: string, diffPath: string, local: boolean): Promise<Trees | undefined> {
  // Latin-1 keeps the bytes of files in any encoding.
  const diff = await fs.promises.readFile(diffPath, "latin1").catch(() => "");
  const base = await applied(repo, commit, diff, true);
  if (base || !local) return { head: commit, base };
  const head = await applied(repo, commit, diff, false);
  return head ? { head, base: commit } : undefined;
}

// What the working tree, with its untracked files, changes against each revision.
export async function changes(repo: string, revs: string[]): Promise<DiffFile[][]> {
  const index = (await gitx.git(repo, ["rev-parse", "--path-format=absolute", "--git-path", "index"])).trim();
  return scratch(async (dir) => {
    // A copy of the index, so untracked files can be listed in it without staging them for real.
    const env = { GIT_INDEX_FILE: path.join(dir, "index") };
    await fs.promises.copyFile(index, env.GIT_INDEX_FILE);
    await gitx.git(repo, ["-c", "core.hooksPath=/dev/null", "add", "--intent-to-add", "--", "."], undefined, env);
    const out: DiffFile[][] = [];
    for (const rev of revs) out.push(parseUnified(await gitx.git(repo, [...DIFF, rev, "--"], undefined, env)));
    return out;
  });
}

// The review's files with the local edits in them. An unedited file keeps its stored diff.
export function merge(reviewed: DiffFile[], edits: DiffFile[], whole: DiffFile[]): DiffFile[] {
  const touched = new Set(edits.flatMap((file) => [file.path, file.old]));
  const isTouched = (file: DiffFile) => touched.has(file.path) || touched.has(file.old);
  const fresh = new Map(whole.filter(isTouched).map((file) => [file.path, file]));
  const out: DiffFile[] = [];
  for (const file of reviewed) {
    const now = isTouched(file) ? fresh.get(file.path) : file;
    if (now) out.push(now);
    fresh.delete(file.path);
  }
  return [...out, ...[...fresh.values()].sort((a, b) => a.path < b.path ? -1 : 1)];
}

type Side = 1 | 2;

// A line's number on a diff's other side. `near` is set when the line is gone there, and `line`
// is then the closest one left.
function across(file: DiffFile | undefined, line: number, from: Side): { line: number; near: boolean } {
  const to: Side = from === 1 ? 2 : 1;
  let shift = 0;
  for (const hunk of file?.hunks || []) {
    const at = hunk.rows.findIndex((row) => row[from] === line);
    if (at >= 0) {
      const exact = hunk.rows[at][to];
      if (exact !== null) return { line: exact, near: false };
      const has = (row: Row) => row[to] !== null;
      const closest = hunk.rows.slice(at).find(has) || [...hunk.rows.slice(0, at)].reverse().find(has);
      return { line: closest?.[to] ?? 1, near: true };
    }
    const first = hunk.rows.find((row) => row[from] !== null)?.[from];
    if (first && first > line) break;
    shift += hunk.rows.filter((row) => row[to] !== null).length - hunk.rows.filter((row) => row[from] !== null).length;
  }
  return { line: line + shift, near: false };
}

export function toWorking(file: DiffFile | undefined, line: number): number {
  return across(file, line, 1).line;
}

// Undefined for a line that only the working tree has.
export function toReviewed(file: DiffFile | undefined, line: number): number | undefined {
  const found = across(file, line, 2);
  return found.near ? undefined : found.line;
}
