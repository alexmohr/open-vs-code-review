import * as cp from "child_process";
import { DiffFile } from "./backend";

export function git(repo: string, args: string[], input?: string, env?: NodeJS.ProcessEnv): Promise<string> {
  return new Promise((resolve, reject) => {
    const child = cp.execFile("git", ["-C", repo, ...args], { maxBuffer: 64 << 20, env: { ...process.env, ...env } }, (error, stdout, stderr) => {
      if (error) reject(new Error(stderr.trim() || error.message));
      else resolve(stdout);
    });
    if (input !== undefined) child.stdin?.end(input);
  });
}

export async function isRepo(dir: string): Promise<boolean> {
  try {
    return (await git(dir, ["rev-parse", "--is-inside-work-tree"])).trim() === "true";
  } catch {
    return false;
  }
}

export async function remoteFor(repo: string, slug: string): Promise<string | undefined> {
  const out = await git(repo, ["remote", "-v"]).catch(() => "");
  const wanted = slug.toLowerCase();
  for (const line of out.split("\n")) {
    const [name, url] = line.split(/\s+/);
    if (url && url.toLowerCase().replace(/\/+$/, "").replace(/\.git$/, "").endsWith(wanted)) return name;
  }
  return undefined;
}

export async function hasCommit(repo: string, sha: string): Promise<boolean> {
  try {
    await git(repo, ["cat-file", "-e", `${sha}^{commit}`]);
    return true;
  } catch {
    return false;
  }
}

export async function head(repo: string): Promise<string> {
  return (await git(repo, ["rev-parse", "HEAD"])).trim();
}

export async function isAncestor(repo: string, older: string, newer: string): Promise<boolean> {
  try {
    await git(repo, ["merge-base", "--is-ancestor", older, newer]);
    return true;
  } catch {
    return false;
  }
}

export async function show(repo: string, rev: string, path: string): Promise<string | undefined> {
  try {
    return await git(repo, ["show", `${rev}:${path}`]);
  } catch {
    return undefined;
  }
}

// The old side of a file, rebuilt from its new side and the diff, so it is always the base the
// diff was made against, whatever base branch, merge base or local state that was.
export function oldSide(file: DiffFile, newText: string): string {
  if (file.status === "added") return "";
  const newLines = newText.split("\n");
  const out: string[] = [];
  let next = 1;
  for (const hunk of file.hunks) {
    const header = /^@@ -\d+(?:,\d+)? \+(\d+)(?:,(\d+))? @@/.exec(hunk.header);
    if (!header) continue;
    const count = header[2] === undefined ? 1 : Number(header[2]);
    const start = count === 0 ? Number(header[1]) + 1 : Number(header[1]);
    while (next < start && next <= newLines.length) out.push(newLines[next++ - 1]);
    for (const [sign, , , text] of hunk.rows) if (sign !== "+") out.push(text);
    next = start + count;
  }
  while (next <= newLines.length) out.push(newLines[next++ - 1]);
  return out.join("\n");
}
