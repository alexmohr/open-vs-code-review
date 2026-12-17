import * as cp from "child_process";
import * as fs from "fs";
import * as path from "path";
import * as vscode from "vscode";
import {
  Backend, ChatMessage, ChatState, DiffFile, DraftComment, GhThread, GitHubState, State, ThreadDraft,
} from "./backend";
import * as gitx from "./git";
import { forComment } from "./code";
import { COMMANDS, command as commandUri, localize } from "./links";
import * as devin from "./devin";
import * as opencode from "./opencode";
import { quotesMarkdown, splitContext } from "./cites";
import * as hunks from "./hunks";
import * as local from "./local";
import * as terminal from "./terminal";
import * as worktrees from "./worktree";
import { Target, folders, forgeName, headRef, headWorktree, openWindow, parseTarget, requestName, targetText } from "./launch";

export { parseTarget };

export const SCHEME = "review-file";

// A sidebar row that stands for a GitHub thread, which need not have one in the editor.
export type ThreadRow = { kind: "ghthread"; key: string } | { kind: "thread"; id: string } | { kind: "draft"; n: string };

export type ThreadTarget = vscode.CommentThread | vscode.CommentReply | Note | ThreadRow;

function isRow(target: ThreadTarget): target is ThreadRow {
  return "kind" in target;
}

function isReply(target: ThreadTarget): target is vscode.CommentReply {
  return !(target instanceof Note) && "text" in target && "thread" in target;
}

function threadOf(target: Exclude<ThreadTarget, ThreadRow>): vscode.CommentThread {
  if (target instanceof Note) {
    if (!target.thread) throw new Error("this comment is not in a thread");
    return target.thread;
  }
  return isReply(target) ? target.thread : target;
}

export class Note implements vscode.Comment {
  savedBody: string;
  display: string | vscode.MarkdownString;
  mode = vscode.CommentMode.Preview;
  thread?: vscode.CommentThread;

  constructor(
    public body: string | vscode.MarkdownString,
    public author: vscode.CommentAuthorInformation,
    public contextValue: string,
    public label?: string,
    public timestamp?: Date,
    public key = "",
    raw?: string,
  ) {
    // What is edited and saved is the raw text, never the badges shown above it.
    this.savedBody = raw ?? (typeof body === "string" ? body : body.value);
    this.display = body;
  }
}

const LABEL_COLOR: Record<string, string> = {
  issue: "#cf222e", suggestion: "#1f6feb", nitpick: "#6e7781", question: "#8250df", praise: "#2da44e",
  todo: "#bf8700", thought: "#1b7c83", note: "#6e7781", chore: "#6e7781", typo: "#6e7781", polish: "#1b7c83",
};

