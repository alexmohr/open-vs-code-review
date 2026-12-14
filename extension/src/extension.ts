import * as cp from "child_process";
import * as fs from "fs";
import * as path from "path";
import * as vscode from "vscode";
import { Backend, DiffFile } from "./backend";
import { Verdicts } from "./decorations";
import { follow } from "./follow";
import * as gitx from "./git";
import * as local from "./local";
import { Span } from "./hunks";
import { Target, folders, front, headWorktree, openWindow, parseTarget, targetText } from "./launch";
import * as worktree from "./worktree";
import { Overview } from "./overview";
import { Note, Review, SCHEME, ThreadRow, ThreadTarget, log, removeCheckout, resolveHome, scriptPath } from "./review";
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

const ASK_WITHIN_MS = 2000;

// From this many lines on, a hunk repeats its buttons below its last line.
const LONG_HUNK = 15;

// The hunk at the middle of what an editor shows, else the one in view nearest to it.
function hunkInView(spans: Span[], ranges: readonly vscode.Range[]): Span | undefined {
  if (!ranges.length) return undefined;
  const middle = (ranges[0].start.line + ranges[ranges.length - 1].end.line) / 2 + 1;
  const distance = (span: Span) => Math.max(span.start - middle, middle - span.end, 0);
  return spans
    .filter((span) => ranges.some((range) => span.start <= range.end.line + 1 && span.end >= range.start.line + 1))
    .sort((a, b) => distance(a) - distance(b))[0];
}

