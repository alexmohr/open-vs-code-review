import * as path from "path";
import * as vscode from "vscode";
import { DiffFile } from "./backend";
import { Review, VERDICT_THEME } from "./review";

export type Node =
  | { kind: "group"; id: "files" | "staged" | "unposted" | "pending" | "posted" | "questions" | "threads" | "others" | "done" | "commits" }
  | { kind: "overview" }
  | { kind: "all" }
  | { kind: "since" }
  | { kind: "local" }
  | { kind: "localfile"; path: string }
  | { kind: "continue" }
  | { kind: "hunk"; path: string; key: string; index: number }
  | { kind: "ghthread"; key: string }
  | { kind: "dir"; path: string; label: string }
  | { kind: "file"; path: string }
  | { kind: "draft"; n: string }
  | { kind: "thread"; id: string }
  | { kind: "question"; key: string }
  | { kind: "commit"; sha: string; title: string }
  | { kind: "note"; text: string }
  | { kind: "idle" }
  | { kind: "working" }
  | { kind: "workfile"; path: string };

const LETTER: Record<string, string> = { added: "A", deleted: "D", renamed: "R", binary: "B", modified: "M" };

export class Tree implements vscode.TreeDataProvider<Node> {
  private readonly changed = new vscode.EventEmitter<Node | undefined>();
  readonly onDidChangeTreeData = this.changed.event;
  review?: Review;
  // The checkout's uncommitted changes, listed while no review is open.
  working?: { repo: string; files: DiffFile[] };

  refresh(): void {
    this.changed.fire(undefined);
  }

  getChildren(node?: Node): Node[] {
    const review = this.review;
    if (!review) {
      const files = this.working?.files || [];
      if (!files.length) return [];
      if (!node) return [{ kind: "idle" }, { kind: "working" }];
      return node.kind === "working" ? files.map((file): Node => ({ kind: "workfile", path: file.path })) : [];
    }
    if (!node) {
      const groups: Node[] = [{ kind: "overview" }, { kind: "all" }];
      if (review.allSpans("pr").length) groups.push({ kind: "continue" });
      if (review.prHead() && review.prHead() !== review.commit) groups.push({ kind: "since" });
      if (review.localChanges) groups.push({ kind: "local" });
      groups.push({ kind: "group", id: "files" });
      for (const id of ["staged", "unposted", "pending", "posted"] as const) {
        if (this.comments(id).length) groups.push({ kind: "group", id });
      }
      if (review.lineQuestions().length) groups.push({ kind: "group", id: "questions" });
      if (review.threadDrafts().length || review.githubThreads(true).length) groups.push({ kind: "group", id: "threads" });
      if (review.githubThreads(false).length) groups.push({ kind: "group", id: "others" });
      if (review.doneThreads().length) groups.push({ kind: "group", id: "done" });
      if (review.github.enabled) groups.push({ kind: "group", id: "commits" });
      return groups;
    }
    if (node.kind === "dir") return this.level(node.path);
    if (node.kind === "local") {
      return (review.localChanges?.files || []).map((file): Node => ({ kind: "localfile", path: file.path }));
    }
    if (node.kind === "file") {
      return review.allSpans("pr").filter((span) => span.path === node.path)
        .map((span, index): Node => ({ kind: "hunk", path: node.path, key: span.key, index }));
    }
    if (node.kind !== "group") return [];
    if (node.id === "files") return this.level("");
    if (node.id === "staged" || node.id === "unposted" || node.id === "pending" || node.id === "posted") {
      return this.comments(node.id).map((item) => ({ kind: "draft", n: item.n }));
    }
    if (node.id === "questions") return review.lineQuestions().map(({ key }) => ({ kind: "question", key }));
    if (node.id === "threads") {
      return [...review.threadDrafts().map((item): Node => ({ kind: "thread", id: item.id })),
        ...review.githubThreads(true).map(({ key }): Node => ({ kind: "ghthread", key }))];
    }
    if (node.id === "others") return review.githubThreads(false).map(({ key }) => ({ kind: "ghthread", key }));
    if (node.id === "done") return review.doneThreads().map(({ key }) => ({ kind: "ghthread", key }));
    if (review.github.error) return [{ kind: "note", text: review.github.error }];
    return (review.github.pr?.commits || []).map((commit) => ({ kind: "commit", sha: commit.sha, title: commit.title }));
  }

