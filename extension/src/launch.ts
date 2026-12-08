import * as fs from "fs";
import * as path from "path";
import * as vscode from "vscode";
import * as gitx from "./git";
import * as worktree from "./worktree";

export interface Target { slug: string; host: string; number: string; local: boolean; gitlab: boolean }

export function parseTarget(target: string): Target | undefined {
  if (target.startsWith("local:")) return { slug: "", host: "", number: "", local: true, gitlab: false };
  const mr = /^([^/\s]+\.[^/\s]+)\/((?:[^/\s#!]+\/)+[^/\s#!]+)!(\d+)$/.exec(target);
  if (mr) return { host: mr[1], slug: mr[2], number: mr[3], local: false, gitlab: true };
  const match = /^(?:([^/\s]+)\/)?([^/\s]+\/[^/#\s]+)#(\d+)$/.exec(target);
  if (!match) return undefined;
  return { host: match[1] || "github.com", slug: match[2], number: match[3], local: false, gitlab: false };
}

// The target as the review files and review_app.py --pr write it.
export function targetText(target: Target): string {
  if (target.gitlab) return `${target.host}/${target.slug}!${target.number}`;
  return `${target.host === "github.com" ? "" : `${target.host}/`}${target.slug}#${target.number}`;
}

export function forgeName(target?: Target): string {
  return target?.gitlab ? "GitLab" : "GitHub";
}

export function requestName(target: Target): string {
  return target.gitlab ? `MR !${target.number}` : `PR #${target.number}`;
}

// The server's ref for the head, which also holds commits of a fork.
export function headRef(target: Target): string {
  return target.gitlab ? `merge-requests/${target.number}/head` : `pull/${target.number}/head`;
}

// The target and head from the review's front matter, read before any server runs.
export function front(dir: string): { target?: Target; commit: string } {
  for (const name of ["comments.md", "threads.md"]) {
    let text = "";
    try {
      text = fs.readFileSync(path.join(dir, name), "utf-8");
    } catch {
      continue;
    }
    const target = /^target:\s*(\S+)/m.exec(text)?.[1] || "";
    const commit = /^commit:\s*(\S+)/m.exec(text)?.[1] || "";
    return { target: parseTarget(target), commit };
  }
  return { commit: "" };
}

export function folders(): string[] {
  return (vscode.workspace.workspaceFolders || []).map((folder) => folder.uri.fsPath);
}

export function root(): string {
  const configured = vscode.workspace.getConfiguration("review").get<string>("worktreeRoot") || "";
  return configured.startsWith("~/") ? path.join(process.env.HOME || "", configured.slice(2)) : configured;
}

async function findClone(target: Target, hints: string[]): Promise<string | undefined> {
  const dirs = [...hints];
  try {
    for (const name of await fs.promises.readdir(root())) dirs.push(path.join(root(), name));
  } catch {
    // No worktree root; only the hints are searched.
  }
  for (const dir of dirs) {
    if (fs.existsSync(dir) && await gitx.isRepo(dir) && await gitx.remoteFor(dir, target.slug)) return dir;
  }
  const chosen = await vscode.window.showOpenDialog({
    canSelectFolders: true, canSelectFiles: false, canSelectMany: false,
    openLabel: "Use this clone", title: `A local clone of ${target.slug} to check the PR head out from`,
  });
  return chosen?.[0]?.fsPath;
}

// A temporary detached worktree at the PR head, removed once the window showing it is closed.
// The user's own checkouts are never switched.
export async function headWorktree(context: vscode.ExtensionContext, dir: string, hints: string[]): Promise<string | undefined> {
  const { target, commit } = front(dir);
  if (!target || target.local || !commit) throw new Error("only a PR review has a head to check out");
  const clone = await findClone(target, hints);
  if (!clone) return undefined;
  const repo = path.basename((await gitx.git(clone, ["rev-parse", "--show-toplevel"])).trim());
  const tree = await vscode.window.withProgress(
    { location: vscode.ProgressLocation.Notification, title: `Checking out ${requestName(target)} at ${commit.slice(0, 7)}` },
    () => worktree.create({
      clone, commit, root: root(), name: `${repo}-${target.gitlab ? "mr" : "pr"}${target.number}`,
      fetchUrl: `https://${target.host}/${target.slug}.git`, ref: headRef(target),
    }),
  );
  await context.globalState.update(`folderReview:${tree}`, dir);
  // So the review can find its checkout to clean up from any window.
  await context.globalState.update(`worktree:${dir}`, tree);
  return tree;
}

export async function openWindow(context: vscode.ExtensionContext, folder: string, dir: string): Promise<void> {
  await context.globalState.update(`folderReview:${folder}`, dir);
  await vscode.commands.executeCommand("vscode.openFolder", vscode.Uri.file(folder), { forceNewWindow: true });
}
