import * as cp from "child_process";
import * as fs from "fs";
import * as os from "os";
import * as path from "path";
import * as gitx from "./git";

// A temporary worktree is leased to the window that shows it: ~/.cache/review/worktrees/<name>/
// holds the extension host's pid, the worktree, its clone and the PR head it was put on. A detached reaper removes the
// worktree once no extension host has held the lease for a minute, so a window reload, which
// starts a new extension host that claims the lease again, keeps it. A worktree with uncommitted
// changes or unpushed commits is never removed; it keeps its lease, so it can be cleaned up later.
const LEASES = path.join(process.env.XDG_CACHE_HOME || path.join(os.homedir(), ".cache"), "review", "worktrees");

const REAPER = `
lease="$1"; misses=0
echo $$ > "$lease/reaper"
while [ -f "$lease/pid" ]; do
  if kill -0 "$(cat "$lease/pid")" 2>/dev/null; then misses=0; else misses=$((misses + 1)); fi
  if [ "$misses" -ge 12 ]; then
    clone="$(cat "$lease/clone")"; tree="$(cat "$lease/path")"
    if [ -d "$tree" ]; then
      changes="$(git -C "$tree" status --porcelain --untracked-files=normal --ignore-submodules=none)" || exit 0
      [ -z "$changes" ] || exit 0
      head="$(cat "$lease/head" 2>/dev/null)"
      unpushed="$(git -C "$tree" rev-list -n 1 HEAD --not --branches --remotes --tags $head)" || exit 0
      [ -z "$unpushed" ] || exit 0
      git -C "$clone" worktree remove --force "$tree" 2>/dev/null || exit 0
    fi
    git -C "$clone" worktree prune 2>/dev/null
    rm -rf "$lease"
    exit 0
  fi
  sleep 5
done
`;

function alive(pid: number): boolean {
  if (!pid) return false;
  try {
    process.kill(pid, 0);
    return true;
  } catch {
    return false;
  }
}

function read(file: string): string {
  try {
    return fs.readFileSync(file, "utf-8").trim();
  } catch {
    return "";
  }
}

function leaseOf(tree: string): string | undefined {
  try {
    for (const name of fs.readdirSync(LEASES)) {
      if (read(path.join(LEASES, name, "path")) === tree) return path.join(LEASES, name);
    }
  } catch {
    // No leases yet.
  }
  return undefined;
}

export function isTemporary(tree: string): boolean {
  return !!leaseOf(tree);
}

// Hold the lease for this extension host and make sure one reaper watches it.
export function claim(tree: string): boolean {
  const lease = leaseOf(tree);
  if (!lease) return false;
  fs.writeFileSync(path.join(lease, "pid"), String(process.pid));
  if (!alive(Number(read(path.join(lease, "reaper"))))) {
    const child = cp.spawn("/bin/sh", ["-c", REAPER, "reaper", lease], { detached: true, stdio: "ignore" });
    child.unref();
  }
  return true;
}

// The worktree is detached, so removing or moving it would orphan a commit that is neither part of
// the PR head nor on any ref.
async function unpushed(tree: string, head: string): Promise<boolean> {
  const args = ["rev-list", "-n", "1", "HEAD", "--not", "--branches", "--remotes", "--tags"];
  return !!(await gitx.git(tree, head ? [...args, head] : args)).trim();
}

export interface Head { clone: string; commit: string; fetchUrl: string; ref: string; name: string; root: string }

export async function create(head: Head): Promise<string> {
  const top = (await gitx.git(head.clone, ["rev-parse", "--show-toplevel"])).trim();
  const base = fs.existsSync(head.root) ? path.join(head.root, ".review-worktrees") : path.join(path.dirname(top), ".review-worktrees");
  const tree = path.join(base, head.name);
  if (!(await gitx.hasCommit(top, head.commit))) {
    // The head is often only on the PR's ref, which a plain fetch of the base does not bring.
    await gitx.git(top, ["fetch", "--no-tags", head.fetchUrl, head.ref]);
  }
  if (!fs.existsSync(tree)) {
    fs.mkdirSync(base, { recursive: true });
    await gitx.git(top, ["worktree", "add", "--detach", tree, head.commit]);
  } else if ((await gitx.head(tree)) !== head.commit) {
    if ((await gitx.git(tree, ["status", "--porcelain"])).trim()) {
      throw new Error(`${tree} has local changes; it was not moved to the new head`);
    }
    const old = leaseOf(tree);
    if (await unpushed(tree, old ? read(path.join(old, "head")) : "")) {
      throw new Error(`${tree} has unpushed commits; it was not moved to the new head`);
    }
    await gitx.git(tree, ["checkout", "--detach", head.commit]);
  }
  const lease = leaseOf(tree) || path.join(LEASES, head.name);
  fs.mkdirSync(lease, { recursive: true });
  fs.writeFileSync(path.join(lease, "path"), tree);
  fs.writeFileSync(path.join(lease, "clone"), top);
  fs.writeFileSync(path.join(lease, "head"), head.commit);
  claim(tree);
  return tree;
}

export interface Lease { name: string; path: string; clone: string; held: boolean }

export function leases(): Lease[] {
  try {
    return fs.readdirSync(LEASES).map((name) => {
      const lease = path.join(LEASES, name);
      return { name, path: read(path.join(lease, "path")), clone: read(path.join(lease, "clone")),
        held: alive(Number(read(path.join(lease, "pid")))) };
    }).filter((lease) => lease.path);
  } catch {
    return [];
  }
}

export async function remove(tree: string): Promise<void> {
  const lease = leaseOf(tree);
  let owner = lease ? read(path.join(lease, "clone")) : "";
  if (fs.existsSync(tree)) {
    // Explicit flags, so that no git config can hide a change from this check.
    const changes = await gitx.git(tree, ["status", "--porcelain", "--untracked-files=normal", "--ignore-submodules=none"]);
    if (changes.trim()) throw new Error(`${tree} has uncommitted changes; it was not removed`);
    if (await unpushed(tree, lease ? read(path.join(lease, "head")) : "")) {
      throw new Error(`${tree} has unpushed commits; it was not removed`);
    }
    owner = owner || path.dirname((await gitx.git(tree, ["rev-parse", "--git-common-dir"])).trim());
    await gitx.git(owner, ["worktree", "remove", "--force", tree]);
    await gitx.git(owner, ["worktree", "prune"]).catch(() => undefined);
  }
  if (lease) fs.rmSync(lease, { recursive: true, force: true });
}