  // Only for the rows under "Changed files", the ones the sidebar reveals.
  getParent(node: Node): Node | undefined {
    if (node.kind === "hunk") return { kind: "file", path: node.path };
    if (node.kind !== "file" && node.kind !== "dir") return undefined;
    let parent: Node = { kind: "group", id: "files" };
    let prefix = "";
    for (;;) {
      const next = this.level(prefix).find((n) => n.kind === "dir" && n.path !== node.path && node.path.startsWith(n.path));
      if (next?.kind !== "dir") return parent;
      parent = next;
      prefix = next.path;
    }
  }

  rowId(node: Node): string | undefined {
    if (node.kind === "file") return `file:${node.path}`;
    // The index keeps two identical hunks of a file apart.
    if (node.kind === "hunk") return `hunk:${node.path}:${node.index}:${node.key}`;
    return undefined;
  }

  // One level of the changed files as folders, a folder with a single subfolder and no files
  // shown as one row, like GitHub's file tree.
  private level(prefix: string): Node[] {
    const under = this.review!.files.map((file) => file.path).filter((p) => p.startsWith(prefix));
    const dirs = new Map<string, string>();
    const files: Node[] = [];
    for (const filePath of under) {
      const rest = filePath.slice(prefix.length);
      const cut = rest.indexOf("/");
      if (cut < 0) {
        files.push({ kind: "file", path: filePath });
        continue;
      }
      let name = rest.slice(0, cut);
      if (!dirs.has(name)) {
        let full = prefix + name + "/";
        for (;;) {
          const inside = under.filter((p) => p.startsWith(full)).map((p) => p.slice(full.length));
          const subdirs = new Set(inside.map((p) => p.split("/")[0]).filter((_, i) => inside[i].includes("/")));
          if (subdirs.size !== 1 || inside.some((p) => !p.includes("/"))) break;
          const only = [...subdirs][0];
          name += "/" + only;
          full += only + "/";
        }
        dirs.set(rest.slice(0, cut), name);
      }
    }
    const folders: Node[] = [...dirs.values()].sort().map((name) => ({ kind: "dir", path: prefix + name + "/", label: name }));
    return [...folders, ...files];
  }

  private comments(state: "staged" | "unposted" | "pending" | "posted") {
    const review = this.review!;
    return review.drafts().filter((item) => {
      const posted = review.posted.get(item.n);
      return state === "staged" ? !posted && item.staged : state === "unposted" ? !posted && !item.staged : state === "pending" ? !!posted?.pending : !!posted && !posted.pending;
    });
  }

  private replied(item: vscode.TreeItem): void {
    item.description = `agent replied, ${item.description || ""}`;
    item.iconPath = new vscode.ThemeIcon("hubot", new vscode.ThemeColor("charts.purple"));
  }

