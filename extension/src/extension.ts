import * as fs from "fs";
import * as path from "path";
import * as vscode from "vscode";
import { Backend } from "./backend";
import { Verdicts } from "./decorations";
import { folders, front, headWorktree, openWindow } from "./launch";
import * as worktree from "./worktree";
import { Overview } from "./overview";
import { Note, Review, SCHEME, removeCheckout, resolveHome, scriptPath } from "./review";
import { Tree } from "./tree";

let review: Review | undefined;

function reviewDirs(root: string): { dir: string; title: string; time: number }[] {
  let names: string[] = [];
  try {
    names = fs.readdirSync(root);
  } catch {
    return [];
  }
  return names.map((name) => path.join(root, name)).filter((dir) =>
    fs.existsSync(path.join(dir, "comments.md")) || fs.existsSync(path.join(dir, "threads.md")),
  ).map((dir) => {
    let title = "";
    try {
      title = JSON.parse(fs.readFileSync(path.join(dir, "pr.json"), "utf-8")).title || "";
    } catch {
      // A local review has no pr.json.
    }
    const time = Math.max(...["comments.md", "threads.md"].map((f) => {
      try { return fs.statSync(path.join(dir, f)).mtimeMs; } catch { return 0; }
    }));
    return { dir, title, time };
  }).sort((a, b) => b.time - a.time);
}