export function activate(context: vscode.ExtensionContext): void {
  const tree = new Tree();
  // Checkboxes stay independent: a file's box is "viewed on GitHub", its hunks' boxes "seen", and
  // the review links the two itself.
  const view = vscode.window.createTreeView("review.tree", { treeDataProvider: tree, showCollapseAll: true, canSelectMany: true, manageCheckboxStateManually: true });
  const follower = follow(view, tree, () => review);
  const overview = new Overview(() => review);
  const status = vscode.window.createStatusBarItem(vscode.StatusBarAlignment.Left, 50);
  status.command = "review.overview";
  const agent = vscode.window.createStatusBarItem(vscode.StatusBarAlignment.Left, 49);
  agent.command = "review.openTerminal";
  agent.text = "$(terminal) agent";
  agent.tooltip = "Open the review's opencode session in a terminal";
  context.subscriptions.push(agent);
  const contents = new vscode.EventEmitter<vscode.Uri>();
  context.subscriptions.push(view, follower, overview, status, contents, { dispose: () => review?.dispose() });

  context.subscriptions.push(vscode.window.registerFileDecorationProvider(new Verdicts()));
  context.subscriptions.push(vscode.workspace.registerTextDocumentContentProvider(SCHEME, {
    onDidChange: contents.event,
    provideTextDocumentContent: async (uri) => {
      if (!review || new URLSearchParams(uri.query).get("dir") !== review.backend.dir) return "";
      return review.content(uri);
    },
  }));

  view.onDidChangeCheckboxState((event) => tree.check(event).catch(report));

  // Above each hunk of the review's diffs, and below a long one: whether it is seen, and buttons to
  // mark it.
  const lenses = new vscode.EventEmitter<void>();
  context.subscriptions.push(lenses, vscode.languages.registerCodeLensProvider([{ scheme: "file" }, { scheme: SCHEME }], {
    onDidChangeCodeLenses: lenses.event,
    provideCodeLenses: (document) => {
      const shown = review?.spansFor(document.uri);
      if (!review || !shown) return [];
      const left = review.unseen(shown.kind) > 0;
      return shown.spans.flatMap((span) => {
        const size = `+${span.added} -${span.removed}`;
        const buttons: vscode.Command[] = review!.seen.has(span.key)
          ? [
            { title: `$(check) seen (${size})`, command: "review.markHunk", arguments: [span.key, false], tooltip: "Mark this hunk unseen" },
            ...(left ? [{ title: "$(arrow-down) next unseen", command: "review.nextUnseenHunk", arguments: [shown.kind, span.key] }] : []),
          ]
          : [
            { title: `$(eye) mark seen (${size})`, command: "review.markHunk", arguments: [span.key, true] },
            { title: "$(arrow-down) seen, next unseen", command: "review.markHunkAndNext", arguments: [span.key, shown.kind] },
          ];
        const lines = [span.start - 1];
        // A lens sits above its line, so the bottom one goes on the line after the hunk.
        if (span.end - span.start + 1 >= LONG_HUNK) lines.push(Math.min(span.end, document.lineCount - 1));
        return lines.flatMap((line) => buttons.map((button) => new vscode.CodeLens(new vscode.Range(line, 0, line, 0), button)));
      });
    },
  }));

  // A lens scrolls away with its line and moving it would shift the text, so the editor's title
  // and the status bar keep the buttons of the hunk in view.
  const hunkMark = vscode.window.createStatusBarItem("review.hunkMark", vscode.StatusBarAlignment.Left, 48);
  hunkMark.name = "Review: Mark Hunk";
  const hunkNext = vscode.window.createStatusBarItem("review.hunkNext", vscode.StatusBarAlignment.Left, 47);
  hunkNext.name = "Review: Next Unseen Hunk";
  let hunkTimer: NodeJS.Timeout | undefined;
  function updateHunkSoon(): void {
    clearTimeout(hunkTimer);
    hunkTimer = setTimeout(updateHunk, 100);
  }
  // Also with the focus on the left of a diff, whose right side then names the hunks.
  function hunkHere(): { kind: "pr" | "delta"; span: Span } | undefined {
    const r = review;
    if (!r) return undefined;
    const active = vscode.window.activeTextEditor;
    const filePath = active && r.pathOf(active.document.uri);
    const others = !active ? vscode.window.visibleTextEditors : r.placeAt(active.document.uri, 1)
      ? vscode.window.visibleTextEditors.filter((editor) => r.pathOf(editor.document.uri) === filePath) : [];
    for (const editor of active ? [active, ...others] : others) {
      const shown = r.spansFor(editor.document.uri);
      const span = shown && hunkInView(shown.spans, editor.visibleRanges);
      if (shown && span) return { kind: shown.kind, span };
    }
    return undefined;
  }
  let hunkState = "";
  function setHunkState(state: string): void {
    if (state === hunkState) return;
    hunkState = state;
    void vscode.commands.executeCommand("setContext", "review.hunkInView", state);
  }
  function updateHunk(): void {
    const shown = hunkHere();
    const span = shown?.span;
    if (!review || !shown || !span) {
      setHunkState("");
      hunkMark.hide();
      hunkNext.hide();
      return;
    }
    const seen = review.seen.has(span.key);
    setHunkState(!seen ? "unseen" : review.unseen(shown.kind) ? "seen" : "done");
    const where = span.end > span.start ? `lines ${span.start}-${span.end}` : `line ${span.start}`;
    hunkMark.text = `${seen ? "$(check) seen" : "$(eye) mark seen"} (+${span.added} -${span.removed})`;
    hunkMark.tooltip = `Mark the hunk in view (${where}) ${seen ? "unseen" : "seen"}`;
    hunkMark.command = { title: "Mark Hunk", command: "review.markHunk", arguments: [span.key, !seen] };
    hunkMark.show();
    if (seen && !review.unseen(shown.kind)) {
      hunkNext.hide();
      return;
    }
    hunkNext.text = seen ? "$(arrow-down) next unseen" : "$(arrow-down) seen, next unseen";
    hunkNext.tooltip = seen ? "Go to the next unseen hunk" : `Mark the hunk in view (${where}) seen and go to the next unseen one`;
    hunkNext.command = seen
      ? { title: "Next Unseen Hunk", command: "review.nextUnseenHunk", arguments: [shown.kind, span.key] }
      : { title: "Seen, Next Unseen", command: "review.markHunkAndNext", arguments: [span.key, shown.kind] };
    hunkNext.show();
  }
  context.subscriptions.push(hunkMark, hunkNext, { dispose: () => clearTimeout(hunkTimer) },
    vscode.window.onDidChangeActiveTextEditor(updateHunkSoon),
    vscode.window.onDidChangeTextEditorVisibleRanges(updateHunkSoon),
    vscode.window.onDidChangeVisibleTextEditors(updateHunkSoon),
    lenses.event(updateHunkSoon));

  function markInView(seen: boolean): void {
    const here = hunkHere();
    if (here) current().markSeen([here.span.key], seen);
  }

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

  // The sidebar also passes every selected row, so a command that takes one refuses several
  // instead of silently acting on the clicked one.
  function onOne<T>(run: (target: T) => unknown) {
    return guard((target: T, selected?: unknown) => {
      if (Array.isArray(selected) && selected.length > 1) throw new Error("this works on one row; select only that one");
      return run(target);
    });
  }

  // Buttons and menus pass what they were clicked on; shortcuts pass nothing.
  function onThread<T>(kind: RegExp, run: (target: T | vscode.CommentThread) => unknown) {
    return onOne(async (target?: T) => {
      const found = target ?? await current().threadAtCursor(kind);
      if (found) await run(found);
    });
  }

  function onNote(kind: RegExp, run: (note: Note) => unknown) {
    return guard(async (note?: Note) => {
      const found = note ?? await current().noteAtCursor(kind);
      if (found) await run(found);
    });
  }

  // One thread toggles; several selected sidebar rows are all resolved, or all reopened when none is open.
  const resolveOne = onThread<ThreadTarget>(/^(other:gh:|mine:)/, (target) => current().toggleResolveOnGitHub(target as ThreadTarget));
  const resolveOnGitHub = guard(async (target?: ThreadTarget, selected?: unknown) => {
    if (Array.isArray(selected) && selected.length > 1) {
      const rows = (selected as { kind?: string }[]).filter((node) => node.kind === "ghthread" || node.kind === "thread" || node.kind === "draft");
      if (!rows.length) throw new Error("select thread rows to resolve");
      await current().resolveThreads(rows as ThreadRow[]);
      return;
    }
    await resolveOne(target as ThreadTarget);
  });

  // A draft by its comment in the editor, or the selected ones by their rows in the sidebar.
  function onDrafts(run: (numbers: string[]) => unknown) {
    return guard(async (target?: Note | { n: string }, selected?: unknown) => {
      const r = current();
      if (Array.isArray(selected) && selected.length > 1) {
        // An inline button gets the whole selection, whatever kinds of rows are in it.
        const numbers = (selected as { kind: string; n: string }[])
          .filter((node) => node.kind === "draft" && !r.posted.has(node.n)).map((node) => node.n);
        if (numbers.length) await run(numbers.sort((a, b) => Number(a) - Number(b)));
        return;
      }
      const found = target ?? await r.noteAtCursor(/^(draft|staged)$/);
      if (found) await run([found instanceof Note ? found.key : found.n]);
    });
  }

  // A question by its thread in the editor, or the selected ones by their rows in the sidebar.
  function onQuestions(run: (keys: string[]) => unknown) {
    return guard((target?: vscode.CommentThread | { kind: string; key: string }, selected?: unknown) => {
      if (target && "contextValue" in target) {
        const key = current().about(target);
        return key && run([key]);
      }
      const nodes = Array.isArray(selected) && selected.length > 1 ? selected as { kind: string; key: string }[] : target ? [target as { kind: string; key: string }] : [];
      return run(nodes.filter((node) => node.kind === "question").map((node) => node.key));
    });
  }

  function updateStatus(): void {
    updateHunkSoon();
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

  async function open(dir: string, show = true): Promise<void> {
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
    tree.working = undefined;
    await context.workspaceState.update("lastReview", dir);
    await vscode.commands.executeCommand("setContext", "review.open", true);
    next.onDidChangeSeen(() => {
      tree.refresh();
      lenses.fire();
    });
    next.onDidChange(() => {
      lenses.fire();
      tree.refresh();
      follower.schedule();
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
    if (show) await next.openAll();
  }

  // A keybinding gets neither the thread nor the typed text. VS Code passes both only to the box's
  // first button, so the shortcut presses that one and its command asks the agent instead.
  let askUntil = 0;
  const askInstead = () => {
    const asked = Date.now() < askUntil;
    askUntil = 0;
    return asked;
  };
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
    vscode.commands.registerCommand("review.refresh", guard(async () => {
      const now = current();
      if (now.own && now.target && !now.target.local) {
        await prepare(targetText(now.target), now.backend.dir);
        await open(now.backend.dir, false);
        return;
      }
      await now.sync(true);
    })),
    vscode.commands.registerCommand("review.overview", guard(() => { current(); return overview.show(); })),
    vscode.commands.registerCommand("review.allChanges", guard(() => current().openAll())),
    // The built-in Alt+Z toggles one editor only; flipping the setting makes every diff follow.
    vscode.commands.registerCommand("review.toggleWordWrap", guard(async () => {
      const cfg = vscode.workspace.getConfiguration("diffEditor");
      await cfg.update("wordWrap", cfg.get<string>("wordWrap") === "on" ? "off" : "on", vscode.ConfigurationTarget.Global);
    })),
    vscode.commands.registerCommand("review.markHunk", guard((key: string, seen: boolean) => current().markSeen([key], seen))),
    vscode.commands.registerCommand("review.markHunkAndNext", guard((key?: string, kind?: "pr" | "delta") => {
      // From the keyboard after scrolling away from the cursor: the hunk being read, not the cursor's.
      const editor = vscode.window.activeTextEditor;
      const atCursor = editor && review?.spansFor(editor.document.uri)
        && editor.visibleRanges.some((range) => range.start.line <= editor.selection.active.line && editor.selection.active.line <= range.end.line);
      const here = key === undefined && !atCursor ? hunkHere() : undefined;
      if (here) return current().nextUnseen(here.kind, true, here.span.key);
      return current().nextUnseen(kind, true, typeof key === "string" ? key : undefined);
    })),
    vscode.commands.registerCommand("review.markHunkInView", guard(() => markInView(true))),
    vscode.commands.registerCommand("review.unmarkHunkInView", guard(() => markInView(false))),
    vscode.commands.registerCommand("review.markHunkInViewAndNext", guard(() => {
      const here = hunkHere();
      return current().nextUnseen(here?.kind, !!here, here?.span.key);
    })),
    vscode.commands.registerCommand("review.nextUnseenFromView", guard(() => {
      const here = hunkHere();
      return current().nextUnseen(here?.kind, false, here?.span.key);
    })),
    vscode.commands.registerCommand("review.toggleHunkAtLine", guard((arg?: { lineNumber: number; uri: vscode.Uri }) => {
      const editor = vscode.window.activeTextEditor;
      const uri = arg?.uri ?? editor?.document.uri;
      const line = arg?.lineNumber ?? (editor ? editor.selection.active.line + 1 : 0);
      if (!uri || !line) throw new Error("no line chosen");
      current().toggleAt(uri, line);
    })),
    vscode.commands.registerCommand("review.goToSource", guard(async () => {
      const editor = vscode.window.activeTextEditor;
      if (!editor) throw new Error("no editor open");
      const moved = review?.sourceLine(editor.document.uri, editor.selection.active.line + 1);
      const selection = moved ? new vscode.Range(moved.line - 1, 0, moved.line - 1, 0) : editor.selection;
      await vscode.window.showTextDocument(moved?.uri ?? editor.document.uri, { selection, preview: false });
    })),
    vscode.commands.registerCommand("review.openHunk", guard((key: string) => current().openHunkByKey(key))),
    vscode.commands.registerCommand("review.nextUnseenHunk", guard((kind?: "pr" | "delta", key?: string) => {
      if (typeof key === "string") return current().nextUnseen(kind, false, key);
      // On the left of a diff the cursor still says which hunk to go on from.
      const editor = vscode.window.activeTextEditor;
      const left = editor && !review?.spansFor(editor.document.uri)
        ? review?.placeAt(editor.document.uri, editor.selection.active.line + 1)?.hunk : undefined;
      return left ? current().nextUnseen("pr", false, left.key) : current().nextUnseen();
    })),
    vscode.commands.registerCommand("review.continueReview", guard(() => current().nextUnseen("pr"))),
    vscode.commands.registerCommand("review.nextUnseenSince", guard(() => current().nextUnseen("delta"))),
    vscode.commands.registerCommand("review.markFileSeen", onOne((node: { path: string }) => markFile(node.path, true))),
    vscode.commands.registerCommand("review.markFileUnseen", onOne((node: { path: string }) => markFile(node.path, false))),
    // A cited standard's Markdown at the clause: "12-20" or "1974,2125-2127", the first range.
    vscode.commands.registerCommand("review.openStandard", guard(async (file: string, lines: string) => {
      const [first] = lines.split(",");
      const [start, end] = first.split("-").map(Number);
      const document = await vscode.workspace.openTextDocument(vscode.Uri.file(file));
      const range = new vscode.Range(start - 1, 0, (end || start) - 1, Number.MAX_SAFE_INTEGER);
      await vscode.window.showTextDocument(document, { selection: range, preview: true, viewColumn: vscode.ViewColumn.Beside });
    })),
    vscode.commands.registerCommand("review.sinceReview", guard(() => current().openSinceReview())),
    vscode.commands.registerCommand("review.localChanges", guard((file?: string) =>
      current().openLocal(typeof file === "string" ? file : undefined))),
    vscode.commands.registerCommand("review.moveToHead", guard(moveToHead)),
    vscode.commands.registerCommand("review.revertFile", onOne((node: { kind: string; path: string }) =>
      current().revertFile(node.path, node.kind === "localfile"))),
    vscode.commands.registerCommand("review.openTerminal", guard(() => current().attachTerminal(true))),
    vscode.commands.registerCommand("review.chooseSession", guard(() => current().session(true))),
    vscode.commands.registerCommand("review.useSuggestion", onThread(/^mine/, (thread) => current().useSuggestion(thread))),
    vscode.commands.registerCommand("review.useSuggestionOf", guard((id: string) => current().useSuggestionOf(id))),
    vscode.commands.registerCommand("review.toggleDone", onThread(/^(other:gh:|mine:)/, (target) => current().toggleDone(target))),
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
      const open = r.drafts().filter((item) => !r.posted.has(item.n));
      const unstaged = open.filter((item) => !item.staged).map((item) => item.n);
      const staged = open.length - unstaged.length;
      const detail = [
        unstaged.length ? `Warning: not staged, so NOT posted: comment ${unstaged.join(", ")}.` : "",
        `${staged} staged comment${staged === 1 ? "" : "s"} will be posted.`,
        r.checkout() ? `Post and Clean Up removes the temporary checkout ${r.checkout()} once the agent reports the review posted.` : "",
      ].filter(Boolean).join("\n\n");
      const answer = await vscode.window.showWarningMessage(
        r.target?.gitlab
          ? "Ask the agent to post this review as draft notes on GitLab? They are never submitted; you submit them on GitLab."
          : "Ask the agent to post this review as a pending GitHub review? It is never submitted; you submit it on GitHub.",
        { modal: true, detail },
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
      const shown = await r.revealThread(key);
      if (url && !shown) r.readThread(url);
      if (url && !/^c\d+$/.test(key) && !(r.github.pr?.threads || []).some((t) => t.comments[0]?.url === url && !r.hidden(t))) {
        await vscode.env.openExternal(vscode.Uri.parse(url));
      }
    })),
    vscode.commands.registerCommand("review.addComment", guard((reply: vscode.CommentReply) =>
      askInstead() ? current().ask(reply) : current().addComment(reply))),
    vscode.commands.registerCommand("review.ask", guard((reply: vscode.CommentReply) => {
      askInstead();
      return current().ask(reply);
    })),
    vscode.commands.registerCommand("review.askMore", guard((reply: vscode.CommentReply) => {
      askInstead();
      return current().ask(reply);
    })),
    vscode.commands.registerCommand("review.askSelection", guard(() => current().askSelection())),
    vscode.commands.registerCommand("review.askFromKeyboard", () => {
      askUntil = Date.now() + ASK_WITHIN_MS;
      return vscode.commands.executeCommand("editor.action.submitComment");
    }),
    vscode.commands.registerCommand("review.saveReply", guard((reply: vscode.CommentReply) =>
      askInstead() ? current().ask(reply) : current().saveReply(reply))),
    vscode.commands.registerCommand("review.toggleResolve", onThread(/^mine/, (thread) => current().toggleResolve(thread))),
    vscode.commands.registerCommand("review.editComment", onNote(/^(draft|staged)$/, (note) => current().edit(note, true))),
    vscode.commands.registerCommand("review.cancelEdit", guard((note?: Note) => {
      for (const item of note ? [note] : current().editing()) current().edit(item, false);
    })),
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
        // One checkout that has to stay must not keep the others.
        await removeCheckout(context, item.tree)
          .catch((error: Error) => void vscode.window.showWarningMessage(`Review: ${error.message}`));
      }
    })),
    vscode.commands.registerCommand("review.postNow", onDrafts((numbers) => current().postNow(numbers))),
    vscode.commands.registerCommand("review.stageComment", onDrafts((numbers) => current().setStaged(numbers, true))),
    vscode.commands.registerCommand("review.unstageComment", onDrafts((numbers) => current().setStaged(numbers, false))),
    vscode.commands.registerCommand("review.toggleStaged", onDrafts((numbers) => current().setStaged(numbers))),
    vscode.commands.registerCommand("review.workOnPr", guard(workOnPr)),
    vscode.commands.registerCommand("review.openPr", guard(openPr)),
    vscode.commands.registerCommand("review.openBranchPr", guard(openBranchPr)),
    vscode.commands.registerCommand("review.reviewWithAgent", guard(() => current().reviewWithAgent())),
    vscode.commands.registerCommand("review.fixThread", onThread(/^(other|agent):gh:/, (target) => current().fix(target))),
    vscode.commands.registerCommand("review.fixAndCommit", onOne((target: ThreadTarget) => current().fix(target, true))),
    vscode.commands.registerCommand("review.replyOnGitHub", onThread(/^(other:gh:|mine:)/, (target) => current().replyOnGitHub(target, false))),
    vscode.commands.registerCommand("review.replyAndResolve", onThread(/^(other:gh:|mine:)/, (target) => current().replyOnGitHub(target, true))),
    vscode.commands.registerCommand("review.resolveOnGitHub", resolveOnGitHub),
    vscode.commands.registerCommand("review.copyLink", onThread(/^(other:gh:|mine:)/, async (target) => {
      await vscode.env.clipboard.writeText(current().link(target));
      vscode.window.setStatusBarMessage("Review: link copied", 2000);
    })),
    vscode.commands.registerCommand("review.openOnGitHub", onOne((target: ThreadTarget) =>
      vscode.env.openExternal(vscode.Uri.parse(current().link(target))))),
    vscode.commands.registerCommand("review.postAnswer", onNote(/^answer$/, (note) => current().postAnswer(note))),
    vscode.commands.registerCommand("review.dismissQuestion", onQuestions((keys) => current().dismissQuestions(keys))),
    vscode.commands.registerCommand("review.deleteComment", onDrafts((numbers) => current().deleteDrafts(numbers))),
  );
  // A command has one title, so each button naming its shortcut has a twin with the macOS glyphs.
  for (const { command } of context.extension.packageJSON.contributes.commands as { command: string }[]) {
    if (!command.endsWith(".mac")) continue;
    context.subscriptions.push(vscode.commands.registerCommand(command,
      (...args: unknown[]) => vscode.commands.executeCommand(command.slice(0, -4), ...args)));
  }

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

  function run(command: string, args: string[], cwd?: string): Promise<string> {
    return new Promise((resolve, reject) => cp.execFile(command, args, { cwd, maxBuffer: 16 << 20, timeout: 180000 },
      (error, stdout, stderr) => error ? reject(new Error(stderr.trim() || error.message)) : resolve(stdout)));
  }

  // A PR URL, [host/]owner/repo#N or host/group/project!N, as review_app.py --pr takes it.
  function prTarget(text: string): string | undefined {
    const mr = /^https?:\/\/([^/\s]+)\/(\S+?)\/-\/merge_requests\/(\d+)/.exec(text.trim());
    if (mr) return `${mr[1]}/${mr[2]}!${mr[3]}`;
    const url = /^https?:\/\/([^/\s]+)\/([^/\s]+\/[^/\s]+)\/pull\/(\d+)/.exec(text.trim());
    if (url) return `${url[1] === "github.com" ? "" : `${url[1]}/`}${url[2]}#${url[3]}`;
    return parseTarget(text.trim()) ? text.trim() : undefined;
  }

  interface OpenRequest { label: string; description: string; url: string }

  // The open PRs in this window's repository: all of them, or only the user's own.
  async function openRequests(cwd: string, mine: boolean): Promise<OpenRequest[]> {
    const author = mine ? ["--author", "@me"] : [];
    const limit = mine ? "50" : "200";
    const describe = (branch: string, by: string | undefined, draft: boolean) =>
      [mine ? "" : by, branch, draft ? "draft" : ""].filter(Boolean).join("  ");
    try {
      const out = await run("gh", ["pr", "list", ...author, "--state", "open", "--limit", limit,
        "--json", "number,title,url,headRefName,author,isDraft"], cwd);
      return (JSON.parse(out) as { number: number; title: string; url: string; headRefName: string; author?: { login: string }; isDraft: boolean }[])
        .map((pr) => ({ label: `#${pr.number} ${pr.title}`, description: describe(pr.headRefName, pr.author?.login, pr.isDraft), url: pr.url }));
    } catch (github) {
      // glab returns at most 100 per page.
      const out = await run("glab", ["mr", "list", ...author, "--per-page", mine ? "50" : "100", "--output", "json"], cwd)
        .catch((gitlab) => { throw new Error(`gh: ${(github as Error).message}\nglab: ${(gitlab as Error).message}`); });
      return (JSON.parse(out) as { iid: number; title: string; web_url: string; source_branch: string; author?: { username: string }; draft: boolean }[])
        .map((mr) => ({ label: `!${mr.iid} ${mr.title}`, description: describe(mr.source_branch, mr.author?.username, mr.draft), url: mr.web_url }));
    }
  }

  // One of the listed PRs, or one the user names, which may be closed or elsewhere.
  async function pickPr(title: string, mine: boolean): Promise<string | undefined> {
    const cwd = folders()[0];
    let listed: OpenRequest[] = [];
    if (cwd) {
      listed = await vscode.window.withProgress({ location: vscode.ProgressLocation.Window, title: "Listing PRs" },
        () => openRequests(cwd, mine)).then((found) => found, (error: Error) => {
          log(`list: ${error.message}`);
          void vscode.window.showWarningMessage(`Review: could not list the PRs. ${error.message}`);
          return [];
        });
    }
    const other = { label: "$(edit) Enter a PR URL...", description: "", url: "", alwaysShow: true };
    const picked = await vscode.window.showQuickPick([...listed, other], { title, matchOnDescription: true });
    if (!picked) return undefined;
    const text = picked.url || await vscode.window.showInputBox({
      title, prompt: "A URL, [host/]owner/repo#N or host/group/project!N",
      validateInput: (v) => prTarget(v) ? undefined : "not a PR",
    });
    return text ? prTarget(text) : undefined;
  }

  // The checked-out branch's open PR, and whether someone has reviewed or commented on it.
  async function branchRequest(folder: string): Promise<{ url: string; reviewed: boolean } | undefined> {
    const pr = await run("gh", ["pr", "view", "--json", "url,state,reviews"], folder)
      .then(JSON.parse).catch(() => undefined) as { url: string; state: string; reviews: unknown[] } | undefined;
    if (pr) return pr.state === "OPEN" ? { url: pr.url, reviewed: !!pr.reviews?.length } : undefined;
    const mr = await run("glab", ["mr", "view", "--output", "json"], folder)
      .then(JSON.parse).catch(() => undefined) as { web_url: string; state: string; user_notes_count: number } | undefined;
    return mr && mr.state === "opened" ? { url: mr.web_url, reviewed: !!mr.user_notes_count } : undefined;
  }

  function reviewRoot(): string {
    return resolveHome(vscode.workspace.getConfiguration("review").get<string>("root") || "/tmp/review");
  }

  // Named like the review skill names its directories.
  function targetDir(target: Target): string {
    const host = target.host === "github.com" ? "" : `${target.host.replace(/[^A-Za-z0-9.-]+/g, "_")}-`;
    return path.join(reviewRoot(), `${host}${target.slug.replace(/\//g, "-")}-${target.number}`);
  }

  function threadsDir(target: string): string | undefined {
    const parsed = parseTarget(target);
    if (!parsed || parsed.local) return undefined;
    return `${targetDir(parsed)}-threads`;
  }

  // A PR's existing review, otherwise a folder with the diff and no comments yet.
  function requestDir(parsed: Target): string {
    const existing = reviewDirs(reviewRoot()).map((item) => item.dir).find((dir) => {
      const found = front(dir).target;
      return !dir.endsWith("-threads") && !!found && !found.local && targetText(found) === targetText(parsed);
    });
    return existing || targetDir(parsed);
  }

  async function fetchRequest(target: string, dir: string): Promise<void> {
    // An agent's review stays at the commit it reviewed.
    if (!fs.existsSync(path.join(dir, "summary.md"))) {
      await vscode.window.withProgress({ location: vscode.ProgressLocation.Notification, title: `Fetching ${target}` },
        () => prepare(target, dir));
    }
  }

  async function openPr(): Promise<void> {
    const target = await pickPr("Open a PR", false);
    const parsed = target && parseTarget(target);
    if (!target || !parsed) return;
    const dir = requestDir(parsed);
    await fetchRequest(target, dir);
    await fromAgent(dir, folders()[0] || "", "");
  }

  // The review as it is, on what the PR's branch is now: no agent reads the code again.
  async function moveToHead(): Promise<void> {
    const r = current();
    const { dir } = r.backend;
    await r.sync(true);
    const to = r.prHead();
    if (!r.target || r.target.local) throw new Error("a local review has no PR head to move to");
    if (!to) throw new Error(`the head on ${r.forge} is not known${r.github.error ? `: ${r.github.error}` : ""}`);
    if (to === r.commit) {
      void vscode.window.showInformationMessage("Review: it is already on the PRs head.");
      return;
    }
    const { again } = await vscode.window.withProgress(
      { location: vscode.ProgressLocation.Notification, title: `Moving the review to ${to.slice(0, 7)}` },
      async () => {
        await r.ensure(r.commit, to);
        return JSON.parse(await run("python3", ["-I", scriptPath(), "--move", dir, r.repo])) as { again: string[] };
      });
    // The user's own checkouts are never switched, only the review's.
    if (worktree.isTemporary(r.repo)) await r.worktree().catch(report);
    await open(dir, false);
    if (again.length) {
      void vscode.window.showWarningMessage(
        `Review: moved to ${to.slice(0, 7)}. The code under draft ${again.join(", ")} changed or left the diff; read ${again.length === 1 ? "it" : "them"} again before posting.`);
    } else {
      void vscode.window.showInformationMessage(`Review: moved to ${to.slice(0, 7)}.`);
    }
  }

  function prepare(target: string, dir: string): Promise<string> {
    return run("python3", ["-I", scriptPath(), "--pr", target, dir]);
  }

  // With no review, the panel lists what the checkout has changed, so it is never blank on a dirty tree.
  let listing = Promise.resolve();
  function listWorking(): Promise<void> {
    listing = listing.then(async () => {
      if (review) return;
      let found: { repo: string; files: DiffFile[] } | undefined;
      for (const folder of folders()) {
        if (!(await gitx.isRepo(folder))) continue;
        const [files] = await local.changes(folder, ["HEAD"]).catch(() => [[] as DiffFile[]]);
        if (files.length) {
          found = { repo: folder, files };
          break;
        }
      }
      if (review || JSON.stringify(found) === JSON.stringify(tree.working)) return;
      tree.working = found;
      tree.refresh();
    }).catch((error) => log(`working changes: ${error instanceof Error ? error.message : String(error)}`));
    return listing;
  }

  function close(): void {
    review?.dispose();
    review = undefined;
    tree.review = undefined;
    tree.working = undefined;
    tree.refresh();
    void listWorking();
    updateStatus();
    void vscode.commands.executeCommand("setContext", "review.open", false);
  }

  // Like the GitHub Pull Requests extension: a branch with an open, reviewed PR shows its threads
  // on its files without being asked. A review the user opened is never replaced.
  let detecting = Promise.resolve();
  function detect(): Promise<void> {
    detecting = detecting.then(async () => {
      if (!vscode.workspace.getConfiguration("review").get<boolean>("autoOpen", true)) return;
      if (review && !review.own) return;
      for (const folder of folders()) {
        if (!(await gitx.isRepo(folder))) continue;
        const found = await branchRequest(folder);
        const target = found?.reviewed && prTarget(found.url);
        const dir = target && threadsDir(target);
        if (!target || !dir) continue;
        await prepare(target, dir);
        await context.workspaceState.update(`repo:${dir}`, folder);
        log(`detected ${target} on ${folder}`);
        await open(dir, false);
        return;
      }
      if (review?.own) close();
    }).catch((error) => log(`detect: ${error instanceof Error ? error.message : String(error)}`));
    return detecting;
  }

  // The checked-out branch's PR without picking it from the list, opened on this checkout
  // rather than a temporary one.
  async function openBranchPr(): Promise<void> {
    for (const folder of folders()) {
      if (!(await gitx.isRepo(folder))) continue;
      const found = await vscode.window.withProgress({ location: vscode.ProgressLocation.Window, title: "Looking up the branch's PR" },
        () => branchRequest(folder));
      const target = found && prTarget(found.url);
      const parsed = target && parseTarget(target);
      if (!target || !parsed || parsed.local) continue;
      const dir = requestDir(parsed);
      await fetchRequest(target, dir);
      await context.workspaceState.update(`repo:${dir}`, folder);
      await open(dir);
      return;
    }
    void vscode.window.showInformationMessage("Review: the checked-out branch has no open PR.");
  }

  // Switching or committing moves HEAD; a second later the branch's PR is looked up again.
  let timer: NodeJS.Timeout | undefined;
  async function watchHeads(): Promise<void> {
    for (const folder of folders()) {
      const gitDir = (await gitx.git(folder, ["rev-parse", "--absolute-git-dir"]).catch(() => "")).trim();
      if (!gitDir) continue;
      const watcher = vscode.workspace.createFileSystemWatcher(new vscode.RelativePattern(vscode.Uri.file(gitDir), "HEAD"));
      const later = () => {
        clearTimeout(timer);
        timer = setTimeout(() => void detect(), 1000);
      };
      watcher.onDidChange(later);
      watcher.onDidCreate(later);
      context.subscriptions.push(watcher);
    }
  }

  // The reviewers' threads of the user's own PR, to discuss with the agent and have it fix: a
  // folder like a review's, without comments, opened on a checkout of the PR branch.
  async function workOnPr(): Promise<void> {
    const target = await pickPr("Work on the review threads of your PR", true);
    const parsed = target && parseTarget(target);
    if (!target || !parsed) return;
    const dir = threadsDir(target)!;
    await vscode.window.withProgress({ location: vscode.ProgressLocation.Notification, title: `Fetching ${target}` },
      () => prepare(target, dir));
    // The user's own checkout of the PR branch, where the fixes belong; otherwise a temporary one.
    let branch = "";
    try {
      branch = JSON.parse(fs.readFileSync(path.join(dir, "pr.json"), "utf-8")).headRefName || "";
    } catch {
      // Without pr.json there is no branch to look for.
    }
    for (const folder of folders()) {
      if (!branch || !(await gitx.isRepo(folder)) || !(await gitx.remoteFor(folder, parsed.slug))) continue;
      if ((await gitx.git(folder, ["rev-parse", "--abbrev-ref", "HEAD"]).catch(() => "")).trim() === branch) {
        await context.workspaceState.update(`repo:${dir}`, folder);
        await open(dir);
        return;
      }
    }
    await fromAgent(dir, folders()[0] || "", "");
  }

  context.subscriptions.push(vscode.workspace.onDidChangeConfiguration((event) => {
    if (event.affectsConfiguration("review.agentThread")) review?.redraw();
  }));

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
  void watchHeads();
  // A review whose files were deleted is closed, once the files stay gone through two checks in a
  // row so a rewrite in progress does not count.
  let missing = 0;
  const vanished = setInterval(() => {
    const dir = review?.backend.dir;
    const gone = !!dir && !["comments.md", "threads.md"].some((name) => fs.existsSync(path.join(dir, name)));
    missing = gone ? missing + 1 : 0;
    if (missing < 2) return;
    missing = 0;
    log(`review ${dir} is gone`);
    close();
  }, 3000);
  context.subscriptions.push({ dispose: () => clearInterval(vanished) });
  let working: NodeJS.Timeout | undefined;
  const listSoon = (uri: vscode.Uri) => {
    if (review || /[\\/]\.git([\\/]|$)/.test(uri.fsPath) && !/[\\/]\.git[\\/]index$/.test(uri.fsPath)) return;
    clearTimeout(working);
    working = setTimeout(() => void listWorking(), 1000);
  };
  const edits = vscode.workspace.createFileSystemWatcher("**/*");
  edits.onDidChange(listSoon);
  edits.onDidCreate(listSoon);
  edits.onDidDelete(listSoon);
  context.subscriptions.push(edits);
  const last = made || context.workspaceState.get<string>("lastReview");
  if (made) void open(made).catch(report);
  else {
    // The branch's own PR first; otherwise the review this window showed last.
    void detect().then(() => {
      if (!review && last && !path.basename(last).endsWith("-threads") && reviewDirs(path.dirname(last)).some((item) => item.dir === last)) {
        void open(last).catch(report);
      } else if (!review) void listWorking();
    });
  }
}

export function deactivate(): void {
  review?.dispose();
  review = undefined;
}