  getTreeItem(node: Node): vscode.TreeItem {
    const review = this.review;
    if (!review) return this.idleItem(node);
    switch (node.kind) {
      case "overview": {
        const item = new vscode.TreeItem(review.state?.pr?.title || review.name);
        item.description = review.state?.pr?.url ? `${review.target?.gitlab ? "!" : "#"}${review.target?.number}` : review.state?.comments?.target;
        item.iconPath = new vscode.ThemeIcon("preview");
        item.command = { command: "review.overview", title: "Overview" };
        item.tooltip = "Overview, summary, conversation and the agent's answers";
        return item;
      }
      case "all": {
        const item = new vscode.TreeItem("All changes");
        item.description = `${review.files.length} files in one diff`;
        item.iconPath = new vscode.ThemeIcon("diff-multiple");
        item.command = { command: "review.allChanges", title: "Open All Changes" };
        return item;
      }
      case "dir": {
        const item = new vscode.TreeItem(node.label, vscode.TreeItemCollapsibleState.Expanded);
        item.id = `dir:${node.path}`;
        item.iconPath = vscode.ThemeIcon.Folder;
        item.resourceUri = vscode.Uri.file(path.join(review.repo || "/", node.path));
        return item;
      }
      case "group": {
        const counts = {
          files: ["Changed files", review.files.length],
          staged: ["Staged", this.comments("staged").length],
          unposted: ["Not staged", this.comments("unposted").length],
          pending: [`Pending on ${review.forge}`, this.comments("pending").length],
          posted: ["Posted", this.comments("posted").length],
          questions: ["Questions to the agent", review.lineQuestions().length],
          threads: ["Your threads", review.threadDrafts().length + review.githubThreads(true).length],
          others: ["Other threads", review.githubThreads(false).length],
          done: ["Done for you", review.doneThreads().length],
          commits: ["Commits", review.github.pr?.commits.length || 0],
        } as const;
        const [label, count] = counts[node.id];
        const open = node.id === "files" || node.id === "staged" || node.id === "unposted" || node.id === "pending" || node.id === "questions";
        const item = new vscode.TreeItem(label, open ? vscode.TreeItemCollapsibleState.Expanded : vscode.TreeItemCollapsibleState.Collapsed);
        item.description = String(count);
        if (node.id === "files") {
          const total = review.allSpans("pr").length;
          if (total) item.description = `${count} files, ${total - review.unseen("pr")}/${total} hunks seen`;
        }
        item.id = `group:${node.id}`;
        const icon = { staged: ["check", "charts.purple"], unposted: ["comment-draft", "charts.blue"], pending: ["cloud-upload", "charts.yellow"], posted: ["pass-filled", "charts.green"] } as Record<string, string[]>;
        if (icon[node.id]) item.iconPath = new vscode.ThemeIcon(icon[node.id][0], new vscode.ThemeColor(icon[node.id][1]));
        return item;
      }
      case "file": {
        const file = review.file(node.path)!;
        const hasHunks = review.allSpans("pr").some((span) => span.path === node.path);
        const item = new vscode.TreeItem(path.basename(node.path),
          hasHunks ? vscode.TreeItemCollapsibleState.Collapsed : vscode.TreeItemCollapsibleState.None);
        item.id = this.rowId(node);
        item.contextValue = "file";
        item.resourceUri = vscode.Uri.file(path.join(review.repo || "/", node.path));
        const drafts = review.drafts().filter((c) => review.draftThreadPath(c) === node.path).length;
        const threads = review.githubThreadsFor(node.path).filter((thread) => !review.hidden(thread) && !review.isDone(thread)).length;
        const seen = review.github.seen?.[node.path];
        const notes = [LETTER[file.status] || "M"];
        if (review.isEdited(node.path)) notes.push("edited");
        if (drafts) notes.push(`${drafts} draft${drafts > 1 ? "s" : ""}`);
        if (threads) notes.push(`${threads} thread${threads > 1 ? "s" : ""}`);
        const unseen = review.unseen("pr", node.path);
        const total = review.allSpans("pr").filter((span) => span.path === node.path).length;
        if (total) notes.push(unseen ? `${total - unseen}/${total} seen` : "all seen");
        if (seen?.state === "DISMISSED") {
          notes.push("changed since viewed");
          if (seen.seen) item.contextValue = "changedSinceViewed";
        }
        item.description = notes.filter(Boolean).join("  ");
        // Ticked once every hunk is seen, which a file viewed on GitHub counts as. A tree checkbox
        // has no third state, so a partly seen file stays unticked and shows a pie instead.
        const viewed = seen?.state === "VIEWED";
        if (total || (review.github.enabled && seen)) {
          item.checkboxState = (total ? unseen === 0 : viewed)
            ? vscode.TreeItemCheckboxState.Checked : vscode.TreeItemCheckboxState.Unchecked;
          item.tooltip = `${total - unseen} of ${total} hunks seen. Check to mark all seen${review.github.enabled ? ` and the file viewed${review.target?.gitlab ? "" : " on GitHub"}` : ""}.`;
        }
        if (total && unseen && unseen < total) {
          item.iconPath = new vscode.ThemeIcon("pie-chart", new vscode.ThemeColor("charts.orange"));
        }
        item.command = { command: "review.openDiff", title: "Open Diff", arguments: [node.path] };
        return item;
      }
      case "draft": {
        const draft = review.state?.comments?.items.find((c) => c.n === node.n);
        const first = (draft?.body || "").split("\n").find((line) => line.trim()) || "";
        const item = new vscode.TreeItem(`${node.n}. ${first}`);
        item.id = `draft:${node.n}`;
        item.contextValue = review.posted.has(node.n) ? "postedDraft" : draft?.staged ? "stagedDraft" : "unpostedDraft";
        const posted = review.posted.get(node.n);
        const onGitHub = posted && (review.github.pr?.threads || []).find((t) => t.comments[0]?.url === posted.url);
        item.description = `${onGitHub && review.isDone(onGitHub) ? "done for you, " : ""}${draft?.location || ""}`;
        item.tooltip = new vscode.MarkdownString(draft?.body || "");
        item.iconPath = posted
          ? new vscode.ThemeIcon(posted.pending ? "cloud-upload" : "pass-filled", new vscode.ThemeColor(posted.pending ? "charts.yellow" : "charts.green"))
          : draft?.staged ? new vscode.ThemeIcon("check", new vscode.ThemeColor("charts.purple"))
          : new vscode.ThemeIcon("comment-draft", new vscode.ThemeColor("charts.blue"));
        if (onGitHub ? review.threadReplied(onGitHub) : review.agentReplied(`c${node.n}`)) this.replied(item);
        item.command = { command: "review.openThread", title: "Go to Comment", arguments: [`c${node.n}`] };
        return item;
      }
      case "thread": {
        const thread = review.state?.threads?.items.find((t) => t.id === node.id);
        const item = new vscode.TreeItem(`${node.id} ${thread?.finding || ""}`);
        item.id = `thread:${node.id}`;
        item.contextValue = "draftThread";
        const found = (review.github.pr?.threads || []).find((t) => t.comments[0]?.url === thread?.url);
        item.description = `${found && review.isDone(found) ? "done for you, " : ""}${thread?.verdict || ""}${thread?.resolve ? ", resolve" : ""}${thread?.reply ? ", reply" : ""}`;
        item.tooltip = new vscode.MarkdownString(thread?.body || "");
        const icon = { addressed: "pass-filled", partly: "circle-large-outline", answered: "comment-discussion" }[thread?.verdict || ""] || "error";
        item.iconPath = new vscode.ThemeIcon(icon, new vscode.ThemeColor(VERDICT_THEME[thread?.verdict || ""] || "foreground"));
        item.resourceUri = vscode.Uri.from({ scheme: "review-verdict", path: `/${node.id}`, query: thread?.verdict || "" });
        if (review.agentReplied(node.id)) this.replied(item);
        item.command = { command: "review.openThread", title: "Go to Thread", arguments: [node.id, thread?.url] };
        return item;
      }
      case "question": {
        const question = review.lineQuestions().find((q) => q.key === node.key);
        const asked = question?.messages.filter((message) => message.role === "user") || [];
        const last = asked[asked.length - 1];
        const item = new vscode.TreeItem((asked[0]?.text || "").split("\n")[0].slice(0, 80) || node.key);
        item.id = `question:${node.key}`;
        item.contextValue = "question";
        const at = question ? `${path.basename(question.path)}:${question.start}${question.end > question.start ? `-${question.end}` : ""}` : "";
        const status = last?.status === "queued" ? "queued, " : last?.status === "working" ? "agent working, " : "";
        item.description = `${status}${at}${asked.length > 1 ? `, ${asked.length} questions` : ""}`;
        item.tooltip = new vscode.MarkdownString(question?.messages
          .map((message) => `**${message.role === "user" ? "You" : "Agent"}**: ${message.text}`).join("\n\n---\n\n") || "");
        item.iconPath = new vscode.ThemeIcon("question", new vscode.ThemeColor("charts.purple"));
        if (review.agentReplied(node.key)) this.replied(item);
        item.command = { command: "review.openThread", title: "Go to Question", arguments: [node.key] };
        return item;
      }
      case "hunk": {
        const span = review.allSpans("pr").filter((s) => s.path === node.path)[node.index];
        const seen = !!span && review.seen.has(span.key);
        const lines = span ? (span.end > span.start ? `L${span.start}-${span.end}` : `L${span.start}`) : "";
        const item = new vscode.TreeItem(span?.preview || lines);
        item.id = this.rowId(node);
        item.description = span ? `${lines}  +${span.added} -${span.removed}` : "";
        item.checkboxState = seen ? vscode.TreeItemCheckboxState.Checked : vscode.TreeItemCheckboxState.Unchecked;
        item.tooltip = seen ? "Seen; uncheck to mark it unseen" : "Check to mark this hunk seen";
        item.command = { command: "review.openHunk", title: "Open Hunk", arguments: [node.key] };
        return item;
      }
      case "continue": {
        const unseen = review.unseen("pr");
        const total = review.allSpans("pr").length;
        const item = new vscode.TreeItem(unseen ? (unseen === total ? "Start reviewing" : "Continue reviewing") : "Every hunk seen");
        item.id = "continue";
        item.description = unseen ? `${unseen} of ${total} hunks unseen` : `${total} hunks`;
        item.tooltip = "Open the next hunk you have not marked seen (F7 or Ctrl+Alt+N); mark one with Ctrl+Alt+Enter or the buttons above it";
        item.iconPath = new vscode.ThemeIcon(unseen ? "debug-continue" : "pass-filled",
          new vscode.ThemeColor(unseen ? "charts.orange" : "charts.green"));
        item.command = { command: "review.continueReview", title: "Continue Reviewing" };
        return item;
      }
      case "since": {
        const count = review.newCommits().length;
        const item = new vscode.TreeItem("Since your review");
        item.id = "since";
        // A force-push drops the reviewed commit from the PR's list, so the count is unknown.
        item.description = count ? `${count} new commit${count > 1 ? "s" : ""}` : "history rewritten";
        if (review.delta) {
          const unseen = review.unseen("delta");
          item.description += unseen ? `, ${unseen} unseen hunk${unseen > 1 ? "s" : ""}` : ", all seen";
        }
        item.contextValue = "since";
        item.tooltip = `Changes from the reviewed commit ${review.commit.slice(0, 7)} to the PRs head ${review.prHead()?.slice(0, 7)}`;
        item.iconPath = new vscode.ThemeIcon("diff-multiple", new vscode.ThemeColor("charts.orange"));
        item.command = { command: "review.sinceReview", title: "Since Your Review" };
        return item;
      }
      case "local": {
        const files = review.localChanges?.files || [];
        const item = new vscode.TreeItem("Local changes", vscode.TreeItemCollapsibleState.Collapsed);
        item.id = "local";
        item.description = `${files.length} file${files.length === 1 ? "" : "s"}`;
        item.tooltip = review.target?.local ? "What you changed since the review; its hunks are also under Changed files"
          : `Your changes that are not on ${review.forge} yet; their hunks are also under Changed files`;
        item.iconPath = new vscode.ThemeIcon("edit", new vscode.ThemeColor("charts.yellow"));
        item.command = { command: "review.localChanges", title: "Local Changes" };
        return item;
      }
      case "localfile": {
        const file = review.localChanges?.files.find((f) => f.path === node.path);
        const signs = (file?.hunks || []).flatMap((hunk) => hunk.rows.map(([sign]) => sign));
        const item = new vscode.TreeItem(path.basename(node.path));
        item.id = `local:${node.path}`;
        item.contextValue = "localFile";
        item.resourceUri = vscode.Uri.file(path.join(review.repo || "/", node.path));
        item.description = `${LETTER[file?.status || ""] || "M"}  +${signs.filter((s) => s === "+").length} -${signs.filter((s) => s === "-").length}`;
        item.tooltip = node.path;
        item.command = { command: "review.localChanges", title: "Local Changes", arguments: [node.path] };
        return item;
      }
      case "ghthread": {
        const found = review.githubThreads(true).concat(review.githubThreads(false), review.doneThreads()).find((t) => t.key === node.key);
        const thread = found?.thread;
        const first = thread?.comments[0];
        const line = thread ? thread.line ?? thread.original : null;
        const item = new vscode.TreeItem((first?.body || "").split("\n")[0].slice(0, 80) || node.key);
        item.id = `ghthread:${node.key}`;
        item.contextValue = "ghThread";
        item.description = `${thread ? `${path.basename(thread.path)}:${line ?? "?"}` : ""}${first?.pending ? ", pending" : ""}${thread?.outdated ? ", outdated" : ""}${first ? ` - ${first.author}` : ""}`;
        item.tooltip = new vscode.MarkdownString(thread?.comments.map((c) => `**${c.author}**: ${c.body}`).join("\n\n---\n\n") || "");
        item.iconPath = thread && review.isDone(thread) ? new vscode.ThemeIcon("check", new vscode.ThemeColor("charts.green"))
          : first?.pending ? new vscode.ThemeIcon("cloud-upload", new vscode.ThemeColor("charts.yellow"))
          : new vscode.ThemeIcon("comment-discussion", new vscode.ThemeColor("charts.blue"));
        if (thread && review.threadReplied(thread)) this.replied(item);
        item.command = { command: "review.openThread", title: "Go to Thread", arguments: [node.key, first?.url] };
        return item;
      }
      case "commit": {
        const commit = review.github.pr?.commits.find((c) => c.sha === node.sha);
        const item = new vscode.TreeItem(node.title);
        item.id = `commit:${node.sha}`;
        const fresh = review.newCommits().includes(node.sha);
        item.description = `${fresh ? "new since review, " : ""}${node.sha.slice(0, 7)} ${commit?.author || ""}`;
        item.tooltip = commit?.body || node.title;
        item.iconPath = new vscode.ThemeIcon("git-commit", fresh ? new vscode.ThemeColor("charts.orange") : undefined);
        item.command = { command: "review.openCommit", title: "Open Commit", arguments: [node.sha, node.title] };
        return item;
      }
      case "note":
        return new vscode.TreeItem(node.text);
      default:
        return this.idleItem(node);
    }
  }