export function activate(context: vscode.ExtensionContext): void {
  const tree = new Tree();
  // Checkboxes stay independent: a file's box is "viewed on GitHub", its hunks' boxes "seen", and
  // the review links the two itself.
  const view = vscode.window.createTreeView("review.tree", { treeDataProvider: tree, showCollapseAll: true, manageCheckboxStateManually: true });
  const overview = new Overview(() => review);
  const status = vscode.window.createStatusBarItem(vscode.StatusBarAlignment.Left, 50);
  status.command = "review.overview";
  const agent = vscode.window.createStatusBarItem(vscode.StatusBarAlignment.Left, 49);
  agent.command = "review.openTerminal";
  agent.text = "$(terminal) agent";
  agent.tooltip = "Open the review's opencode session in a terminal";
  context.subscriptions.push(agent);
  const contents = new vscode.EventEmitter<vscode.Uri>();
  context.subscriptions.push(view, overview, status, contents, { dispose: () => review?.dispose() });

  context.subscriptions.push(vscode.window.registerFileDecorationProvider(new Verdicts()));
  context.subscriptions.push(vscode.workspace.registerTextDocumentContentProvider(SCHEME, {
    onDidChange: contents.event,
    provideTextDocumentContent: async (uri) => {
      if (!review || new URLSearchParams(uri.query).get("dir") !== review.backend.dir) return "";
      return review.content(uri);
    },
  }));

  view.onDidChangeCheckboxState((event) => tree.check(event).catch(report));

  // Above each hunk of the review's diffs: whether it is seen, and buttons to mark it.
  const lenses = new vscode.EventEmitter<void>();
  context.subscriptions.push(lenses, vscode.languages.registerCodeLensProvider([{ scheme: "file" }, { scheme: SCHEME }], {
    onDidChangeCodeLenses: lenses.event,
    provideCodeLenses: (document) => {
      const shown = review?.spansFor(document.uri);
      if (!review || !shown) return [];
      return shown.spans.flatMap((span) => {
        const range = new vscode.Range(span.start - 1, 0, span.start - 1, 0);
        const size = `+${span.added} -${span.removed}`;
        if (review!.seen.has(span.key)) {
          return [new vscode.CodeLens(range, { title: `$(check) seen (${size})`, command: "review.markHunk", arguments: [span.key, false], tooltip: "Mark this hunk unseen" })];
        }
        return [
          new vscode.CodeLens(range, { title: `$(eye) mark seen (${size})`, command: "review.markHunk", arguments: [span.key, true] }),
          new vscode.CodeLens(range, { title: "$(arrow-down) seen, next unseen", command: "review.markHunkAndNext", arguments: [span.key, shown.kind] }),
        ];
      });
    },
  }));

  function markFile(filePath: string, seen: boolean): void {
    const r = current();
    r.markSeen(r.allSpans("pr").filter((span) => span.path === filePath).map((span) => span.key), seen);
  }

  function report(error: unknown): void {
    void vscode.window.showErrorMessage(`Review: ${error instanceof Error ? error.message : String(error)}`);
  }

  function guard<A extends unknown[]>(run: (...args: A) => unknown): (...args: A) => Promise<void> {
    return async (...args: A) => {
      try {
        await run(...args);
      } catch (error) {
        report(error);
      }
    };
  }

  function current(): Review {
    if (!review) throw new Error("no review open");
    return review;
  }

  function updateStatus(): void {
    if (!review) {
      status.hide();
      agent.hide();
      return;
    }
    const pending = review.chat.answering ? "$(sync~spin) answering" : review.chat.queued ? `$(watch) ${review.chat.queued} waiting` : "";
    status.text = `$(code-review) ${review.name}${pending ? "  " + pending : ""}`;
    status.tooltip = "Open the review overview";
    status.show();
    agent.show();
  }

  async function open(dir: string): Promise<void> {
    const script = scriptPath();
    if (!fs.existsSync(script)) throw new Error(`review_app.py not found at ${script} (setting review.script)`);
    review?.dispose();
    review = undefined;
    tree.review = undefined;
    tree.refresh();
    const next = new Review(new Backend(dir, script), context);
    await vscode.window.withProgress({ location: { viewId: "review.tree" }, title: "Opening review" }, () => next.load());
    review = next;
    tree.review = next;
    await context.workspaceState.update("lastReview", dir);
    await vscode.commands.executeCommand("setContext", "review.open", true);
    next.onDidChangeSeen(() => {
      tree.refresh();
      lenses.fire();
    });
    next.onDidChange(() => {
      lenses.fire();
      tree.refresh();
      updateStatus();
      void overview.update();
      // Diff sides are rebuilt from pr.diff, so a new diff or head refreshes open editors.
      for (const document of vscode.workspace.textDocuments) {
        if (document.uri.scheme === SCHEME) contents.fire(document.uri);
      }
    });
    tree.refresh();
    updateStatus();
    view.title = `Review ${next.name}`;
    await next.openAll();
  }

  context.subscriptions.push(
    vscode.commands.registerCommand("review.open", guard(async (dir?: string) => {
      if (!dir) {
        const root = resolveHome(vscode.workspace.getConfiguration("review").get<string>("root") || "/tmp/review");
        const items = reviewDirs(root).map((item) => ({
          label: path.basename(item.dir),
          description: item.title,
          detail: new Date(item.time).toLocaleString(),
          dir: item.dir,
        }));
        const browse = { label: "$(folder) Browse...", description: "", detail: "", dir: "" };
        const picked = await vscode.window.showQuickPick([...items, browse], { title: "Open a review", matchOnDescription: true });
        if (!picked) return;
        dir = picked.dir;
        if (!dir) {
          const chosen = await vscode.window.showOpenDialog({ canSelectFolders: true, canSelectFiles: false, defaultUri: vscode.Uri.file(root) });
          dir = chosen?.[0]?.fsPath;
        }
      }
      if (dir) await open(dir);
    })),
    vscode.commands.registerCommand("review.refresh", guard(() => current().sync(true))),
    vscode.commands.registerCommand("review.overview", guard(() => { current(); return overview.show(); })),
    vscode.commands.registerCommand("review.allChanges", guard(() => current().openAll())),
    vscode.commands.registerCommand("review.markHunk", guard((key: string, seen: boolean) => current().markSeen([key], seen))),
    vscode.commands.registerCommand("review.markHunkAndNext", guard((key?: string, kind?: "pr" | "delta") =>
      current().nextUnseen(kind, true, typeof key === "string" ? key : undefined))),
    vscode.commands.registerCommand("review.toggleHunkAtLine", guard((arg?: { lineNumber: number; uri: vscode.Uri }) => {
      const editor = vscode.window.activeTextEditor;
      const uri = arg?.uri ?? editor?.document.uri;
      const line = arg?.lineNumber ?? (editor ? editor.selection.active.line + 1 : 0);
      if (!uri || !line) throw new Error("no line chosen");
      current().toggleAt(uri, line);
    })),
    vscode.commands.registerCommand("review.openHunk", guard((key: string) => current().openHunkByKey(key))),
    vscode.commands.registerCommand("review.nextUnseenHunk", guard(() => current().nextUnseen())),
    vscode.commands.registerCommand("review.continueReview", guard(() => current().nextUnseen("pr"))),
    vscode.commands.registerCommand("review.nextUnseenSince", guard(() => current().nextUnseen("delta"))),
    vscode.commands.registerCommand("review.markFileSeen", guard((node: { path: string }) => markFile(node.path, true))),
    vscode.commands.registerCommand("review.markFileUnseen", guard((node: { path: string }) => markFile(node.path, false))),
    // A cited standard's Markdown at the clause: "12-20" or "1974,2125-2127", the first range.
    vscode.commands.registerCommand("review.openStandard", guard(async (file: string, lines: string) => {
      const [first] = lines.split(",");
      const [start, end] = first.split("-").map(Number);
      const document = await vscode.workspace.openTextDocument(vscode.Uri.file(file));
      const range = new vscode.Range(start - 1, 0, (end || start) - 1, Number.MAX_SAFE_INTEGER);
      await vscode.window.showTextDocument(document, { selection: range, preview: true, viewColumn: vscode.ViewColumn.Beside });
    })),
    vscode.commands.registerCommand("review.sinceReview", guard(() => current().openSinceReview())),
    vscode.commands.registerCommand("review.openTerminal", guard(() => current().attachTerminal(true))),
    vscode.commands.registerCommand("review.chooseSession", guard(() => current().session(true))),
    vscode.commands.registerCommand("review.useSuggestion", guard((thread: vscode.CommentThread) => current().useSuggestion(thread))),
    vscode.commands.registerCommand("review.openDelta", guard((node: { path: string }) => current().openDelta(node.path))),
    vscode.commands.registerCommand("review.worktree", guard(async () => {
      const dir = await current().worktree();
      if (dir) {
        await current().useRepo(dir);
        await current().sync(false);
      }
    })),
    vscode.commands.registerCommand("review.chooseRepo", guard(async () => {
      const dir = await current().pickRepo();
      if (dir) await current().useRepo(dir);
      await current().sync(false);
    })),
    vscode.commands.registerCommand("review.post", guard(async () => {
      const r = current();
      const buttons = r.checkout() ? ["Post", "Post and Clean Up"] : ["Post"];
      const answer = await vscode.window.showWarningMessage(
        "Ask the agent to post this review as a pending GitHub review? It is never submitted; you submit it on GitHub.",
        { modal: true, detail: r.checkout() ? `Post and Clean Up removes the temporary checkout ${r.checkout()} once the agent reports the review posted.` : undefined },
        ...buttons);
      if (answer) await r.post(answer === "Post and Clean Up");
    })),
    vscode.commands.registerCommand("review.openDiff", guard((file: string, line?: number) => current().openDiff(file, line))),
    vscode.commands.registerCommand("review.openBlob", guard((sha: string, file: string, line?: number) => current().openBlob(sha, file, line))),
    vscode.commands.registerCommand("review.openRange", guard((from: string, to: string) => current().openRange(from, to))),
    vscode.commands.registerCommand("review.openDiscussion", guard((id: string, url: string) => current().openDiscussion(id, url))),
    vscode.commands.registerCommand("review.openCommit", guard((sha: string, title: string) => current().openCommit(sha, title))),
    vscode.commands.registerCommand("review.openThread", guard(async (key: string, url?: string) => {
      const r = current();
      await r.revealThread(key);
      if (url && !/^c\d+$/.test(key) && !(r.github.pr?.threads || []).some((t) => t.comments[0]?.url === url)) {
        await vscode.env.openExternal(vscode.Uri.parse(url));
      }
    })),
    vscode.commands.registerCommand("review.addComment", guard((reply: vscode.CommentReply) => current().addComment(reply))),
    vscode.commands.registerCommand("review.ask", guard((reply: vscode.CommentReply) => current().ask(reply))),
    vscode.commands.registerCommand("review.saveReply", guard((reply: vscode.CommentReply) => current().saveReply(reply))),
    vscode.commands.registerCommand("review.toggleResolve", guard((thread: vscode.CommentThread) => current().toggleResolve(thread))),
    vscode.commands.registerCommand("review.editComment", guard((note: Note) => current().edit(note, true))),
    vscode.commands.registerCommand("review.cancelEdit", guard((note: Note) => current().edit(note, false))),
    vscode.commands.registerCommand("review.saveComment", guard((note: Note) => current().saveDraft(note))),
    vscode.commands.registerCommand("review.cleanUp", guard(() => current().cleanUp())),
    vscode.commands.registerCommand("review.cleanUpAll", guard(async () => {
      const items = worktree.leases().map((lease) => ({
        label: path.basename(lease.path),
        description: lease.held ? "open in a window" : "",
        detail: lease.path,
        picked: !lease.held,
        tree: lease.path,
      }));
      if (!items.length) {
        void vscode.window.showInformationMessage("Review: no temporary checkouts.");
        return;
      }
      const picked = await vscode.window.showQuickPick(items, { canPickMany: true, title: "Remove temporary checkouts" });
      if (!picked?.length) return;
      const here = picked.filter((item) => folders().includes(item.tree));
      for (const item of [...picked.filter((i) => !here.includes(i)), ...here]) {
        await removeCheckout(context, item.tree);
      }
    })),
    vscode.commands.registerCommand("review.postNow", guard((target: Note | { n: string }) =>
      current().postNow(target instanceof Note ? target.key : target.n))),
    vscode.commands.registerCommand("review.deleteComment", guard((note: Note) => current().deleteDraft(note))),
  );

  // From the agent: a PR opens in a new window on a temporary checkout of its head, removed once
  // that window is closed; a local review opens on the repository the agent worked in.
  async function fromAgent(dir: string, repoHint: string, session: string): Promise<void> {
    if (/^ses_[A-Za-z0-9]+$/.test(session)) await context.globalState.update(`session:${dir}`, session);
    const { target } = front(dir);
    const here = folders();
    if (target && !target.local) {
      const tree = await headWorktree(context, dir, [repoHint, ...here].filter((d) => !!d && fs.existsSync(d)));
      if (!tree) return;
      if (here.includes(tree)) await open(dir);
      else await openWindow(context, tree, dir);
      return;
    }
    if (!repoHint || !fs.existsSync(repoHint) || here.includes(repoHint)) await open(dir);
    else await openWindow(context, repoHint, dir);
  }

  context.subscriptions.push(vscode.window.registerUriHandler({
    handleUri: (uri) => {
      const query = new URLSearchParams(uri.query);
      const dir = query.get("dir");
      if (uri.path !== "/open" || !dir || !fs.existsSync(dir)) return;
      void fromAgent(dir, query.get("repo") || "", query.get("session") || "").catch(report);
    },
  }));

  // A window on a temporary checkout holds its lease, so the checkout lives as long as the window.
  for (const folder of folders()) worktree.claim(folder);
  const made = folders()
    .map((folder) => context.globalState.get<string>(`folderReview:${folder}`))
    .find((dir): dir is string => !!dir && fs.existsSync(dir));
  const last = made || context.workspaceState.get<string>("lastReview");
  if (last && fs.existsSync(last)) void open(last).catch(report);
}

export function deactivate(): void {
  review?.dispose();
  review = undefined;
}