function badge(text: string, background: string): string {
  const safe = text.replace(/[&<>"]/g, (c) => ({ "&": "&amp;", "<": "&lt;", ">": "&gt;", '"': "&quot;" }[c]!));
  return `<span style="color:#ffffff;background-color:${background};">&nbsp;<b>${safe}</b>&nbsp;</span>`;
}

function rich(head: string, body: string, links: (text: string) => string = (t) => t, after = ""): vscode.MarkdownString {
  // Only status and label badges go in the head: VS Code shows the author's name above the body.
  head = head.trim();
  const out = new vscode.MarkdownString(`${head ? `${head}\n\n` : ""}${links(forComment(body))}${after ? `\n\n${after}` : ""}`);
  out.supportHtml = true;
  out.isTrusted = { enabledCommands: COMMANDS };
  return out;
}

function labelBadge(body: string): string {
  const label = /^\s*([a-z]+)(?:\s*\(([^)]*)\))?:/i.exec(body);
  if (!label) return "";
  const color = LABEL_COLOR[label[1].toLowerCase()];
  return color ? " " + badge(label[2] ? `${label[1]} (${label[2]})` : label[1], color) : "";
}

function normal(text: string): string {
  return text.replace(/\s+/g, " ").trim().slice(0, 160);
}

type Mark = "draft" | "staged" | "not addressed" | "partly" | "addressed" | "answered" | "open";
const MARK_COLOR: Record<Mark, string> = {
  draft: "#1f6feb", staged: "#8957e5", "not addressed": "#f14c4c", partly: "#cca700", addressed: "#3fb950",
  answered: "#3794ff", open: "#d29922",
};

// Git knows it in every repository; every path is missing from it.
const EMPTY_TREE = "4b825dc642cb6eb9a060e54bf8d69288fbee4904";
const READ_AFTER_MS = 3000;
// VS Code sends thread changes 100 ms late.
const THREAD_UPDATE_MS = 200;
const AGENT_REPLIED = badge("AGENT REPLIED", "#8957e5");

// The talk with the agent about lines of the diff, under its L: key.
export interface LineQuestion {
  key: string; path: string; start: number; end: number; messages: ChatMessage[];
}

interface Desired {
  uri: vscode.Uri;
  range: vscode.Range;
  label: string;
  context: string;
  canReply: boolean;
  expanded: boolean;
  notes: Note[];
  done?: boolean;
  answer?: string;
}

export const VERDICT_COLOR: Record<string, string> = {
  "not addressed": "#f14c4c", partly: "#cca700", addressed: "#3fb950", answered: "#3794ff",
};
export const VERDICT_THEME: Record<string, string> = {
  "not addressed": "charts.red", partly: "charts.yellow", addressed: "charts.green", answered: "charts.blue",
};

function markdown(text: string): vscode.MarkdownString {
  const out = new vscode.MarkdownString(text);
  out.supportHtml = false;
  return out;
}

// Below the server's limit on a question, which also counts what the user typed.
const MAX_SELECTION = 15000;
const EDITED_LINES = ", not in pr.diff._";

function lines(location: string): { path: string; start: number; end: number } | undefined {
  const match = /^(.+):(\d+)(?:-(\d+))?$/.exec(location.trim());
  if (!match) return undefined;
  return { path: match[1], start: Number(match[2]), end: Number(match[3] || match[2]) };
}

export class Review implements vscode.Disposable {
  readonly name: string;
  state?: State;
  // The diff under review, with the edits made in its checkout since.
  files: DiffFile[] = [];
  // The same diff as stored, without them: what GitHub and the posting step know.
  private reviewed: DiffFile[] = [];
  private diffVersion = "";
  // Set while the checkout holds the reviewed commit and whatever was done on top of it.
  // `rewritten` when the reviewed commit is no longer in its history, after a rebase or an amend.
  private live?: { ref: string; trees: local.Trees; rewritten?: boolean };
  private trees?: { key: string; trees?: local.Trees };
  // What the working tree changes against the reviewed state, which drafts sit on, and against
  // the PR's head on GitHub, which its threads sit on.
  private edits: DiffFile[] = [];
  private headEdits?: DiffFile[];
  // The edits that are not on GitHub yet.
  localChanges?: { from: string; files: DiffFile[] };
  private localQueue: Promise<unknown> = Promise.resolve();
  private localTimer?: NodeJS.Timeout;
  private repoWatcher?: vscode.Disposable;
  github: GitHubState = { enabled: false };
  chat: ChatState = { messages: [], listening: false, answering: false, queued: 0 };
  target?: Target;
  commit = "";
  repo = "";
  workingTree = false;
  // The user's own PR with its branch checked out: threads sit on the real files, as edited, while
  // the PR's sides still come from git, since local edits and fix commits are not on GitHub yet.
  onBranch = false;

  private readonly changed = new vscode.EventEmitter<void>();
  readonly onDidChange = this.changed.event;
  private readonly seenChanged = new vscode.EventEmitter<void>();
  readonly onDidChangeSeen = this.seenChanged.event;
  private readonly controller: vscode.CommentController;
  private readonly threads = new Map<string, vscode.CommentThread>();
  private readonly signatures = new Map<string, string>();
  private questions: LineQuestion[] = [];
  private readonly commits = new Map<string, DiffFile[]>();
  private readonly disposables: vscode.Disposable[] = [];
  private timer?: NodeJS.Timeout;
  private marks: { uri: vscode.Uri; range: vscode.Range; kind: Mark }[] = [];
  private posts = Number.MAX_SAFE_INTEGER;
  private cleanUpAfterPost = false;
  readonly posted = new Map<string, { url: string; pending: boolean }>();
  private readonly styles = new Map<Mark, vscode.TextEditorDecorationType>();
  private polling?: NodeJS.Timeout;
  private seenStore?: hunks.Seen;
  private doneStore?: hunks.Seen;
  private readStore?: hunks.Seen;
  private dismissedStore?: hunks.Seen;
  // The unread answer each editor thread shows, and those being read right now.
  private answers = new Map<string, string>();
  private readonly reading = new Map<string, NodeJS.Timeout>();
  // What changed from the reviewed commit to the PR's head, for "Since your review".
  delta?: { from: string; to: string; files: DiffFile[] };
  private deltaLoading?: string;
  // A box on the first line of each hunk: empty while unseen, ticked once seen. Only a picture:
  // VS Code gives extensions no clicks in the gutter, so the line number's menu toggles it.
  private readonly boxUnseen = vscode.window.createTextEditorDecorationType({
    gutterIconPath: vscode.Uri.file(path.join(__dirname, "..", "media", "hunk-unseen.svg")), gutterIconSize: "contain",
  });
  private readonly boxSeen = vscode.window.createTextEditorDecorationType({
    gutterIconPath: vscode.Uri.file(path.join(__dirname, "..", "media", "hunk-seen.svg")), gutterIconSize: "contain",
  });
  private readonly unseenStyle = vscode.window.createTextEditorDecorationType({
    isWholeLine: true,
    borderColor: new vscode.ThemeColor("charts.orange"),
    borderStyle: "dotted",
    borderWidth: "0 0 0 2px",
    overviewRulerColor: new vscode.ThemeColor("charts.orange"),
    overviewRulerLane: vscode.OverviewRulerLane.Left,
  });
  private syncing?: Promise<void>;
  private fetched = 0;
  private again = false;
  // The last selection sent with a question, so one left behind is not sent with every later one.
  private sentSelection = "";

  constructor(readonly backend: Backend, private readonly context: vscode.ExtensionContext) {
    this.name = path.basename(backend.dir);
    this.controller = vscode.comments.createCommentController("review", `Review ${this.name}`);
    this.controller.options = { prompt: "Comment or ask the agent", placeHolder: "Draft a comment or ask about these lines" };
    this.controller.commentingRangeProvider = {
      provideCommentingRanges: (document) => this.commentingRanges(document),
    };
    const watcher = vscode.workspace.createFileSystemWatcher(new vscode.RelativePattern(vscode.Uri.file(backend.dir), "*"));
    const touched = (uri: vscode.Uri) => {
      if (/^(comments\.md|threads\.md|threads\.jsonl|chat\.jsonl|pr\.diff|pr\.json|summary\.md)$/.test(path.basename(uri.fsPath))) {
        this.schedule();
      }
    };
    watcher.onDidChange(touched, null, this.disposables);
    watcher.onDidCreate(touched, null, this.disposables);
    this.disposables.push(watcher, this.controller, this.changed, this.seenChanged);
    for (const [kind, color] of Object.entries(MARK_COLOR) as [Mark, string][]) {
      const style = vscode.window.createTextEditorDecorationType({
        isWholeLine: true,
        backgroundColor: `${color}1f`,
        borderColor: color,
        borderStyle: "solid",
        borderWidth: "0 0 0 3px",
        overviewRulerColor: color,
        overviewRulerLane: vscode.OverviewRulerLane.Right,
      });
      this.styles.set(kind, style);
      this.disposables.push(style);
    }
    this.disposables.push(this.unseenStyle, this.boxUnseen, this.boxSeen);
    vscode.window.onDidChangeVisibleTextEditors(() => {
      this.decorate();
      this.watchReading();
    }, null, this.disposables);
    vscode.window.onDidChangeTextEditorVisibleRanges(() => this.watchReading(), null, this.disposables);
    vscode.window.onDidChangeWindowState(() => this.watchReading(), null, this.disposables);
    vscode.workspace.onDidSaveTextDocument((document) => {
      if (document.uri.scheme === "file") this.editedSoon(document.uri);
    }, null, this.disposables);
    vscode.window.onDidChangeWindowState((window) => {
      if (window.focused && this.repo) this.editedSoon(vscode.Uri.file(path.join(this.repo, "x")));
    }, null, this.disposables);
    // Threads resolved on github.com or by the agent change no local file; reread on return.
    vscode.window.onDidChangeWindowState((window) => {
      if (!window.focused || !this.target || this.target.local || Date.now() - this.fetched < 30000) return;
      void this.sync(true).catch((error) => log(`refresh: ${error.message}`));
    }, null, this.disposables);
    // The server stops 10 minutes after the last request; a minute's ping keeps it while open.
    this.timer = setInterval(() => void this.backend.ping().catch(() => undefined), 60000);
  }

  dispose(): void {
    this.seenStore?.dispose();
    this.doneStore?.dispose();
    this.readStore?.dispose();
    this.dismissedStore?.dispose();
    for (const timer of this.reading.values()) clearTimeout(timer);
    clearInterval(this.timer);
    clearInterval(this.polling);
    clearTimeout(this.localTimer);
    this.repoWatcher?.dispose();
    for (const thread of this.threads.values()) thread.dispose();
    this.threads.clear();
    for (const item of this.disposables) item.dispose();
  }

  async load(): Promise<void> {
    await this.backend.start();
    this.state = await this.backend.state();
    const front = this.state.comments || this.state.threads;
    this.commit = front?.commit || "";
    this.target = parseTarget(front?.target || "");
    await this.findRepo();
    log(`open ${this.backend.dir} repo ${this.repo} session ${this.sessionId() || "-"}`);
    await this.sync(true);
    void this.attachTerminal().catch((error) => log(`terminal: ${error.message}`));
  }

  // Bring the agent's session up in a terminal when no TUI shows it, so the questions asked
  // from here are answered somewhere the user can follow.
  attachTerminal(force = false): Promise<void> {
    if (force) return this.attach(true);
    // One automatic attempt at a time, so opening and asking right away start one terminal.
    this.attaching ??= this.attach(false).finally(() => { this.attaching = undefined; });
    return this.attaching;
  }

  private attaching?: Promise<void>;

  private async attach(force: boolean): Promise<void> {
    const config = vscode.workspace.getConfiguration("review");
    if (!force && (this.agent() !== "opencode" || !config.get<boolean>("openTerminal"))) return;
    const session = force ? await this.session(!this.sessionId()) : this.sessionId() || await this.session();
    if (!session) {
      log("terminal: no opencode session known for this review");
      // The PR's own session is made with its first question; until then there is none to show.
      if (!force && !this.own && !this.unreviewed) {
        void vscode.window.showInformationMessage(`Review: which opencode session runs ${this.name}?`, "Choose Session")
          .then((answer) => answer && this.attachTerminal(true));
      }
      return;
    }
    const command = config.get<string>("opencode") || "opencode";
    const info = await opencode.sessionInfo(command, session).catch(() => undefined);
    const directory = info?.location?.directory && fs.existsSync(info.location.directory) ? info.location.directory : this.repo;
    const open = await terminal.isOpen(command, session, directory);
    log(`terminal: ${session} ${open ? `already open (${open})` : "not open"}`);
    if (open && !force) return;
    if (open) {
      const again = await vscode.window.showInformationMessage(
        `The opencode session is already open (${open}).`, "Open Another Terminal");
      if (again !== "Open Another Terminal") return;
    }
    terminal.open(command, session, directory, log);
  }

  private async matches(dir: string): Promise<boolean> {
    if (!(await gitx.isRepo(dir))) return false;
    if (!this.target || this.target.local) return true;
    return !!(await gitx.remoteFor(dir, this.target.slug)) || (!!this.commit && await gitx.hasCommit(dir, this.commit));
  }

  private async findRepo(): Promise<void> {
    const remembered = this.context.workspaceState.get<string>(`repo:${this.backend.dir}`);
    const candidates = [...new Set([...folders(), remembered])]
      .filter((dir): dir is string => !!dir && fs.existsSync(dir));
    const usable: string[] = [];
    for (const dir of candidates) if (await this.matches(dir)) usable.push(dir);
    // A checkout at the head gives real files, so language features work in the diff.
    let found: string | undefined;
    for (const dir of usable) {
      if (this.commit && (await gitx.head(dir).catch(() => "")) === this.commit) {
        found = dir;
        break;
      }
    }
    found = found || usable.find((dir) => folders().includes(dir)) || usable[0];
    if (!found) found = await this.pickRepo();
    if (!found) throw new Error("no checkout for this review");
    await this.useRepo(found);
  }

  async pickRepo(): Promise<string | undefined> {
    const items: (vscode.QuickPickItem & { id: string })[] = [];
    if (this.target && !this.target.local) {
      items.push({
        id: "worktree",
        label: "$(git-branch) Check out the PR head temporarily",
        detail: "A worktree of a local clone in a new window, removed once that window is closed",
      });
    }
    items.push({ id: "folder", label: "$(folder) Choose a checkout...", detail: "A clone of the repository; the head is read from git if it is elsewhere" });
    const picked = await vscode.window.showQuickPick(items, {
      title: `Where is the code of ${this.target?.slug ? `${this.target.slug}#${this.target.number}` : this.name}?`,
      ignoreFocusOut: true,
    });
    if (picked?.id === "worktree") return this.worktree();
    if (picked?.id !== "folder") return undefined;
    const chosen = await vscode.window.showOpenDialog({
      canSelectFolders: true, canSelectFiles: false, canSelectMany: false,
      openLabel: "Use for review", title: `Checkout of ${this.target?.slug || this.name}`,
    });
    return chosen?.[0]?.fsPath;
  }

  async worktree(): Promise<string | undefined> {
    const tree = await headWorktree(this.context, this.backend.dir, [this.repo, ...folders()].filter(Boolean));
    if (tree && !folders().includes(tree)) await openWindow(this.context, tree, this.backend.dir);
    return tree;
  }

  async useRepo(dir: string): Promise<void> {
    if (!(await gitx.isRepo(dir))) throw new Error(`${dir} is not a git checkout`);
    this.repo = dir;
    await this.context.workspaceState.update(`repo:${this.backend.dir}`, dir);
    if (this.commit && !(await gitx.hasCommit(dir, this.commit)) && this.target && !this.target.local) {
      // The head is often only on the PR's ref, which a plain fetch of the base does not bring.
      const url = `https://${this.target.host}/${this.target.slug}.git`;
      await vscode.window.withProgress(
        { location: vscode.ProgressLocation.Notification, title: `Fetching ${requestName(this.target)} head` },
        () => gitx.git(dir, ["fetch", "--no-tags", url, headRef(this.target!)]),
      );
    }
    const local = !!this.target?.local;
    this.workingTree = local || (!!this.commit && (await gitx.head(dir).catch(() => "")) === this.commit);
    this.onBranch = false;
    if (this.own) {
      let branch = "";
      try {
        branch = JSON.parse(fs.readFileSync(path.join(this.backend.dir, "pr.json"), "utf-8")).headRefName || "";
      } catch {
        // No pr.json: the PR's sides only.
      }
      const current = (await gitx.git(dir, ["rev-parse", "--abbrev-ref", "HEAD"]).catch(() => "")).trim();
      this.onBranch = !!branch && current === branch;
    }
    this.commits.clear();
    this.live = undefined;
    this.trees = undefined;
    this.watchRepo();
    this.changed.fire();
  }

  // Edits by an agent or another editor; saves in this window come as events of their own.
  private watchRepo(): void {
    this.repoWatcher?.dispose();
    this.repoWatcher = undefined;
    // Outside the window's folders this would be a recursive watcher of its own.
    if (!folders().includes(this.repo)) return;
    const watcher = vscode.workspace.createFileSystemWatcher(new vscode.RelativePattern(vscode.Uri.file(this.repo), "**/*"));
    for (const event of [watcher.onDidChange, watcher.onDidCreate, watcher.onDidDelete]) event((uri) => this.editedSoon(uri));
    this.repoWatcher = watcher;
  }

  private editedSoon(uri: vscode.Uri): void {
    const filePath = this.pathOf(uri);
    if (!filePath || /^\.git(\/|$)/.test(filePath) || this.localTimer) return;
    this.localTimer = setTimeout(() => {
      this.localTimer = undefined;
      const before = JSON.stringify([this.files, this.edits, this.headEdits, this.localChanges]);
      void this.readLocal().then(() => {
        if (JSON.stringify([this.files, this.edits, this.headEdits, this.localChanges]) === before) return;
        this.renderThreads();
        this.changed.fire();
      });
    }, 500);
  }

  // The local edits, as if they were committed on top of what is reviewed.
  private readLocal(): Promise<void> {
    const run = this.localQueue.then(() => this.readLocalNow()).catch((error) => {
      log(`local changes: ${error.message}`);
      this.live = undefined;
      this.noLocal();
    });
    this.localQueue = run;
    return run;
  }

  private noLocal(): void {
    this.files = this.reviewed;
    this.edits = [];
    this.headEdits = undefined;
    this.localChanges = undefined;
  }

  private async readLocalNow(): Promise<void> {
    this.live = await this.findLive();
    if (!this.live) {
      this.noLocal();
      return;
    }
    const { head, base } = this.live.trees;
    const pushed = this.target?.local ? undefined : this.prHead();
    const forge = pushed && pushed !== this.commit && await gitx.hasCommit(this.repo, pushed) ? pushed : undefined;
    const revs = [head, base, forge].filter((rev): rev is string => !!rev);
    const found = await local.changes(this.repo, revs);
    this.edits = found[0];
    // The stored diff has another base than the rewritten branch, so none of it can be kept.
    this.files = !base ? this.reviewed : this.live.rewritten ? found[1] : local.merge(this.reviewed, this.edits, found[1]);
    // With a head this checkout does not have, the threads' lines cannot be followed.
    this.headEdits = forge ? found[found.length - 1] : pushed && pushed !== this.commit ? undefined : this.edits;
    // Edits that were pushed meanwhile are GitHub's, not local ones.
    const onTop = forge && await gitx.isAncestor(this.repo, forge, "HEAD");
    const files = onTop ? this.headEdits! : this.edits;
    this.localChanges = files.length ? { from: onTop ? forge : head, files } : undefined;
  }

  private async findLive(): Promise<Review["live"]> {
    if (!this.commit || !this.repo) return undefined;
    const head = await gitx.head(this.repo).catch(() => "");
    const ref = (await gitx.git(this.repo, ["rev-parse", "--abbrev-ref", "HEAD"]).catch(() => "")).trim();
    if (!this.target?.local) this.workingTree = head === this.commit;
    if (head !== this.commit) {
      // Commits made on top of the reviewed one, but not some later branch that contains it.
      const same = this.target?.local || this.live?.ref === ref || worktrees.isTemporary(this.repo)
        || (ref !== "HEAD" && ref === this.headBranch());
      if (!same) return undefined;
      if (!(await gitx.isAncestor(this.repo, this.commit, "HEAD"))) return this.findRewritten(head, ref);
    }
    const key = [this.repo, this.commit, this.diffVersion].join("\0");
    if (this.trees?.key !== key) {
      const trees = await local.trees(this.repo, this.commit, path.join(this.backend.dir, "pr.diff"), !!this.target?.local);
      if (!trees?.base) log(`local changes: pr.diff does not apply to ${this.commit.slice(0, 7)}`);
      this.trees = { key, trees };
    }
    return this.trees.trees && { ref, trees: this.trees.trees };
  }

  // The PR was rebased or amended since the review. Only once its new head is here too: before
  // that, a checkout without the reviewed commit could as well be an outdated one.
  private async findRewritten(head: string, ref: string): Promise<Review["live"]> {
    const pushed = this.target?.local ? undefined : this.prHead();
    if (!pushed || pushed === this.commit || !(await gitx.isAncestor(this.repo, pushed, "HEAD"))) return undefined;
    const key = [this.repo, this.commit, "rewritten", head].join("\0");
    if (this.trees?.key !== key) {
      const base = await this.mergeBase();
      if (!base) log(`local changes: no merge base of ${head.slice(0, 7)} with the PRs base branch`);
      this.trees = { key, trees: base ? { head: this.commit, base } : undefined };
    }
    return this.trees.trees && { ref, trees: this.trees.trees, rewritten: true };
  }

  // Where HEAD left the PR's base branch. A stacked PR moves on to the default branch once the one
  // below it is merged, which the stored base does not know; the later of the two is the base.
  private async mergeBase(): Promise<string | undefined> {
    const remote = this.target && await gitx.remoteFor(this.repo, this.target.slug);
    if (!remote) return undefined;
    const branch = this.prField("baseRefName");
    let found: string | undefined;
    for (const name of [branch, "HEAD"].filter(Boolean)) {
      const base = (await gitx.git(this.repo, ["merge-base", "HEAD", `refs/remotes/${remote}/${name}`]).catch(() => "")).trim();
      if (base && (!found || await gitx.isAncestor(this.repo, found, base))) found = base;
    }
    return found;
  }

  // Undo everything a diff shows of a file: the PR's changes to it, or only the local ones.
  async revertFile(filePath: string, onlyLocal: boolean): Promise<void> {
    const from = onlyLocal ? this.localChanges?.from : this.live?.trees.base;
    const file = (onlyLocal ? this.localChanges?.files : this.files)?.find((item) => item.path === filePath);
    if (!from || !file) {
      throw new Error(`${filePath} cannot be reverted: ${this.repo} is not on the reviewed branch`);
    }
    const paths = [...new Set([file.old, file.path])];
    const target = (name: string) => vscode.Uri.file(path.join(this.repo, name));
    if (vscode.workspace.textDocuments.some((document) => document.isDirty && paths.some((name) => document.uri.toString() === target(name).toString()))) {
      throw new Error(`${filePath} has unsaved changes; save it first`);
    }
    const answer = await vscode.window.showWarningMessage(
      onlyLocal ? `Discard your local changes to ${filePath}?` : `Revert every change to ${filePath}?`,
      { modal: true, detail: onlyLocal ? "The file goes back to what the review or the PR has. Uncommitted changes to it are lost."
        : "The file goes back to what it was before the PR, in your checkout only. Uncommitted changes to it are lost." },
      "Revert");
    if (answer !== "Revert") return;
    for (const name of paths) {
      const listed = (await gitx.git(this.repo, ["--literal-pathspecs", "ls-tree", "--name-only", "-z", "--full-tree", from, "--", name])).length > 0;
      if (listed) {
        await gitx.git(this.repo, ["--literal-pathspecs", "restore", `--source=${from}`, "--worktree", "--", name]);
      } else if (!listed && fs.existsSync(target(name).fsPath)) {
        await vscode.workspace.fs.delete(target(name), { useTrash: true });
      }
    }
    await this.sync(false);
  }

  private headBranch(): string {
    return this.prField("headRefName");
  }

  private prField(name: string): string {
    try {
      return JSON.parse(fs.readFileSync(path.join(this.backend.dir, "pr.json"), "utf-8"))[name] || "";
    } catch {
      // A local review has no pr.json.
      return "";
    }
  }

  // Where reviewed lines are in the checkout's file now; `edits` is what moved them.
  private nowAt(filePath: string, line: number, edits: DiffFile[] | undefined = this.edits): number {
    if (!this.live) return line;
    return local.toWorking(edits?.find((file) => file.old === filePath), line);
  }

  // The reviewed lines behind lines of the editor, unless those are a local edit.
  private reviewedAt(filePath: string, line: number): number | undefined {
    if (!this.live) return line;
    return local.toReviewed(this.edits.find((file) => file.path === filePath), line);
  }

  isEdited(filePath: string): boolean {
    return !!this.localChanges?.files.some((file) => file.path === filePath);
  }

  // Whether GitHub's diff has the file, and so a viewed flag for it.
  isReviewed(filePath: string): boolean {
    return this.reviewed.some((file) => file.path === filePath);
  }

  async openLocal(filePath?: string): Promise<void> {
    const found = this.localChanges;
    if (!found) {
      void vscode.window.showInformationMessage("Review: no local changes.");
      return;
    }
    const sides = (file: DiffFile): [vscode.Uri, vscode.Uri] => [
      this.virtual(file.old, "new", `blob:${found.from}`),
      file.status === "deleted" ? this.virtual(file.path, "new", `blob:${EMPTY_TREE}`) : vscode.Uri.file(path.join(this.repo, file.path)),
    ];
    const one = filePath && found.files.find((file) => file.path === filePath);
    if (one) {
      await vscode.commands.executeCommand("vscode.diff", ...sides(one), `${path.basename(one.path)} (local changes)`, { preview: true });
      return;
    }
    await vscode.commands.executeCommand("vscode.changes", "Local changes",
      found.files.map((file) => [vscode.Uri.file(path.join(this.repo, file.path)), ...sides(file)]));
  }

  schedule(): void {
    if (this.syncing) {
      this.again = true;
      return;
    }
    this.syncing = this.sync(false).catch((error) => {
      void vscode.window.showWarningMessage(`Review: ${error.message}`);
    }).finally(() => {
      this.syncing = undefined;
      if (this.again) {
        this.again = false;
        this.schedule();
      }
    });
  }

  async sync(withGitHub: boolean): Promise<void> {
    const [state, diff, chat] = await Promise.all([this.backend.state(), this.backend.diff(), this.backend.chat()]);
    this.state = state;
    this.reviewed = diff.files;
    this.diffVersion = diff.version;
    // A new answer to Post means the review changed on GitHub; read it again.
    const posts = chat.messages.filter((m) => m.about === "post" && m.role === "assistant").length;
    if (posts > this.posts) {
      withGitHub = true;
      if (this.cleanUpAfterPost) {
        this.cleanUpAfterPost = false;
        log(`posted; removing the checkout of ${this.name}`);
        setTimeout(() => void this.cleanUp(false).catch((error) => {
          log(`clean up: ${error.message}`);
          void vscode.window.showWarningMessage(`Review: ${error.message}`);
        }), 1500);
      }
    }
    this.posts = posts;
    this.chat = chat;
    if (withGitHub && this.target && !this.target.local) {
      this.fetched = Date.now();
      const github: GitHubState = await this.backend.github().catch((error) => ({ enabled: true, error: String(error.message) }));
      // A failed reread must not take the threads already shown away.
      if (github.error && this.github.pr) log(`github: ${github.error}`);
      else this.github = github;
      this.seenFromViewed();
    }
    await this.readLocal();
    this.renderThreads();
    this.pollWhilePending();
    void this.loadDelta().catch((error) => log(`since review: ${error.message}`));
    void vscode.commands.executeCommand("setContext", "review.canPost", !!this.target && !this.target.local);
    void vscode.commands.executeCommand("setContext", "review.unreviewed", this.unreviewed);
    this.changed.fire();
  }

  file(filePath: string): DiffFile | undefined {
    return this.files.find((file) => file.path === filePath);
  }

  // Whether the right side of the review's diffs is the checkout's files, and so can be edited.
  get checkedOut(): boolean {
    return this.workingTree || this.onBranch || !!this.live;
  }

  rightUri(filePath: string): vscode.Uri {
    const file = this.file(filePath);
    if (this.checkedOut && file?.status !== "deleted") return vscode.Uri.file(path.join(this.repo, filePath));
    return this.virtual(filePath, "new", "pr");
  }

  leftUri(filePath: string, rev = "pr"): vscode.Uri {
    return this.virtual(filePath, "old", rev);
  }

  virtual(filePath: string, side: "old" | "new", rev: string): vscode.Uri {
    return vscode.Uri.from({
      scheme: SCHEME,
      path: "/" + filePath,
      query: new URLSearchParams({ dir: this.backend.dir, side, rev }).toString(),
    });
  }

  // Content for review-file: URIs, the sides of the PR's and its commits' diffs.
  async content(uri: vscode.Uri): Promise<string> {
    const query = new URLSearchParams(uri.query);
    const filePath = uri.path.replace(/^\//, "");
    const rev = query.get("rev") || "pr";
    const side = query.get("side");
    if (rev === "pr") {
      const file = this.file(filePath);
      if (!file) return "";
      const base = this.live?.trees.base;
      if (side === "old" && base) {
        return file.status === "added" ? "" : (await gitx.show(this.repo, base, file.old || filePath)) ?? "";
      }
      const newText = file.status === "deleted" ? "" : await this.headText(filePath);
      return side === "new" ? newText : gitx.oldSide(file, newText);
    }
    if (rev.startsWith("blob:")) {
      return (await gitx.show(this.repo, rev.slice(5), filePath)) ?? "";
    }
    if (rev === "delta") {
      const delta = await this.backend.delta(filePath);
      const file = delta.files.find((item) => item.path === filePath) || delta.files[0];
      const newText = await this.headText(filePath);
      return side === "new" || !file ? newText : gitx.oldSide(file, newText);
    }
    const files = await this.commitFiles(rev);
    const file = files.find((item) => item.path === filePath);
    if (!file) return "";
    const newText = file.status === "deleted" ? "" : (await gitx.show(this.repo, rev, filePath)) ?? "";
    return side === "new" ? newText : gitx.oldSide(file, newText);
  }

  private async headText(filePath: string): Promise<string> {
    // A PR's head is its commit, whatever was edited in the checkout since.
    if (this.target?.local) {
      try {
        return await fs.promises.readFile(path.join(this.repo, filePath), "utf-8");
      } catch {
        return "";
      }
    }
    return (await gitx.show(this.repo, this.commit, filePath)) ?? "";
  }

  async commitFiles(sha: string): Promise<DiffFile[]> {
    let files = this.commits.get(sha);
    if (!files) {
      files = (await this.backend.commit(sha)).files;
      this.commits.set(sha, files);
    }
    return files;
  }

  async openDiff(filePath: string, line?: number): Promise<void> {
    const file = this.file(filePath);
    const title = `${path.basename(filePath)} (${file?.status === "added" ? "added" : file?.status === "deleted" ? "deleted" : "review"})`;
    const options: vscode.TextDocumentShowOptions = { preview: true };
    if (line) options.selection = new vscode.Range(line - 1, 0, line - 1, 0);
    await vscode.commands.executeCommand("vscode.diff", this.leftUri(filePath), this.rightUri(filePath), title, options);
  }

  get forge(): string {
    return forgeName(this.target);
  }

  // GitHub or GitLab links in the review's text, rewritten to open here.
  readonly links = (text: string): string => localize(text, {
    slug: this.target?.local ? "" : this.target?.slug || "",
    number: this.target?.number || "",
    host: this.target?.host || "github.com",
    gitlab: !!this.target?.gitlab,
    paths: this.files.map((file) => file.path),
  });

  // The objects a link names may be older heads; fetch them once when they are missing.
  async ensure(...shas: string[]): Promise<string[]> {
    const full: string[] = [];
    for (const sha of shas) {
      if (!(await gitx.hasCommit(this.repo, sha)) && this.target && !this.target.local) {
        await gitx.git(this.repo, ["fetch", "--no-tags", `https://${this.target.host}/${this.target.slug}.git`, sha]).catch(() => undefined);
      }
      full.push((await gitx.git(this.repo, ["rev-parse", `${sha}^{commit}`]).catch(() => { throw new Error(`commit ${sha} is not in ${this.repo}`); })).trim());
    }
    return full;
  }

  async openBlob(sha: string, filePath: string, line?: number): Promise<void> {
    const [full] = await this.ensure(sha);
    const uri = full === this.commit ? this.rightUri(filePath) : this.virtual(filePath, "new", `blob:${full}`);
    const document = await vscode.workspace.openTextDocument(uri);
    const options: vscode.TextDocumentShowOptions = { preview: true };
    const at = line && full === this.commit ? this.nowAt(filePath, line) : line;
    if (at) options.selection = new vscode.Range(at - 1, 0, at - 1, 0);
    await vscode.window.showTextDocument(document, options);
  }

  async openRange(from: string, to: string, title?: string): Promise<void> {
    const [a, b] = await this.ensure(from, to);
    const names = (await gitx.git(this.repo, ["diff", "--name-only", "--no-renames", a, b])).split("\n").filter(Boolean);
    const resources = names.map((name) => [vscode.Uri.file(path.join(this.repo, name)),
      this.virtual(name, "new", `blob:${a}`),
      b === this.commit ? this.rightUri(name) : this.virtual(name, "new", `blob:${b}`)]);
    if (!resources.length) {
      void vscode.window.showInformationMessage(`Review: no file changed between ${a.slice(0, 7)} and ${b.slice(0, 7)}.`);
      return;
    }
    await vscode.commands.executeCommand("vscode.changes", title || `Changes ${a.slice(0, 7)}..${b.slice(0, 7)}`, resources);
  }

  // Hunks marked seen, per PR, shared by every review of it and every window.
  private get storeId(): string {
    return this.target && !this.target.local ? `${this.target.host}-${this.target.slug}-${this.target.number}` : `local-${this.backend.dir}`;
  }

  // Threads the user settled for themselves, kept here only: GitHub never hears of it. Every
  // comment there at the time is recorded, so a later one by someone else reopens the thread.
  private get done(): hunks.Seen {
    if (!this.doneStore) {
      this.doneStore = new hunks.Seen(this.storeId, "done");
      this.doneStore.onDidChange(() => {
        this.renderThreads();
        this.changed.fire();
      }, null, this.disposables);
    }
    return this.doneStore;
  }

  isDone(thread: GhThread): boolean {
    const viewer = this.github.pr?.viewer;
    return !!thread.comments.length && this.done.has(thread.comments[0].url)
      && thread.comments.every((comment, index) => !index || comment.author === viewer || this.done.has(comment.url));
  }

  toggleDone(target: ThreadTarget): void {
    const found = this.targetThread(target);
    if (!found) throw new Error(`this thread is not on ${this.forge}`);
    this.markRead(this.unreadAnswer(this.talkKeys(found)));
    this.done.set(found.comments.map((comment) => comment.url), !this.isDone(found));
  }

  get seen(): hunks.Seen {
    if (!this.seenStore) {
      this.seenStore = new hunks.Seen(this.storeId);
      // Not onDidChange: that also re-renders the diff documents, which a mark does not touch.
      this.seenStore.onDidChange(() => {
        this.decorate();
        this.seenChanged.fire();
      }, null, this.disposables);
      // Hunks an agent or another window marked: keep the files' GitHub "viewed" flags in step.
      this.seenStore.onDidChangeOutside((keys) => {
        void this.syncViewed(keys).catch((error) => log(`viewed: ${error.message}`));
      }, null, this.disposables);
    }
    return this.seenStore;
  }

  // The hunks of the PR's diff, or of the changes since the review, that a document shows on its
  // new side.
  spansFor(uri: vscode.Uri): { kind: "pr" | "delta"; spans: hunks.Span[] } | undefined {
    const filePath = this.pathOf(uri);
    if (!filePath) return undefined;
    if (uri.scheme === SCHEME) {
      const query = new URLSearchParams(uri.query);
      if (query.get("dir") !== this.backend.dir || query.get("side") !== "new") return undefined;
      if (this.delta && query.get("rev") === `blob:${this.delta.to}`) {
        const file = this.delta.files.find((f) => f.path === filePath);
        return file ? { kind: "delta", spans: hunks.spans(file) } : undefined;
      }
    }
    if (uri.toString() !== this.rightUri(filePath).toString()) return undefined;
    const file = this.file(filePath);
    return file ? { kind: "pr", spans: hunks.spans(file) } : undefined;
  }

  // Where a line on the left of the PR's diff is now; undefined for a line shown as it is.
  sourceLine(uri: vscode.Uri, line: number): { uri: vscode.Uri; line: number } | undefined {
    const query = new URLSearchParams(uri.query);
    if (uri.scheme !== SCHEME || query.get("side") !== "old" || query.get("rev") !== "pr" || query.get("dir") !== this.backend.dir) return undefined;
    const file = this.file(this.pathOf(uri)!);
    return !file || file.status === "deleted" ? undefined : { uri: this.rightUri(file.path), line: local.toWorking(file, line) };
  }

  // The changed file, and its hunk, that a line of any editor is at.
  placeAt(uri: vscode.Uri, line: number): { path: string; hunk?: { key: string; index: number } } | undefined {
    const filePath = this.pathOf(uri);
    const file = filePath ? this.file(filePath) : undefined;
    if (!file) return undefined;
    const query = new URLSearchParams(uri.scheme === SCHEME ? uri.query : "");
    if (uri.scheme === SCHEME && query.get("dir") !== this.backend.dir) return undefined;
    const all = hunks.spans(file);
    const found = (index: number) => (all[index] ? { path: file.path, hunk: { key: all[index].key, index } } : { path: file.path });
    if (query.get("side") === "old" && query.get("rev") === "pr") return found(hunks.indexAt(file, line, "old"));
    const shown = this.spansFor(uri);
    if (shown?.kind === "pr") return found(hunks.indexAt(file, line, "new"));
    const delta = shown && this.delta?.files.find((f) => f.path === file.path);
    const key = delta && shown.spans[hunks.indexAt(delta, line, "new")]?.key;
    return found(key ? all.findIndex((span) => span.key === key) : -1);
  }

  allSpans(kind: "pr" | "delta"): hunks.Span[] {
    const files = kind === "pr" ? this.files : this.delta?.files || [];
    return files.flatMap((file) => hunks.spans(file));
  }

  unseen(kind: "pr" | "delta", filePath?: string): number {
    return this.allSpans(kind).filter((span) => (!filePath || span.path === filePath) && !this.seen.has(span.key)).length;
  }

  // The hunk on a line of a review diff, from the line number's menu.
  toggleAt(uri: vscode.Uri, line: number): void {
    const spans = this.spansFor(uri)?.spans || [];
    const span = spans.find((s) => line >= s.start && line <= s.end) || [...spans].reverse().find((s) => s.start <= line);
    if (!span) throw new Error("no hunk of the review on this line");
    this.markSeen([span.key], !this.seen.has(span.key));
  }

  markSeen(keys: string[], seen: boolean): void {
    if (!keys.length) return;
    this.seen.set(keys, seen);
    void this.syncViewed(keys).catch((error) => log(`viewed: ${error.message}`));
  }

  // A file whose hunks are all seen is viewed on GitHub; one with an unseen hunk is not.
  private async syncViewed(keys: string[]): Promise<void> {
    if (!this.github.enabled || !this.github.seen) return;
    const touched = new Set(this.allSpans("pr").filter((span) => keys.includes(span.key)).map((span) => span.path).filter((p) => this.isReviewed(p)));
    let changed = false;
    for (const filePath of touched) {
      const viewed = this.github.seen[filePath]?.state === "VIEWED";
      const all = this.unseen("pr", filePath) === 0;
      if (all !== viewed) {
        await this.backend.seen(filePath, all);
        changed = true;
      }
    }
    if (changed) {
      this.github = await this.backend.github();
      this.seenChanged.fire();
    }
  }

  // A file viewed on GitHub has all its hunks seen. Recorded, not only shown, so the hunks stay
  // seen when GitHub drops the flag because the file changed: only the changed hunks are new.
  private seenFromViewed(): void {
    const viewed = new Set(Object.entries(this.github.seen || {}).filter(([, s]) => s.state === "VIEWED").map(([p]) => p));
    // Only what was on GitHub to view: a local edit stays unseen.
    const keys = this.reviewed.flatMap((file) => hunks.spans(file)).filter((span) => viewed.has(span.path) && !this.seen.has(span.key)).map((span) => span.key);
    if (keys.length) this.seen.set(keys, true);
  }

  // Ticking a file viewed marks its hunks seen; unticking marks them unseen.
  markFileViewed(filePath: string, viewed: boolean): void {
    const keys = this.allSpans("pr").filter((span) => span.path === filePath).map((span) => span.key);
    if (keys.length) this.seen.set(keys, viewed);
  }

  async loadDelta(): Promise<void> {
    const head = this.prHead();
    if (!head || head === this.commit || !this.repo) {
      this.delta = undefined;
      return;
    }
    if (this.delta?.to === head || this.deltaLoading === head) return;
    this.deltaLoading = head;
    try {
      const [a, b] = await this.ensure(this.commit, head);
      const text = await gitx.git(this.repo, ["diff", "--no-renames", "--no-color", "-U3", a, b]);
      this.delta = { from: a, to: b, files: hunks.parseUnified(text) };
      this.decorate();
      this.changed.fire();
    } finally {
      this.deltaLoading = undefined;
    }
  }

  async openHunkByKey(key: string): Promise<void> {
    const span = this.allSpans("pr").find((s) => s.key === key);
    if (span) await this.openHunk("pr", span);
  }

  private async openHunk(kind: "pr" | "delta", span: hunks.Span): Promise<void> {
    await this.openMulti(kind, { path: span.path, line: span.start });
  }

  // The next unseen hunk after the cursor, in file order, wrapping around; optionally marking the
  // hunk at the cursor seen first. Without a review diff in front, it starts at the top of `kind`.
  async nextUnseen(kind?: "pr" | "delta", markCurrent = false, after?: string): Promise<void> {
    const editor = vscode.window.activeTextEditor;
    const here = editor ? this.spansFor(editor.document.uri) : undefined;
    const mode = kind || here?.kind || "pr";
    const all = this.allSpans(mode);
    let index = -1;
    if (after) {
      // From a button on a hunk: that hunk, wherever the cursor is.
      index = all.findIndex((span) => span.key === after);
      if (markCurrent && index >= 0) this.markSeen([after], true);
    } else if (here && here.kind === mode && editor) {
      const filePath = this.pathOf(editor.document.uri)!;
      const line = editor.selection.active.line + 1;
      const inFile = all.filter((span) => span.path === filePath);
      const current = inFile.find((span) => line >= span.start && line <= span.end)
        || [...inFile].reverse().find((span) => span.start <= line);
      if (markCurrent && current) this.markSeen([current.key], true);
      index = current ? all.indexOf(current) : all.findIndex((span) => span.path === filePath) - 1;
    }
    for (let step = 1; step <= all.length; step++) {
      const span = all[(index + step + all.length) % all.length];
      if (!this.seen.has(span.key)) {
        await this.openHunk(mode, span);
        return;
      }
    }
    void vscode.window.showInformationMessage(mode === "pr"
      ? `Review: every hunk of ${this.name} is seen.` : "Review: every change since your review is seen.");
  }

  // The PR's head on GitHub now, and the commits pushed since the reviewed one.
  prHead(): string | undefined {
    const commits = this.github.pr?.commits || [];
    return commits.length ? commits[commits.length - 1].sha : undefined;
  }

  newCommits(): string[] {
    const commits = (this.github.pr?.commits || []).map((c) => c.sha);
    const at = commits.indexOf(this.commit);
    return at < 0 ? [] : commits.slice(at + 1);
  }

  // What changed on the PR since the commit this review read, without reviewing again.
  async openSinceReview(): Promise<void> {
    const head = this.prHead();
    if (!head || head === this.commit) {
      void vscode.window.showInformationMessage(`Review: nothing was pushed to ${this.name} since the reviewed commit.`);
      return;
    }
    await this.loadDelta();
    if (this.delta) await this.openMulti("delta");
    else await this.openRange(this.commit, head, `Since your review (${this.commit.slice(0, 7)}..${head.slice(0, 7)})`);
  }

  // Resolved on GitHub, or dropped from the review in the session.
  hidden(thread: GhThread): boolean {
    const dropped = this.state?.comments?.hidden || [];
    return thread.resolved || thread.comments.some((comment) => dropped.includes(comment.url));
  }

  private hiddenUrl(url: string): boolean {
    const thread = (this.github.pr?.threads || []).find((t) => t.comments[0]?.url === url);
    return thread ? this.hidden(thread) : !!this.state?.comments?.hidden.includes(url);
  }

  drafts(): DraftComment[] {
    return (this.state?.comments?.items || []).filter((item) => {
      const posted = this.posted.get(item.n);
      return !posted || !this.hiddenUrl(posted.url);
    });
  }

  threadDrafts(): ThreadDraft[] {
    return (this.state?.threads?.items || []).filter((item) => !this.hiddenUrl(item.url));
  }

  // GitHub threads the review's files do not list: the user's (posted or written on GitHub) and
  // everyone else's. A draft's own thread is listed with the draft.
  githubThreads(mine: boolean): { key: string; thread: GhThread }[] {
    const viewer = this.github.pr?.viewer;
    return this.unlistedThreads()
      .filter(({ thread }) => !this.isDone(thread) && (viewer ? thread.comments[0].author === viewer : false) === mine);
  }

  doneThreads(): { key: string; thread: GhThread }[] {
    return this.unlistedThreads().filter(({ thread }) => this.isDone(thread));
  }

  private unlistedThreads(): { key: string; thread: GhThread }[] {
    const listed = new Set([
      ...(this.state?.threads?.items || []).map((t) => t.url),
      ...[...this.posted.values()].map((p) => p.url),
    ]);
    return (this.github.pr?.threads || [])
      .filter((t) => t.comments.length && !listed.has(t.comments[0].url) && !this.hidden(t))
      .map((thread) => ({ key: `gh:${thread.comments[0].url}`, thread }));
  }

  async openDiscussion(id: string, url: string): Promise<void> {
    for (const [key, thread] of this.threads) {
      const found = (this.github.pr?.threads || []).find((t) => t.comments.some((c) => c.url.endsWith(`#discussion_r${id}`) || c.url.endsWith(`#note_${id}`) || c.url.endsWith(`r${id}`)));
      if (found && !this.hidden(found) && thread.uri.toString() === this.rightUri(found.path).toString()
          && thread.range?.end.line === (found.line === null ? found.original ?? 0 : this.nowAt(found.path, found.line, this.headEdits || [])) - 1) {
        await this.revealThread(key);
        return;
      }
    }
    await vscode.env.openExternal(vscode.Uri.parse(url));
  }

  async openDelta(filePath: string): Promise<void> {
    const since = this.github.seen?.[filePath]?.seen;
    await vscode.commands.executeCommand("vscode.diff", this.virtual(filePath, "old", "delta"), this.rightUri(filePath),
      `${path.basename(filePath)} (since viewed at ${since ? since.slice(0, 7) : "?"})`);
  }

  async openAll(): Promise<void> {
    await this.openMulti("pr");
  }

  // The PR's diff, or the changes since the review, in VS Code's multi-file diff with its file
  // list, optionally scrolled to a hunk. A stable source URI makes every call reuse one editor.
  // The internal command is the only one that can scroll; without it, the diff of the one file.
  private async openMulti(kind: "pr" | "delta", reveal?: { path: string; line: number }): Promise<void> {
    const delta = this.delta;
    const files = kind === "pr" ? this.files.map((f) => f.path) : (delta?.files || []).map((f) => f.path);
    const sides = (filePath: string): [vscode.Uri, vscode.Uri] => kind === "pr"
      ? [this.leftUri(filePath), this.rightUri(filePath)]
      : [this.virtual(filePath, "new", `blob:${delta!.from}`), this.virtual(filePath, "new", `blob:${delta!.to}`)];
    const diffOne = async (at: { path: string; line: number }) => {
      const [left, right] = sides(at.path);
      await vscode.commands.executeCommand("vscode.diff", left, right, `${path.basename(at.path)}`,
        { preview: true, selection: new vscode.Range(at.line - 1, 0, at.line - 1, 0) });
    };
    // One file in the plain diff editor, which shows the whole file; the multi-file diff folds
    // the unchanged lines away.
    if (reveal && vscode.workspace.getConfiguration("review").get<string>("hunkView", "file") === "file") {
      await diffOne(reveal);
      return;
    }
    const title = kind === "pr" ? `Review ${this.name}` : `Since your review (${delta!.from.slice(0, 7)}..${delta!.to.slice(0, 7)})`;
    const source = vscode.Uri.from({ scheme: SCHEME, path: `/${kind}`, query: new URLSearchParams({ dir: this.backend.dir, multi: kind }).toString() });
    const resources = files.map((filePath) => { const [originalUri, modifiedUri] = sides(filePath); return { originalUri, modifiedUri }; });
    try {
      await vscode.commands.executeCommand("_workbench.openMultiDiffEditor", {
        title,
        multiDiffSourceUri: source,
        resources,
        reveal: reveal ? {
          modifiedUri: sides(reveal.path)[1],
          range: { startLineNumber: reveal.line, startColumn: 1, endLineNumber: reveal.line, endColumn: 1 },
        } : undefined,
      });
    } catch (error) {
      log(`multi-file diff: ${error instanceof Error ? error.message : String(error)}`);
      if (reveal) {
        await diffOne(reveal);
      } else {
        await vscode.commands.executeCommand("vscode.changes", title,
          files.map((filePath) => [vscode.Uri.file(path.join(this.repo, filePath)), ...sides(filePath)]));
      }
    }
  }

  async openCommit(sha: string, title: string): Promise<void> {
    const files = await this.commitFiles(sha);
    const resources = files.map((file) => [vscode.Uri.file(path.join(this.repo, file.path)),
      this.virtual(file.path, "old", sha), this.virtual(file.path, "new", sha)]);
    await vscode.commands.executeCommand("vscode.changes", `${sha.slice(0, 7)} ${title}`, resources);
  }

  // False when the thread has no place in the diff.
  async revealThread(key: string): Promise<boolean> {
    const question = this.questions.find((item) => item.key === key);
    if (question && !this.threads.has(key)) {
      this.markRead(this.unreadAnswer([key]));
      throw new Error(`${question.path} is no longer in the diff; the overview has the question and its answer`);
    }
    const posted = /^c\d+$/.test(key) ? this.posted.get(key.slice(1)) : undefined;
    const thread = this.threads.get(posted ? `gh:${posted.url}` : key);
    const filePath = thread && this.pathOf(thread.uri);
    if (!filePath) {
      this.markRead(this.answers.get(`agent:${key}`), this.answers.get(key));
      return false;
    }
    // VS Code shows the reply box twice when a thread changes while its editor opens, so the thread
    // is expanded before that, and marked read by watchReading only once it is on screen.
    if (thread.collapsibleState !== vscode.CommentThreadCollapsibleState.Expanded) {
      thread.collapsibleState = vscode.CommentThreadCollapsibleState.Expanded;
      await new Promise((resolve) => setTimeout(resolve, THREAD_UPDATE_MS));
    }
    await this.openDiff(filePath, thread.range ? thread.range.start.line + 1 : undefined);
    this.watchReading();
    return true;
  }

  pathOf(uri: vscode.Uri): string | undefined {
    if (uri.scheme === SCHEME) return uri.path.replace(/^\//, "");
    if (uri.scheme === "file" && this.repo) {
      const relative = path.relative(this.repo, uri.fsPath);
      if (!relative.startsWith("..")) return relative.split(path.sep).join("/");
    }
    return undefined;
  }

  private commentingRanges(document: vscode.TextDocument): vscode.Range[] {
    const filePath = this.pathOf(document.uri);
    if (!filePath) return [];
    const query = document.uri.scheme === SCHEME ? new URLSearchParams(document.uri.query) : undefined;
    if (query && (query.get("side") !== "new" || query.get("rev") !== "pr" || query.get("dir") !== this.backend.dir)) return [];
    if (document.uri.toString() !== this.rightUri(filePath).toString()) return [];
    const file = this.file(filePath);
    return (file?.hunks || []).flatMap((hunk) => {
      const numbers = hunk.rows.map((row) => row[2]).filter((n): n is number => n !== null);
      if (!numbers.length) return [];
      return [new vscode.Range(Math.min(...numbers) - 1, 0, Math.max(...numbers) - 1, 0)];
    });
  }

  avatar(login: string | undefined): vscode.Uri | undefined {
    const url = login ? this.github.pr?.avatars?.[login] : undefined;
    return url ? vscode.Uri.parse(url) : undefined;
  }

  // The agent's answer that ends the talk under these keys and has not been read.
  private unreadAnswer(keys: string[]): string | undefined {
    const talk = this.chat.messages.filter((message) => keys.includes(message.about));
    const last = talk.sort((a, b) => a.time - b.time).pop();
    const id = last?.role === "assistant" ? `${last.about}@${last.time}` : undefined;
    return id && !this.read.has(id) ? id : undefined;
  }

  agentReplied(...keys: string[]): boolean {
    return !!this.unreadAnswer(keys);
  }

  // The talk on a GitHub thread: under its threads.md section or its URL, and older questions
  // under its lines.
  private talkKeys(thread: GhThread): string[] {
    const url = thread.comments[0]?.url;
    const draft = this.state?.threads?.items.find((item) => item.url === url);
    const line = thread.line ?? thread.original;
    const start = thread.start ?? line;
    const lines = `L:${thread.path}:${start === line ? line : `${start}-${line}`}`;
    return draft ? [draft.id] : [`gh:${url}`, lines];
  }

  threadReplied(thread: GhThread): boolean {
    return this.agentReplied(...this.talkKeys(thread));
  }

  private get read(): hunks.Seen {
    if (!this.readStore) {
      this.readStore = new hunks.Seen(this.storeId, "read");
      this.readStore.onDidChange(() => {
        this.renderThreads();
        this.changed.fire();
      }, null, this.disposables);
    }
    return this.readStore;
  }

  private markRead(...answers: (string | undefined)[]): void {
    const ids = answers.filter((id): id is string => !!id && !this.read.has(id));
    if (ids.length) this.read.set(ids, true);
  }

  // For a thread with no place in the diff, which is never seen in an editor.
  readThread(url: string): void {
    const found = (this.github.pr?.threads || []).find((t) => t.comments[0]?.url === url);
    if (found) this.markRead(this.unreadAnswer(this.talkKeys(found)));
  }

  // VS Code does not say when a comment is read. An answer counts as read once its expanded
  // thread has stayed on screen in the focused window.
  private onScreen(thread: vscode.CommentThread): boolean {
    const line = thread.range?.end.line;
    return line !== undefined && vscode.window.state.focused
      && thread.collapsibleState === vscode.CommentThreadCollapsibleState.Expanded
      && vscode.window.visibleTextEditors.some((editor) => editor.document.uri.toString() === thread.uri.toString()
        && editor.visibleRanges.some((range) => range.start.line <= line && line <= range.end.line));
  }

  private watchReading(): void {
    const visible = new Set<string>();
    for (const [key, id] of this.answers) {
      const thread = this.threads.get(key);
      if (thread && this.onScreen(thread)) visible.add(id);
    }
    for (const [id, timer] of this.reading) {
      if (visible.has(id)) continue;
      clearTimeout(timer);
      this.reading.delete(id);
    }
    for (const id of visible) {
      if (this.reading.has(id) || this.read.has(id)) continue;
      this.reading.set(id, setTimeout(() => {
        this.reading.delete(id);
        this.markRead(id);
      }, READ_AFTER_MS));
    }
  }

  // Questions on lines that no GitHub thread shows as part of its own talk, the latest first.
  lineQuestions(): LineQuestion[] {
    return this.questions;
  }

  private get dismissed(): hunks.Seen {
    if (!this.dismissedStore) {
      this.dismissedStore = new hunks.Seen(this.storeId, "dismissed");
      this.dismissedStore.onDidChange(() => {
        this.renderThreads();
        this.changed.fire();
      }, null, this.disposables);
    }
    return this.dismissedStore;
  }

  // Named by when its last question was asked, so a later one on the same lines shows the talk again.
  private askedAt(messages: ChatMessage[]): string {
    return String(Math.max(0, ...messages.filter((message) => message.role === "user").map((message) => message.time || 0)));
  }

  dismissQuestions(keys: string[]): void {
    const found = this.questions.filter(({ key }) => keys.includes(key));
    if (found.length) this.dismissed.set(found.map(({ messages }) => this.askedAt(messages)), true);
  }

  private readQuestions(elsewhere: Set<string>): LineQuestion[] {
    const found = new Map<string, LineQuestion>();
    for (const message of this.chat.messages) {
      const at = message.about.startsWith("L:") && !elsewhere.has(message.about) ? lines(message.about.slice(2)) : undefined;
      if (!at) continue;
      const question = found.get(message.about);
      if (question) question.messages.push(message);
      else found.set(message.about, { key: message.about, ...at, messages: [message] });
    }
    const last = (question: LineQuestion) => Math.max(...question.messages.map((message) => message.time || 0));
    return [...found.values()].filter(({ messages }) => !this.dismissed.has(this.askedAt(messages)))
      .sort((a, b) => last(b) - last(a));
  }

  private chatNotes(key: string): Note[] {
    // Not GitHub comments: their own icons and names, and a label saying they stay in VS Code.
    const media = (name: string) => vscode.Uri.file(path.join(this.context.extensionPath, "media", name));
    const status = { queued: "queued for the agent", working: "agent working", answered: undefined };
    return this.chat.messages.filter((message) => message.about === key).map((message) => new Note(
      rich("", message.text, this.links),
      message.role === "user"
        ? { name: message.mode === "commit" ? "Fix and commit (to agent)" : message.mode ? "Fix (to agent)" : "To agent", iconPath: media("to-agent.svg") }
        : { name: "Agent", iconPath: media("agent.svg") },
      message.role === "user" ? "question" : "answer",
      message.role === "user" ? status[message.status || "answered"] : undefined,
      message.time ? new Date(message.time * 1000) : undefined,
      key,
      message.text,
    ));
  }

  private desired(): Map<string, Desired> {
    const want = new Map<string, Desired>();
    this.marks = [];
    this.posted.clear();
    for (const item of this.state?.comments?.items || []) {
      const at = lines(item.location);
      if (!at) continue;
      const start = this.nowAt(at.path, at.start);
      const range = new vscode.Range(start - 1, 0, Math.max(start, this.nowAt(at.path, at.end)) - 1, 0);
      const posted = item.posted ? { url: this.threadUrl(item.posted), pending: false } : this.postedAs(at.path, at.start, at.end, item);
      if (posted) {
        // Once posted, the comment is the GitHub thread; a second draft thread would repeat it.
        this.posted.set(item.n, posted);
        continue;
      }
      const kind = item.staged ? "staged" : "draft";
      const answer = this.unreadAnswer([`c${item.n}`]);
      const replied = !!answer;
      const note = new Note(rich((replied ? AGENT_REPLIED + " " : "") + badge(`${kind.toUpperCase()} ${item.n}`, MARK_COLOR[kind]) + labelBadge(item.body), item.body, this.links, this.standards(item)),
        { name: `Draft ${item.n}` }, kind, item.staged ? "staged, not posted" : "not staged", undefined, item.n, item.body);
      this.marks.push({ uri: this.rightUri(at.path), range, kind });
      want.set(`c${item.n}`, {
        uri: this.rightUri(at.path),
        range,
        label: `Draft comment ${item.n}${replied ? " - agent replied" : ""}`,
        context: "draft",
        canReply: true,
        expanded: true,
        notes: [note, ...this.chatNotes(`c${item.n}`)],
        answer,
      });
    }
    const mine = new Map<string, ThreadDraft>();
    for (const item of this.state?.threads?.items || []) if (item.url) mine.set(item.url, item);
    const elsewhere = new Set<string>();
    for (const thread of this.github.pr?.threads || []) {
      const first = thread.comments[0];
      if (!first || thread.side !== "RIGHT" || this.hidden(thread)) continue;
      const draft = mine.get(first.url);
      const line = thread.line ?? thread.original;
      if (!line || !(this.file(thread.path) || this.isReviewed(thread.path))) continue;
      const start = thread.start ?? line;
      // An outdated thread only has lines of some earlier commit.
      const now = (n: number) => thread.line === null ? n : this.nowAt(thread.path, n, this.headEdits || []);
      const range = new vscode.Range(now(start) - 1, 0, Math.max(now(start), now(line)) - 1, 0);
      // Questions name the thread itself, so the agent reads what the reviewers said; older ones
      // were asked about its lines and stay with it.
      const lineKey = `L:${thread.path}:${start === line ? line : `${start}-${line}`}`;
      const key = draft ? draft.id : `gh:${first.url}`;
      if (!draft) elsewhere.add(lineKey);
      const state = thread.outdated ? " " + badge("OUTDATED", "#57606a") : "";
      const fromDraft = new Map([...this.posted].filter(([, p]) => p.url === first.url).map(([n]) => [n, true]));
      const from = fromDraft.size ? ` (was draft ${[...fromDraft.keys()].join(", ")})` : "";
      const cited = [...fromDraft.keys()].map((n) => this.state?.comments?.items.find((item) => item.n === n))
        .filter((item): item is DraftComment => !!item).map((item) => this.standards(item)).filter(Boolean).join("\n\n");
      const answer = this.unreadAnswer(this.talkKeys(thread));
      const replied = !!answer;
      const notes = thread.comments.map((comment, index) => {
        const ours = index === 0 && fromDraft.size > 0;
        const status = comment.pending ? " " + badge(`PENDING ON ${this.forge.toUpperCase()}`, "#bf8700") : ours ? " " + badge("POSTED", MARK_COLOR.addressed) : "";
        return new Note(
          rich((index === 0 && replied ? AGENT_REPLIED + " " : "") + status + (index === 0 ? state : "") + labelBadge(comment.body), comment.body, this.links, ours ? cited : ""),
          { name: comment.author, iconPath: this.avatar(comment.author) },
          "github",
          comment.pending ? `pending on ${this.forge}${ours ? from : ""}` : ours ? `posted${from}` : undefined,
          comment.time ? new Date(comment.time) : undefined,
          comment.url,
        );
      });
      if (draft) notes.push(...this.draftNotes(draft));
      const chat = draft ? this.chatNotes(key) : [...this.chatNotes(lineKey), ...this.chatNotes(key)]
        .sort((a, b) => (a.timestamp?.getTime() || 0) - (b.timestamp?.getTime() || 0));
      // The talk with the agent in its own thread below, so the GitHub thread holds only GitHub.
      const apart = vscode.workspace.getConfiguration("review").get<boolean>("agentThread", true);
      if (!apart) notes.push(...chat);
      const kind: Mark = draft ? (draft.verdict as Mark) : "open";
      const done = this.isDone(thread);
      if (!done) this.marks.push({ uri: this.rightUri(thread.path), range, kind });
      want.set(draft ? draft.id : `gh:${first.url}`, {
        uri: this.rightUri(thread.path),
        range,
        label: `${replied ? "agent replied, " : ""}${done ? "done for you, " : ""}${fromDraft.size ? (first.pending ? `Pending on ${this.forge}` : "Posted") + from + ", " : ""}open${thread.outdated ? ", outdated" : ""}${draft ? ` - ${draft.id} ${draft.verdict}` : ""}`
          .replace(/^[a-z]/, (c) => c.toUpperCase()),
        context: draft ? `mine:${draft.id}` : `other:${key}`,
        canReply: true,
        expanded: !done,
        notes,
        done,
        answer: apart && chat.length ? undefined : answer,
      });
      if (apart && chat.length) {
        want.set(`agent:${key}`, {
          uri: this.rightUri(thread.path),
          range,
          label: replied ? "Agent replied" : "Agent",
          context: `agent:${key}`,
          canReply: true,
          expanded: !done,
          notes: chat,
          done,
          answer,
        });
      }
    }
    this.questions = this.readQuestions(elsewhere);
    for (const { key, path: filePath, start, end, messages } of this.questions) {
      if (!this.file(filePath)) continue;
      // Lines of a local edit are named as they were in the editor, not as reviewed.
      const edited = messages.some((message) => message.role === "user" && message.text.endsWith(EDITED_LINES));
      const now = (n: number) => edited ? n : this.nowAt(filePath, n);
      const answer = this.unreadAnswer([key]);
      want.set(key, {
        uri: this.rightUri(filePath),
        range: new vscode.Range(now(start) - 1, 0, Math.max(now(start), now(end)) - 1, 0),
        label: answer ? "Question - agent replied" : "Question",
        context: `new:${key}`,
        canReply: true,
        expanded: !!answer,
        notes: this.chatNotes(key),
        answer,
      });
    }
    return want;
  }

  // A draft is posted when a GitHub thread on its file holds a comment with its text, as the
  // posting step writes it; or, once the user edited it there, when a thread they started on that
  // file begins within the draft's lines, at the posted commit or now.
  private postedAs(filePath: string, start: number, end: number, item: DraftComment): { url: string; pending: boolean } | undefined {
    const text = normal(item.body);
    const threads = (this.github.pr?.threads || []).filter((thread) => thread.path === filePath && thread.comments.length);
    for (const thread of threads) {
      const comment = text ? thread.comments.find((c) => normal(c.body) === text) : undefined;
      if (comment) return { url: thread.comments[0].url, pending: comment.pending };
    }
    const viewer = this.github.pr?.viewer;
    if (!viewer) return undefined;
    const within = (n: number | null) => n !== null && n >= start && n <= end;
    for (const thread of threads) {
      const first = thread.comments[0];
      if (first.author === viewer && (!thread.resolved || item.staged) && (within(thread.original) || within(thread.line))) {
        return { url: first.url, pending: first.pending };
      }
    }
    return undefined;
  }

  // The thread a comment posted on its own opened, keyed like the threads by its first comment.
  private threadUrl(comment: string): string {
    const thread = (this.github.pr?.threads || []).find((t) => t.comments.some((c) => c.url === comment));
    return thread?.comments[0]?.url || comment;
  }

  // Drafts published as single comments, outside any review.
  async postNow(numbers: string[]): Promise<void> {
    const items = numbers.map((n) => this.state?.comments?.items.find((c) => c.n === n));
    if (!this.target || this.target.local || items.some((item) => !item)) throw new Error("only a draft of a PR review can be posted");
    const already = numbers.filter((n) => this.posted.has(n));
    if (already.length) throw new Error(`comment ${already.join(", ")} is already on ${this.forge}`);
    const [first] = items as DraftComment[];
    const one = items.length === 1;
    const answer = await vscode.window.showWarningMessage(
      one ? `Post comment ${first.n} on ${first.location} now, on its own and visible to everyone?`
        : `Post ${items.length} comments now, each on its own and visible to everyone?`,
      { modal: true, detail: one ? first.body : items.map((item) => `${item!.n}. ${item!.location}`).join("\n") }, "Post Now");
    if (answer !== "Post Now") return;
    const urls: string[] = [];
    let failure: Error | undefined;
    await vscode.window.withProgress({ location: { viewId: "review.tree" } }, async () => {
      // In turn: each run rewrites comments.md.
      for (const n of numbers) {
        try {
          urls.push(await this.postOne(n));
          log(`posted comment ${n}: ${urls[urls.length - 1]}`);
        } catch (error) {
          const done = numbers.slice(0, urls.length);
          failure = new Error(`comment ${n} not posted: ${(error as Error).message}`
            + (one ? "" : ` (posted: ${done.join(", ") || "none"}; not tried: ${numbers.slice(urls.length + 1).join(", ") || "none"})`));
          break;
        }
      }
      if (urls.length) {
        await this.sync(true).catch((error) => {
          if (!failure) throw error;
          log(`after posting: ${error.message}`);
        });
      }
    });
    if (failure) throw failure;
    if (!one) {
      void vscode.window.showInformationMessage(`Review: comments ${numbers.join(", ")} posted.`);
      return;
    }
    void vscode.window.showInformationMessage(`Review: comment ${first.n} posted.`, "Open in Browser").then((open) => {
      if (open) void vscode.env.openExternal(vscode.Uri.parse(urls[0]));
    });
  }

  // Posted by the skill's build_review.py, which also marks the draft so the review's posting
  // step skips it.
  private postOne(n: string): Promise<string> {
    const script = path.join(path.dirname(scriptPath()), "build_review.py");
    return new Promise<string>((done, fail) => {
      cp.execFile("python3", ["-I", script, "--post-one", n, path.join(this.backend.dir, "comments.md")],
        { cwd: this.backend.dir, timeout: 60000 }, (error, stdout, stderr) => {
          if (error) fail(new Error((stderr || stdout || error.message).trim()));
          else done(stdout.trim());
        });
    });
  }

  // The standards a draft cites, collapsed below it; they are not posted.
  standards(item: DraftComment): string {
    const { quotes } = splitContext(item.context, item.cites);
    return quotes.length ? quotesMarkdown(quotes) : "";
  }

  private replyPosted(draft: ThreadDraft): boolean {
    const text = normal(draft.reply);
    const thread = (this.github.pr?.threads || []).find((t) => t.comments[0]?.url === draft.url);
    return !!text && !!thread?.comments.slice(1).some((c) => normal(c.body) === text);
  }

  private draftNotes(draft: ThreadDraft): Note[] {
    const color = VERDICT_COLOR[draft.verdict] || "#888888";
    const verdict = `${badge(`${draft.id} ${draft.verdict.toUpperCase()}`, color)} **${draft.finding}**`;
    const parts = [verdict, draft.body];
    if (draft.suggestion && draft.suggestion !== draft.reply) {
      parts.push(`${badge("SUGGESTED REPLY", "#1b7c83")}\n\n${draft.suggestion}`,
        `**[Use as reply](${commandUri("review.useSuggestionOf", [draft.id])})**`);
    }
    parts.push(draft.reply ? `${badge("REPLY DRAFT", "#1f6feb")}\n\n${draft.reply}` : badge("NO REPLY DRAFT", "#57606a"));
    parts.push(draft.resolve ? badge("RESOLVE ON POST", "#2da44e") : badge("KEEP OPEN", "#57606a"));
    const text = new vscode.MarkdownString(this.links(forComment(parts.filter(Boolean).join("\n\n"))));
    text.supportHtml = true;
    text.isTrusted = { enabledCommands: [...COMMANDS, "review.useSuggestionOf"] };
    const state = !draft.reply ? "review only" : this.replyPosted(draft) ? "reply posted" : "reply not posted";
    return [new Note(text, { name: `Review ${draft.id}` }, "verdict", state)];
  }

  // Commented lines are tinted in their thread's color, so they stand out in a long diff.
  private decorate(): void {
    for (const editor of vscode.window.visibleTextEditors) {
      const shown = this.spansFor(editor.document.uri)?.spans || [];
      const unseen = shown.filter((span) => !this.seen.has(span.key));
      editor.setDecorations(this.unseenStyle, unseen.map((span) => new vscode.Range(span.start - 1, 0, span.end - 1, 0)));
      const first = (span: hunks.Span) => new vscode.Range(span.start - 1, 0, span.start - 1, 0);
      editor.setDecorations(this.boxUnseen, unseen.map(first));
      editor.setDecorations(this.boxSeen, shown.filter((span) => this.seen.has(span.key)).map(first));
      const here = this.marks.filter((mark) => mark.uri.toString() === editor.document.uri.toString());
      for (const [kind, style] of this.styles) {
        editor.setDecorations(style, here.filter((mark) => mark.kind === kind).map((mark) => mark.range));
      }
    }
  }

  redraw(): void {
    this.renderThreads();
  }

  private renderThreads(): void {
    const want = this.desired();
    this.answers = new Map([...want].flatMap(([key, desired]) => desired.answer ? [[key, desired.answer] as const] : []));
    this.decorate();
    for (const [key, thread] of this.threads) {
      // A question that is still being sent is not in the chat yet.
      if (thread.contextValue === `new:${key}` && !this.chat.messages.some((message) => message.about === key)) continue;
      if (!want.has(key)) {
        thread.dispose();
        this.threads.delete(key);
        this.signatures.delete(key);
      }
    }
    for (const [key, desired] of want) {
      let thread = this.threads.get(key);
      const signature = JSON.stringify([desired.label, desired.context, !!desired.done, desired.notes.map((n) => [n.author.name, n.savedBody, n.label])]);
      if (thread && thread.uri.toString() !== desired.uri.toString()) {
        thread.dispose();
        thread = undefined;
      }
      // Moved, not made anew: an edit above it must not take a half-typed reply away.
      if (thread && !thread.range?.isEqual(desired.range)) thread.range = desired.range;
      if (!thread) {
        thread = this.controller.createCommentThread(desired.uri, desired.range, []);
        thread.collapsibleState = desired.expanded
          ? vscode.CommentThreadCollapsibleState.Expanded : vscode.CommentThreadCollapsibleState.Collapsed;
        this.threads.set(key, thread);
        this.signatures.delete(key);
      }
      if (this.signatures.get(key) === signature) continue;
      if (thread.comments.some((comment) => comment.mode === vscode.CommentMode.Editing)) continue;
      // Collapse or expand only when the mark changes, so a thread the user opened stays open.
      if (this.signatures.has(key) && (thread.state === vscode.CommentThreadState.Resolved) !== !!desired.done) {
        thread.collapsibleState = desired.done
          ? vscode.CommentThreadCollapsibleState.Collapsed : vscode.CommentThreadCollapsibleState.Expanded;
      }
      for (const note of desired.notes) note.thread = thread;
      thread.comments = desired.notes;
      thread.label = desired.label;
      thread.contextValue = desired.context;
      thread.canReply = desired.canReply;
      if (/^(mine|other|agent):/.test(desired.context)) {
        thread.state = desired.done ? vscode.CommentThreadState.Resolved : vscode.CommentThreadState.Unresolved;
      }
      this.signatures.set(key, signature);
    }
    this.watchReading();
  }

  // What a question on a thread is about, in review_app.py's terms.
  about(thread: vscode.CommentThread): string | undefined {
    for (const [key, value] of this.threads) {
      if (value !== thread) continue;
      if (/^c\d+$|^T\d+$/.test(key)) return key;
      if (thread.contextValue?.startsWith("other:")) return thread.contextValue.slice(6);
      if (thread.contextValue?.startsWith("agent:")) return thread.contextValue.slice(6);
      if (thread.contextValue?.startsWith("new:")) return thread.contextValue.slice(4);
    }
    const filePath = this.pathOf(thread.uri);
    return filePath && thread.range ? this.aboutLines(filePath, thread.range) : undefined;
  }

  private aboutLines(filePath: string, range: vscode.Range): string {
    const at = this.reviewedRange(filePath, range);
    const start = at?.start ?? range.start.line + 1;
    const end = at?.end ?? range.end.line + 1;
    return `L:${filePath}:${start === end ? start : `${start}-${end}`}`;
  }

  private reviewedRange(filePath: string, range: vscode.Range): { start: number; end: number } | undefined {
    const start = this.reviewedAt(filePath, range.start.line + 1);
    const end = this.reviewedAt(filePath, range.end.line + 1);
    return start !== undefined && end !== undefined ? { start, end } : undefined;
  }

  // The agent looks lines up in pr.diff, which does not have a local edit.
  private editContext(uri: vscode.Uri, range: vscode.Range | undefined): string {
    const filePath = this.pathOf(uri);
    if (!filePath || !range || this.reviewedRange(filePath, range)) return "";
    const start = range.start.line + 1;
    const end = range.end.line + 1;
    return `\n\n_About lines ${start === end ? start : `${start}-${end}`} of \`${filePath}\` as edited locally in ${this.repo}${EDITED_LINES}`;
  }

  // Whole lines, without a last one the selection only touches the start of.
  private selectedLines(selection: vscode.Selection): vscode.Range {
    const { start, end } = selection;
    return new vscode.Range(start.line, 0, end.character === 0 && end.line > start.line ? end.line - 1 : end.line, 0);
  }

  // Lines of one hunk, which a comment can sit on and the agent finds in pr.diff.
  private inHunk(document: vscode.TextDocument, range: vscode.Range): boolean {
    return this.commentingRanges(document).some((hunk) => hunk.start.line <= range.start.line && range.end.line <= hunk.end.line);
  }

  private quoteLines(document: vscode.TextDocument, range: vscode.Range): string {
    const name = this.pathOf(document.uri) ?? document.uri.fsPath;
    const start = range.start.line + 1;
    const end = range.end.line + 1;
    const old = document.uri.scheme === SCHEME && new URLSearchParams(document.uri.query).get("side") === "old";
    const where = `_Selected: \`${name}\` ${start === end ? `line ${start}` : `lines ${start}-${end}`}${old ? ", before the change" : ""}_`;
    const code = document.getText(new vscode.Range(range.start, document.lineAt(range.end.line).range.end));
    if (code.length > MAX_SELECTION) return `\n\n${where}`;
    const fence = "`".repeat(Math.max(3, ...[...code.matchAll(/`+/g)].map(([run]) => run.length + 1)));
    return `\n\n${where}\n\n${fence}\n${code}\n${fence}`;
  }

  // Several lines selected in the editor go with a question, unless it is about them anyway. One
  // line is more often a stray double click.
  private selectionContext(thread: vscode.CommentThread): string {
    const editor = vscode.window.activeTextEditor;
    if (!editor || !["file", SCHEME].includes(editor.document.uri.scheme)) return "";
    const range = this.selectedLines(editor.selection);
    if (editor.selection.isEmpty || range.isSingleLine) return "";
    const id = JSON.stringify([editor.document.uri.toString(), range.start.line, range.end.line]);
    if (id === this.sentSelection) return "";
    this.sentSelection = id;
    if (thread.uri.toString() === editor.document.uri.toString() && thread.range?.contains(range)
      && this.inHunk(editor.document, range)) return "";
    return this.quoteLines(editor.document, range);
  }

  // Ask about the selected lines, or the cursor's: in a comment box where one can sit, else in an
  // input box, as VS Code offers none on lines outside a hunk or across several.
  async askSelection(): Promise<void> {
    const editor = vscode.window.activeTextEditor;
    const filePath = editor && this.pathOf(editor.document.uri);
    if (!editor || !filePath || !this.file(filePath) || editor.document.uri.toString() !== this.rightUri(filePath).toString()) {
      throw new Error("select lines on the right side of a changed file's diff");
    }
    const { document } = editor;
    const range = this.selectedLines(editor.selection);
    if (this.inHunk(document, range)) {
      if (!editor.selection.isEmpty) editor.selection = new vscode.Selection(range.start, document.lineAt(range.end.line).range.end);
      await vscode.commands.executeCommand("workbench.action.addComment");
      return;
    }
    const about = this.aboutLines(filePath, range);
    const quote = this.quoteLines(document, range);
    const text = (await vscode.window.showInputBox({ title: `Ask the agent about ${about.slice(2)}`, prompt: "The selected lines are sent along" }))?.trim();
    if (!text) return;
    this.chat = await this.backend.ask(text + quote + this.editContext(document.uri, range), about);
    const asked = this.askedAt(this.chat.messages.filter((message) => message.about === about));
    if (this.dismissed.has(asked)) this.dismissed.set([asked], false);
    await this.asked();
    const thread = this.threads.get(about);
    if (thread) thread.collapsibleState = vscode.CommentThreadCollapsibleState.Expanded;
  }

  async ask(reply: vscode.CommentReply): Promise<void> {
    const text = reply.text.trim();
    if (!text) return;
    const about = this.about(reply.thread);
    if (!about) throw new Error("cannot tell what this question is about");
    const context = this.selectionContext(reply.thread)
      + (about.startsWith("L:") ? this.editContext(reply.thread.uri, reply.thread.range) : "");
    if (about.startsWith("L:") && !this.isManaged(reply.thread)) {
      const earlier = this.threads.get(about);
      if (earlier) {
        // Lines asked about before keep their one thread.
        reply.thread.dispose();
        earlier.collapsibleState = vscode.CommentThreadCollapsibleState.Expanded;
      } else {
        // Keep the thread the user typed into, so the answer lands where they asked.
        reply.thread.contextValue = `new:${about}`;
        reply.thread.label = "Question";
        reply.thread.canReply = true;
        this.threads.set(about, reply.thread);
      }
    }
    this.chat = await this.backend.ask(text + context, about);
    // The same question again while it still waits is not queued twice, so it has to come back here.
    const asked = this.askedAt(this.chat.messages.filter((message) => message.about === about));
    if (this.dismissed.has(asked)) this.dismissed.set([asked], false);
    await this.asked();
  }

  private async asked(): Promise<void> {
    this.renderThreads();
    await this.nudge();
    void this.attachTerminal().catch((error) => log(`terminal: ${error.message}`));
    this.pollWhilePending();
    this.changed.fire();
  }

  // A folder made by "Work on My PR" for the reviewers' threads on the user's own PR.
  get own(): boolean {
    return path.basename(this.backend.dir).endsWith("-threads");
  }

  // A PR opened from the list, which no agent has reviewed: the skill writes summary.md.
  get unreviewed(): boolean {
    return !!this.target && !this.target.local && !this.own && !fs.existsSync(path.join(this.backend.dir, "summary.md"));
  }

  async reviewWithAgent(): Promise<void> {
    if (!this.target || this.target.local) throw new Error("only a PR can be reviewed from here");
    const config = vscode.workspace.getConfiguration("review");
    const text = `Use the review skill to review ${targetText(this.target)}. Use ${this.backend.dir} as its review `
      + `directory; it was opened from VS Code and may already hold pr.json, pr.diff and comments.md. Keep every `
      + `section already in comments.md as it is, with its markers, and give yours the next unused numbers.`;
    if (this.agent() !== "opencode") {
      await vscode.env.clipboard.writeText(text);
      void vscode.window.showInformationMessage("Review: the request is on the clipboard; paste it into your agent.");
      return;
    }
    const answer = await vscode.window.showInformationMessage(`Start an agent review of ${requestName(this.target)}?`,
      { modal: true, detail: "It runs in an opencode session, shown in a terminal for its progress and tool approvals." }, "Start");
    if (!answer) return;
    const command = config.get<string>("opencode") || "opencode";
    await opencode.prompt(command, this.sessionId() || await this.newSession(), text);
    await this.attachTerminal(true);
  }

  // The GitHub thread behind an editor thread: one the review does not track, or one of the
  // user's earlier threads that threads.md tracks.
  private ghThread(thread: vscode.CommentThread): GhThread | undefined {
    const about = this.about(thread);
    const url = about?.startsWith("gh:") ? about.slice(3) : this.threadDraft(thread)?.url;
    if (!url) return undefined;
    return (this.github.pr?.threads || []).find((t) => t.comments.length && t.comments[0].url === url);
  }

  private targetThread(target: ThreadTarget): GhThread | undefined {
    if (!isRow(target)) return this.ghThread(threadOf(target));
    const url = target.kind === "ghthread" ? target.key.slice(3)
      : target.kind === "draft" ? this.posted.get(target.n)?.url
      : this.state?.threads?.items.find((item) => item.id === target.id)?.url;
    return (this.github.pr?.threads || []).find((t) => t.comments.length && t.comments[0].url === url);
  }

  // Sends a reviewer's thread to the agent to address in this window's checkout; text typed in
  // the reply box goes along as instructions.
  async fix(target: ThreadTarget, commit = false): Promise<void> {
    const text = !isRow(target) && isReply(target) ? target.text.trim() : "";
    const found = isRow(target) ? this.targetThread(target) : undefined;
    const about = isRow(target) ? found && `gh:${found.comments[0].url}` : this.about(threadOf(target));
    if (!about?.startsWith("gh:")) throw new Error("only a review thread can be sent to fix");
    if (!this.repo) throw new Error("no checkout to fix in");
    this.chat = await this.backend.ask(text, about, commit ? "commit" : "fix", this.repo);
    await this.asked();
  }

  // Buttons pass the reply box; context menus pass a thread or one of its comments, and then the
  // reply is asked for.
  async replyOnGitHub(target: ThreadTarget, resolve: boolean): Promise<void> {
    const found = this.targetThread(target);
    if (!found?.id) throw new Error(`this thread is not on ${this.forge}`);
    const typedBox = !isRow(target) && isReply(target) ? target : undefined;
    let body = typedBox?.text.trim() || "";
    if (!typedBox) {
      const typed = await vscode.window.showInputBox({
        title: `${resolve ? "Reply and resolve" : "Reply"}: ${found.comments[0].author} on ${found.path}`,
        prompt: resolve ? "Leave empty to only resolve" : undefined, ignoreFocusOut: true,
      });
      if (typed === undefined) return;
      body = typed.trim();
    }
    if (!body && !resolve) return;
    await this.backend.reply(found.id, body, resolve || undefined);
    await this.sync(true);
  }

  async toggleResolveOnGitHub(target: ThreadTarget): Promise<void> {
    const found = this.targetThread(target);
    if (!found?.id) throw new Error(`this thread is not on ${this.forge}`);
    await this.backend.reply(found.id, "", !found.resolved);
    await this.sync(true);
  }

  // Resolves every selected thread, or reopens them all when each one is already resolved, so a
  // mixed selection ends up uniform instead of flipping each thread.
  async resolveThreads(rows: ThreadRow[]): Promise<void> {
    const found = new Map<string, GhThread>();
    for (const row of rows) {
      const thread = this.targetThread(row);
      if (thread?.id) found.set(thread.id, thread);
    }
    if (!found.size) throw new Error(`none of the selected threads is on ${this.forge}`);
    const resolve = [...found.values()].some((thread) => !thread.resolved);
    const todo = [...found.values()].filter((thread) => thread.resolved !== resolve);
    const failed: string[] = [];
    for (const thread of todo) {
      try {
        await this.backend.reply(thread.id!, "", resolve);
      } catch (error) {
        failed.push(error instanceof Error ? error.message : String(error));
      }
    }
    await this.sync(true);
    if (failed.length) throw new Error(`${failed.length} of ${todo.length} threads failed: ${failed[0]}`);
    vscode.window.setStatusBarMessage(`Review: ${todo.length} thread${todo.length === 1 ? "" : "s"} ${resolve ? "resolved" : "reopened"}`, 3000);
  }

  // A comment's own link, or the thread's (its first comment's).
  link(target: ThreadTarget): string {
    if (target instanceof Note && /^https:\/\//.test(target.key)) return target.key;
    const found = this.targetThread(target);
    if (!found) throw new Error(`this thread is not on ${this.forge}`);
    return found.comments[0].url;
  }

  // The agent ends an answer to a fix request with a "### Reply" section for the reviewer.
  async postAnswer(note: Note): Promise<void> {
    const thread = note.thread;
    const found = thread && this.ghThread(thread);
    if (!found?.id) throw new Error(`this answer is not in a ${this.forge} thread`);
    const heading = /^#{1,6}\s*Reply\s*$/im.exec(note.savedBody);
    const body = (heading ? note.savedBody.slice(heading.index + heading[0].length) : note.savedBody).trim();
    if (!body) throw new Error("the answer has no reply text");
    const choice = await vscode.window.showInformationMessage(
      `Reply to ${found.comments[0].author} on ${found.path}?`, { modal: true, detail: body }, "Post", "Post and Resolve");
    if (!choice) return;
    await this.backend.reply(found.id, body, choice === "Post and Resolve");
    await this.sync(true);
  }

  private isManaged(thread: vscode.CommentThread): boolean {
    for (const value of this.threads.values()) if (value === thread) return true;
    return false;
  }

  // The review's temporary checkout, if it has one.
  checkout(): string | undefined {
    if (this.repo && worktrees.isTemporary(this.repo)) return this.repo;
    const recorded = this.context.globalState.get<string>(`worktree:${this.backend.dir}`);
    return recorded && worktrees.isTemporary(recorded) ? recorded : undefined;
  }

  async cleanUp(ask = true): Promise<void> {
    const tree = this.checkout();
    if (!tree) {
      if (ask) void vscode.window.showInformationMessage(`Review: ${this.name} has no temporary checkout.`);
      return;
    }
    if (ask) {
      const answer = await vscode.window.showWarningMessage(`Remove the temporary checkout of ${this.name}?`,
        { modal: true, detail: `${tree}\n\nA window showing it closes. It is kept if it has uncommitted changes or unpushed commits.` }, "Remove");
      if (answer !== "Remove") return;
    }
    await removeCheckout(this.context, tree);
  }

  // The posting itself is one script call, build_review.py --post; the agent is only asked when
  // that cannot finish alone (the head moved, so the review files need a refresh, or it failed).
  async post(cleanUp = false): Promise<void> {
    const script = path.join(path.dirname(scriptPath()), "build_review.py");
    const result = await new Promise<{ code: number; out: string }>((done) => {
      cp.execFile("python3", ["-I", script, "--post", this.backend.dir], { cwd: this.backend.dir, timeout: 180000 },
        (error, stdout, stderr) => done({
          code: error ? (typeof error.code === "number" ? error.code : 1) : 0,
          out: (error ? stderr || stdout || error.message : stdout).trim(),
        }));
    });
    if (result.code === 0) {
      log(`posted: ${result.out.replace(/\n/g, " | ")}`);
      const url = result.out.split("\n").map((line) => /https?:\/\/\S+/.exec(line)?.[0]).filter(Boolean).pop();
      void vscode.window.showInformationMessage(`Review: ${this.name} posted; you submit it on ${this.forge}.`,
        ...(url ? ["Open in Browser"] : [])).then((open) => {
        if (open && url) void vscode.env.openExternal(vscode.Uri.parse(url));
      });
      await this.sync(true);
      if (cleanUp) await this.cleanUp(false).catch((error) => void vscode.window.showWarningMessage(`Review: ${error.message}`));
      return;
    }
    const reason = result.code === 3 ? `${result.out}. Asking the agent to refresh the review first.` : result.out;
    log(`post: exit ${result.code}: ${result.out}`);
    if (result.code !== 3) {
      const retry = await vscode.window.showWarningMessage(`Review: posting failed. ${reason}`, "Ask the Agent");
      if (retry !== "Ask the Agent") return;
    } else {
      void vscode.window.showInformationMessage(`Review: ${reason}`);
    }
    this.cleanUpAfterPost = cleanUp;
    this.chat = await this.backend.ask("Post the review.", "post");
    await this.nudge();
    this.pollWhilePending();
    this.changed.fire();
  }

  // Without a listener in the session, tell the session itself; it then takes the question
  // with --wait --once, so chat.jsonl stays the one record and the page sees the same thing.
  private async nudge(): Promise<void> {
    const config = vscode.workspace.getConfiguration("review");
    const agent = this.agent();
    if (agent === "devin" && !this.chat.listening) return this.nudgeDevin();
    if (agent !== "opencode" || this.chat.listening) return;
    const session = await this.session() || (this.own || this.unreviewed ? await this.newSession() : undefined);
    if (!session) {
      void vscode.window.showWarningMessage("Review: no opencode session chosen; the question waits for a listener.");
      return;
    }
    const script = scriptPath();
    const text = `A question is waiting in the VS Code review panel for ${this.backend.dir}. Run\n\n`
      + `python3 -I ${script} --wait ${this.backend.dir} --once --timeout 5\n\nand follow what it prints.`;
    await opencode.prompt(config.get<string>("opencode") || "opencode", session, text);
  }

  // Devin has no session id recorded for the review: the held session that runs in the review's
  // directory (the clone or checkout behind it) is the one. A prompt on a busy session is left to
  // the daemon, which queues it behind the running turn.
  private async nudgeDevin(): Promise<void> {
    const dirs = [this.repo, this.backend.dir].filter((dir): dir is string => !!dir);
    let session: devin.Session | undefined;
    try {
      session = (await devin.held()).find((s) => dirs.includes(s.cwd));
    } catch (error: any) {
      log(`devin: ${error.message}`);
      void vscode.window.showWarningMessage(`Review: ${error.message}; the question waits for a listener.`);
      return;
    }
    if (!session) {
      void vscode.window.showWarningMessage("Review: no Devin session runs in the review's directory (it must use --process-model=daemon); the question waits for a listener.");
      return;
    }
    const text = `A question is waiting in the VS Code review panel for ${this.backend.dir}. Run\n\n`
      + `python3 -I ${scriptPath()} --wait ${this.backend.dir} --once --timeout 5\n\nand follow what it prints.`;
    log(`devin: prompting ${session.id} (${session.state})`);
    void devin.prompt(session.id, session.cwd, text).catch((error: Error) => log(`devin: ${error.message}`));
  }

  private async newSession(): Promise<string> {
    const command = vscode.workspace.getConfiguration("review").get<string>("opencode") || "opencode";
    const title = this.unreviewed ? `${requestName(this.target!)} review` : `PR threads ${this.name}`;
    // A review outlives its temporary checkout, so its session starts in the clone behind it.
    const clone = this.unreviewed ? worktrees.leases().find((lease) => lease.path === this.repo)?.clone : undefined;
    const id = await opencode.create(command, title, clone || this.repo || this.backend.dir);
    await this.context.globalState.update(`session:${this.backend.dir}`, id);
    log(`session: created ${id} for ${this.backend.dir}`);
    return id;
  }

  async session(choose = false): Promise<string | undefined> {
    const key = `session:${this.backend.dir}`;
    const recorded = this.recordedSession();
    if (recorded && !choose) return recorded;
    const known = this.context.globalState.get<string>(key);
    if (known && !choose) return known;
    const command = vscode.workspace.getConfiguration("review").get<string>("opencode") || "opencode";
    const list = await opencode.sessions(command);
    const updated = (s: opencode.Session) => s.time?.updated || s.time?.created || 0;
    list.sort((a, b) => updated(b) - updated(a));
    const here = list.filter((s) => s.location?.directory === this.repo);
    let picked: string | undefined = choose ? undefined : await this.guess();
    if (!choose && !picked && here.length === 1) picked = here[0].id;
    if (!picked && !choose) {
      // Automatic attempts do not ask; the user picks when they ask for the terminal or a session.
      return undefined;
    }
    if (!picked) {
      const item = await vscode.window.showQuickPick(
        [...here, ...list.filter((s) => !here.includes(s))].map((s) => ({
          label: s.title || s.id,
          description: s.location?.directory || "",
          detail: `${s.id}, updated ${new Date(updated(s)).toLocaleString()}`,
          id: s.id,
        })),
        { title: `opencode session that runs the review of ${this.name}`, matchOnDescription: true },
      );
      picked = item?.id;
    }
    if (picked) await this.context.globalState.update(key, picked);
    this.changed.fire();
    return picked;
  }

  // A review older than .review-agent.json: the newest top-level session named after the PR
  // ("PR #123 review"), as the review skill titles them.
  private async guess(): Promise<string | undefined> {
    const number = this.target && !this.target.local ? this.target.number : "";
    if (!number) return undefined;
    const command = vscode.workspace.getConfiguration("review").get<string>("opencode") || "opencode";
    const updated = (s: opencode.Session) => s.time?.updated || s.time?.created || 0;
    const named = (await opencode.sessions(command, `#${number}`))
      .filter((s) => new RegExp(`#${number}(?!\\d)`).test(s.title || "") && !/superficial/i.test(s.title || ""))
      .sort((a, b) => updated(b) - updated(a));
    return named[0]?.id;
  }

  // review_app.py records the agent that started the page, and its opencode session, so the
  // extension connects to the agent without asking. Devin, Claude Code and opencode may each run
  // reviews at the same time, so the setting only covers reviews that record no agent.
  private recordedAgent(): { agent?: string; opencode?: string } {
    try {
      const data = JSON.parse(fs.readFileSync(path.join(this.backend.dir, ".review-agent.json"), "utf-8"));
      const text = (value: unknown) => typeof value === "string" && value ? value : undefined;
      const opencode = text(data.opencode);
      return { agent: text(data.agent) || (opencode && "opencode"), opencode };
    } catch {
      return {};
    }
  }

  agent(): string {
    return this.recordedAgent().agent || vscode.workspace.getConfiguration("review").get<string>("agent") || "opencode";
  }

  recordedSession(): string | undefined {
    return this.recordedAgent().opencode;
  }

  sessionId(): string | undefined {
    return this.recordedSession() || this.context.globalState.get<string>(`session:${this.backend.dir}`);
  }

  private recovering = 0;

  // An agent sometimes ends its turn without sending the answer it wrote. Once its session is
  // idle after taking a question, what it wrote since, up to its next listen or answer, is that
  // answer, recorded with a note that it was recovered.
  private async recover(): Promise<void> {
    const taken = this.chat.messages.filter((m) => m.role === "user" && m.status === "working" && m.claimed);
    const session = this.sessionId();
    if (!taken.length || !session) return;
    const since = Math.min(...taken.map((m) => m.claimed!)) * 1000;
    const command = vscode.workspace.getConfiguration("review").get<string>("opencode") || "opencode";
    const all = await opencode.messages(command, session);
    const last = all[all.length - 1];
    if (!last || last.type !== "idle" || last.time.created < since) return;
    const texts: string[] = [];
    for (const message of all.filter((m) => m.time.created >= since)) {
      const content = message.content || [];
      if (content.some((c) => /review_app\.py.* --(wait|answer)/.test(c.state?.input?.command || ""))) {
        texts.length = 0;
        continue;
      }
      if (message.type === "assistant") texts.push(...content.filter((c) => c.type === "text" && c.text).map((c) => c.text!.trim()));
    }
    if (!texts.length) return;
    const text = `${texts.join("\n\n")}\n\n_Recovered from the agent session: the agent wrote this but did not send it here._`;
    await new Promise<void>((resolve, reject) => {
      const child = cp.execFile("python3", ["-I", scriptPath(), "--answer", "--all", this.backend.dir], { timeout: 30000 },
        (error, _out, stderr) => error ? reject(new Error(stderr.trim() || error.message)) : resolve());
      child.stdin?.end(text);
    });
    log(`recover: answered ${taken.map((m) => m.claimed).length} question(s) from ${session}`);
    this.schedule();
  }

  private pollWhilePending(): void {
    const pending = this.chat.answering || this.chat.queued > 0;
    if (this.chat.answering && Date.now() - this.recovering > 10000) {
      this.recovering = Date.now();
      void this.recover().catch((error) => log(`recover: ${error.message}`));
    }
    if (pending && !this.polling) {
      // chat.jsonl is watched too, but a watcher outside the workspace can miss appends.
      this.polling = setInterval(() => this.schedule(), 2000);
    } else if (!pending && this.polling) {
      clearInterval(this.polling);
      this.polling = undefined;
    }
  }

  async addComment(reply: vscode.CommentReply): Promise<void> {
    const filePath = this.pathOf(reply.thread.uri);
    const range = reply.thread.range;
    if (!filePath || !range) throw new Error("a comment needs lines of the diff's new side");
    const comments = this.state?.comments;
    if (!comments) throw new Error("this review has no comments.md");
    const at = this.reviewedRange(filePath, range);
    if (!at) throw new Error("these lines are a local edit that is not in the reviewed diff, so a comment cannot sit there; ask the agent instead");
    this.state = await this.backend.save({ comments: { version: comments.version, adds: [{
      path: filePath, start: at.start, end: at.end, body: reply.text,
    }] } });
    // A question's thread is made anew for its talk.
    for (const [key, thread] of this.threads) {
      if (thread !== reply.thread) continue;
      this.threads.delete(key);
      this.signatures.delete(key);
    }
    reply.thread.dispose();
    this.renderThreads();
    this.changed.fire();
  }

  // Without staged, each one is toggled.
  async setStaged(numbers: string[], staged?: boolean): Promise<void> {
    const comments = this.state?.comments;
    const items = (comments?.items || []).filter((c) => numbers.includes(c.n));
    if (!comments || !items.length) return;
    if (this.editing().some((note) => numbers.includes(note.key))) throw new Error("save or cancel the edit first");
    const stage = Object.fromEntries(items.map((item) => [item.n, staged ?? !item.staged]));
    this.state = await this.backend.save({ comments: { version: comments.version, stage } });
    this.renderThreads();
    this.changed.fire();
  }

  editing(): Note[] {
    return [...this.threads.values()].flatMap((thread) => thread.comments as readonly Note[])
      .filter((note) => note.mode === vscode.CommentMode.Editing);
  }

  // Shortcuts get no argument, so they act on the thread whose lines hold the cursor. VS Code
  // does not tell which comment widget has the focus.
  private async atCursor<T>(items: (thread: vscode.CommentThread) => T[], label: (item: T) => string): Promise<T | undefined> {
    const editor = vscode.window.activeTextEditor;
    const line = editor?.selection.active.line;
    const found = [...this.threads.values()]
      .filter((thread) => thread.uri.toString() === editor?.document.uri.toString()
        && thread.range && line !== undefined && thread.range.start.line <= line && line <= thread.range.end.line)
      .flatMap(items);
    if (!found.length) {
      vscode.window.setStatusBarMessage("Review: nothing for this shortcut on the cursor's line", 3000);
      return undefined;
    }
    if (found.length === 1) return found[0];
    const picked = await vscode.window.showQuickPick(found.map((item) => ({ label: label(item), item })));
    return picked?.item;
  }

  threadAtCursor(context: RegExp): Promise<vscode.CommentThread | undefined> {
    return this.atCursor((thread) => context.test(thread.contextValue || "") ? [thread] : [], (thread) => thread.label || "Thread");
  }

  noteAtCursor(kind: RegExp): Promise<Note | undefined> {
    return this.atCursor((thread) => {
      const notes = (thread.comments as readonly Note[]).filter((note) => kind.test(note.contextValue));
      // Of several answers in one thread, the newest is the one to post.
      return kind.test("answer") ? notes.slice(-1) : notes;
    }, (note) => `${note.author.name}: ${note.savedBody.split("\n")[0]}`);
  }

  async saveDraft(note: Note): Promise<void> {
    const comments = this.state?.comments;
    if (!comments) return;
    const body = typeof note.body === "string" ? note.body : note.body.value;
    this.state = await this.backend.save({ comments: { version: comments.version, edits: { [note.key]: body } } });
    note.mode = vscode.CommentMode.Preview;
    void vscode.commands.executeCommand("setContext", "review.editing", this.editing().length > 0);
    this.signatures.clear();
    this.renderThreads();
    this.changed.fire();
  }

  async deleteDrafts(numbers: string[]): Promise<void> {
    const comments = this.state?.comments;
    const items = (comments?.items || []).filter((c) => numbers.includes(c.n));
    if (!comments || !items.length) return;
    const [question, detail] = items.length === 1 ? [`Delete draft comment ${items[0].n}?`, undefined]
      : [`Delete ${items.length} draft comments?`, items.map((item) => `${item.n}. ${item.location}`).join("\n")];
    const answer = await vscode.window.showWarningMessage(question, { modal: true, detail }, "Delete");
    if (answer !== "Delete") return;
    this.state = await this.backend.save({ comments: { version: comments.version, deletes: items.map((item) => item.n) } });
    this.renderThreads();
    this.changed.fire();
  }

  edit(note: Note, editing: boolean): void {
    if (!note.thread) return;
    note.body = editing ? note.savedBody : note.display;
    note.mode = editing ? vscode.CommentMode.Editing : vscode.CommentMode.Preview;
    note.thread.comments = [...note.thread.comments];
    void vscode.commands.executeCommand("setContext", "review.editing", this.editing().length > 0);
  }

  private threadDraft(thread: vscode.CommentThread): ThreadDraft | undefined {
    const id = thread.contextValue?.startsWith("mine:") ? thread.contextValue.slice(5)
      : thread.contextValue?.startsWith("agent:") && !thread.contextValue.startsWith("agent:gh:") ? thread.contextValue.slice(6) : undefined;
    return this.state?.threads?.items.find((item) => item.id === id);
  }

  async saveReply(reply: vscode.CommentReply): Promise<void> {
    const draft = this.threadDraft(reply.thread);
    const threads = this.state?.threads;
    if (!draft || !threads) return;
    this.state = await this.backend.save({ threads: { version: threads.version,
      actions: { [draft.id]: { resolve: draft.resolve, reply: reply.text.trim() } } } });
    this.renderThreads();
    this.changed.fire();
  }

  async useSuggestion(thread: vscode.CommentThread): Promise<void> {
    await this.useSuggestionOf(this.threadDraft(thread)?.id);
  }

  async useSuggestionOf(id: string | undefined): Promise<void> {
    const draft = this.state?.threads?.items.find((item) => item.id === id);
    const threads = this.state?.threads;
    if (!draft || !threads || !draft.suggestion) {
      void vscode.window.showInformationMessage("Review: this thread has no suggested reply.");
      return;
    }
    this.state = await this.backend.save({ threads: { version: threads.version,
      actions: { [draft.id]: { resolve: draft.resolve, reply: draft.suggestion } } } });
    this.renderThreads();
    this.changed.fire();
  }

  async toggleResolve(thread: vscode.CommentThread): Promise<void> {
    const draft = this.threadDraft(thread);
    const threads = this.state?.threads;
    if (!draft || !threads) return;
    this.state = await this.backend.save({ threads: { version: threads.version,
      actions: { [draft.id]: { resolve: !draft.resolve, reply: draft.reply } } } });
    this.renderThreads();
    this.changed.fire();
  }

  draftThreadPath(item: DraftComment): string | undefined {
    return lines(item.location)?.path;
  }

  githubThreadsFor(filePath: string): GhThread[] {
    return (this.github.pr?.threads || []).filter((thread) => thread.path === filePath);
  }
}

const channel = vscode.window.createOutputChannel("Review");

const LOG = path.join(process.env.XDG_CACHE_HOME || path.join(process.env.HOME || "", ".cache"), "review", "vscode.log");

export function log(line: string): void {
  const entry = `${new Date().toISOString()} [${process.pid}] ${line}`;
  channel.appendLine(entry);
  fs.promises.mkdir(path.dirname(LOG), { recursive: true })
    .then(() => fs.promises.appendFile(LOG, entry + "\n")).catch(() => undefined);
}

// Remove a temporary checkout, and the window showing it when that is this one.
export async function removeCheckout(context: vscode.ExtensionContext, tree: string): Promise<void> {
  const mine = (vscode.workspace.workspaceFolders || []).some((folder) => folder.uri.fsPath === tree);
  await worktrees.remove(tree);
  await context.globalState.update(`folderReview:${tree}`, undefined);
  log(`removed checkout ${tree}`);
  if (mine) await vscode.commands.executeCommand("workbench.action.closeWindow");
}

// The review_app.py the extension runs: the setting, else the copy bundled with the extension.
export function scriptPath(): string {
  const configured = vscode.workspace.getConfiguration("review").get<string>("script") || "";
  return configured ? resolveHome(configured) : path.join(__dirname, "..", "python", "review_app.py");
}

export function resolveHome(value: string): string {
  return value.startsWith("~/") ? path.join(process.env.HOME || "", value.slice(2)) : value;
}