  private idleItem(node: Node): vscode.TreeItem {
    const { repo, files } = this.working || { repo: "", files: [] };
    if (node.kind === "working") {
      const item = new vscode.TreeItem("Working changes", vscode.TreeItemCollapsibleState.Expanded);
      item.id = "working";
      item.description = `${files.length} file${files.length === 1 ? "" : "s"}`;
      item.tooltip = `Uncommitted changes in ${repo}`;
      item.iconPath = new vscode.ThemeIcon("edit", new vscode.ThemeColor("charts.yellow"));
      return item;
    }
    if (node.kind === "workfile") {
      const file = files.find((f) => f.path === node.path);
      const signs = (file?.hunks || []).flatMap((hunk) => hunk.rows.map(([sign]) => sign));
      const uri = vscode.Uri.file(path.join(repo, node.path));
      const item = new vscode.TreeItem(path.basename(node.path));
      item.id = `working:${node.path}`;
      item.resourceUri = uri;
      item.description = `${LETTER[file?.status || ""] || "M"}  +${signs.filter((s) => s === "+").length} -${signs.filter((s) => s === "-").length}`;
      item.tooltip = node.path;
      item.command = file?.status === "added" ? { command: "vscode.open", title: "Open", arguments: [uri] }
        : { command: "git.openChange", title: "Open Changes", arguments: [uri] };
      return item;
    }
    const item = new vscode.TreeItem("No review open");
    item.id = "idle";
    item.iconPath = new vscode.ThemeIcon("code-review");
    item.command = { command: "review.open", title: "Open Review" };
    return item;
  }

  async check(event: vscode.TreeCheckboxChangeEvent<Node>): Promise<void> {
    const review = this.review;
    if (!review) return;
    const hunkKeys = new Map<string, boolean>();
    for (const [node, state] of event.items) {
      if (node.kind === "hunk") hunkKeys.set(node.key, state === vscode.TreeItemCheckboxState.Checked);
    }
    for (const seen of [true, false]) {
      const keys = [...hunkKeys].filter(([, value]) => value === seen).map(([key]) => key);
      if (keys.length) review.markSeen(keys, seen);
    }
    for (const [node, state] of event.items) {
      if (node.kind !== "file") continue;
      const viewed = state === vscode.TreeItemCheckboxState.Checked;
      if (review.github.enabled && review.isReviewed(node.path)) await review.backend.seen(node.path, viewed);
      review.markFileViewed(node.path, viewed);
    }
    review.github = await review.backend.github();
    this.refresh();
  }
}
