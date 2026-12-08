import * as crypto from "crypto";
import * as path from "path";
import * as vscode from "vscode";
import { DraftComment } from "./backend";
import { quotesMarkdown, splitContext } from "./cites";
import { segments } from "./code";
import { COMMANDS } from "./links";
import { Review, VERDICT_COLOR } from "./review";

function escape(text: string): string {
  return text.replace(/[&<>"']/g, (c) => ({ "&": "&amp;", "<": "&lt;", ">": "&gt;", '"': "&quot;", "'": "&#39;" }[c]!));
}

async function renderText(text: string): Promise<string> {
  if (!text.trim()) return "";
  // The built-in Markdown renderer sanitizes its output, so PR text cannot inject markup.
  return (await vscode.commands.executeCommand<string>("markdown.api.render", text)) || `<pre>${escape(text)}</pre>`;
}

// Prose through VS Code's Markdown renderer; quoted code as a table with its gutter, highlighted
// in the page by the review page's own highlight.js.
async function richText(text: string): Promise<string> {
  const out: string[] = [];
  for (const segment of segments(text)) {
    if (segment.kind === "text") {
      out.push(await renderText(segment.text));
      continue;
    }
    const { lang, rows } = segment.block;
    const body = rows.map((row) => {
      if (row.skip) return `<tr class="skip"><td class="num"></td><td class="sign"></td><td class="src">...</td></tr>`;
      const kind = [row.sign === "+" ? "add" : row.sign === "-" ? "del" : "", row.mark ? "mark" : ""].filter(Boolean).join(" ");
      return `<tr class="${kind}"><td class="num">${escape(row.number)}</td><td class="sign">${row.sign === " " ? "" : escape(row.sign)}${row.mark ? "&gt;" : ""}</td>`
        + `<td class="src"${lang ? ` data-lang="${escape(lang)}"` : ""}>${escape(row.text)}</td></tr>`;
    }).join("");
    out.push(`<table class="code">${body}</table>`);
  }
  return out.join("\n");
}

function link(command: string, args: unknown[], label: string): string {
  return `<a href="command:${command}?${encodeURIComponent(JSON.stringify(args))}">${escape(label)}</a>`;
}

// The highlighter ships with the extension (out/ sits next to media/).
function vendor(): string {
  return path.join(__dirname, "..", "media");
}

const STYLE = `
.sub { margin: 10px 0 4px; font-size: 11px; text-transform: uppercase; letter-spacing: .04em; opacity: .7; }
details { margin: 6px 0; border: 1px solid var(--vscode-widget-border, rgba(128,128,128,.35)); border-radius: 4px; padding: 4px 8px; }
details > summary { cursor: pointer; }
details[open] > summary { margin-bottom: 6px; }
details blockquote { margin: 0; padding: 0 10px; border-left: 3px solid var(--vscode-textBlockQuote-border, #888); }
details img { vertical-align: middle; max-width: 100%; }
table.code { border-collapse: collapse; width: 100%; margin: 8px 0; font-family: var(--vscode-editor-font-family);
  font-size: var(--vscode-editor-font-size); background: var(--vscode-textCodeBlock-background); }
table.code td { padding: 0 6px; white-space: pre; vertical-align: top; }
table.code td.num { color: var(--vscode-editorLineNumber-foreground); text-align: right; user-select: none; width: 1%; }
table.code td.sign { color: var(--vscode-descriptionForeground); user-select: none; width: 1%; }
table.code tr.add td { background: rgba(46, 160, 67, 0.18); }
table.code tr.del td { background: rgba(248, 81, 73, 0.18); }
table.code tr.mark td.num, table.code tr.mark td.sign { color: var(--vscode-editorLineNumber-activeForeground); font-weight: bold; }
table.code tr.mark td { box-shadow: inset 3px 0 0 #1f6feb; }
table.code tr.mark td.src { background: rgba(31, 111, 235, 0.16); }
table.code tr.skip td { color: var(--vscode-descriptionForeground); }
.hljs-keyword, .hljs-selector-tag, .hljs-built_in, .hljs-type { color: #569cd6; }
.hljs-string, .hljs-attr + .hljs-string, .hljs-regexp { color: #ce9178; }
.hljs-number, .hljs-literal { color: #b5cea8; }
.hljs-comment, .hljs-quote { color: #6a9955; font-style: italic; }
.hljs-title, .hljs-title.function_, .hljs-section { color: #dcdcaa; }
.hljs-attr, .hljs-attribute, .hljs-property, .hljs-variable, .hljs-params { color: #9cdcfe; }
.hljs-meta, .hljs-symbol, .hljs-bullet { color: #c586c0; }
.hljs-title.class_, .hljs-class .hljs-title { color: #4ec9b0; }
body.vscode-light .hljs-keyword, body.vscode-light .hljs-built_in, body.vscode-light .hljs-type { color: #0000ff; }
body.vscode-light .hljs-string, body.vscode-light .hljs-regexp { color: #a31515; }
body.vscode-light .hljs-number, body.vscode-light .hljs-literal { color: #098658; }
body.vscode-light .hljs-comment { color: #008000; }
body.vscode-light .hljs-title, body.vscode-light .hljs-section { color: #795e26; }
body.vscode-light .hljs-attr, body.vscode-light .hljs-attribute, body.vscode-light .hljs-property, body.vscode-light .hljs-variable { color: #001080; }
body.vscode-light .hljs-meta { color: #af00db; }
body.vscode-light .hljs-title.class_ { color: #267f99; }
body { font-family: var(--vscode-font-family); font-size: var(--vscode-font-size); color: var(--vscode-foreground);
  max-width: 980px; margin: 0 auto; padding: 16px 24px 48px; line-height: 1.5; }
h1 { font-size: 1.6em; margin-bottom: 4px; }
h2 { font-size: 1.15em; border-bottom: 1px solid var(--vscode-panel-border); padding-bottom: 4px; margin-top: 28px; }
.meta { color: var(--vscode-descriptionForeground); }
.actions a { margin-right: 14px; }
.card { border: 1px solid var(--vscode-panel-border); border-radius: 6px; padding: 8px 12px; margin: 10px 0; }
.card .head { color: var(--vscode-descriptionForeground); font-size: 0.92em; margin-bottom: 4px; }
.avatar { width: 20px; height: 20px; border-radius: 50%; vertical-align: middle; margin-right: 6px; }
.you { border-left: 3px solid var(--vscode-textLink-foreground); }
.agent { border-left: 3px solid var(--vscode-charts-green); }
code, pre { font-family: var(--vscode-editor-font-family); }
pre { background: var(--vscode-textCodeBlock-background); padding: 8px; overflow-x: auto; }
`;

export class Overview implements vscode.Disposable {
  private panel?: vscode.WebviewPanel;

  constructor(private readonly review: () => Review | undefined) {}

  dispose(): void {
    this.panel?.dispose();
  }

  async show(): Promise<void> {
    if (this.panel) {
      this.panel.reveal();
    } else {
      this.panel = vscode.window.createWebviewPanel("review.overview", "Review", vscode.ViewColumn.Active, {
        enableScripts: true,
        localResourceRoots: [vscode.Uri.file(vendor())],
        enableCommandUris: [...COMMANDS, "review.openTerminal", "review.post", "review.chooseSession", "review.chooseRepo", "review.worktree", "review.allChanges", "review.openThread", "review.openDiff"],
      });
      this.panel.onDidDispose(() => { this.panel = undefined; });
    }
    await this.update();
  }

  async update(): Promise<void> {
    const review = this.review();
    if (!this.panel || !review) return;
    const pr = review.state?.pr;
    const parts: string[] = [];
    const rich = (text: string) => richText(review.links(text));
    const render = (text: string) => renderText(review.links(text));
    // The code, then each cited standard collapsed under its label, as in the editor's comments.
    const context = async (item: DraftComment) => {
      const { code, quotes } = splitContext(item.context, item.cites);
      return `<div class="sub">Context, not posted</div>${await rich(code)}${quotes.length ? await renderText(quotesMarkdown(quotes)) : ""}`;
    };
    const face = (login: string | undefined): string => {
      const url = login ? review.github.pr?.avatars?.[login] : undefined;
      return url ? `<img class="avatar" src="${escape(url)}" alt="">` : "";
    };
    this.panel.title = `Review ${review.name}`;
    parts.push(`<h1>${escape(pr?.title || review.name)}</h1>`);
    const meta = [
      pr?.url ? `<a href="${escape(pr.url)}">${escape(review.state?.comments?.target || pr.url)}</a>` : escape(review.state?.comments?.target || ""),
      pr?.author ? `by ${face(pr.author)}${escape(pr.author)}` : "",
      pr?.base ? `${escape(pr.head)} into ${escape(pr.base)}` : "",
      pr?.files ? `${pr.files} files, +${pr.additions ?? 0} -${pr.deletions ?? 0}` : "",
      review.commit ? `head <code>${escape(review.commit.slice(0, 10))}</code>` : "",
    ].filter(Boolean);
    parts.push(`<div class="meta">${meta.join(" &middot; ")}</div>`);
    const session = review.sessionId();
    const where = review.workingTree ? " (checked out at the head)"
      : ` (read from git at the head, so no go-to-definition; ${link("review.worktree", [], "check out the head in a worktree")})`;
    parts.push(`<p class="meta">Code from <code>${escape(review.repo)}</code>${where}. ${link("review.chooseRepo", [], "Change checkout")}<br>
      Questions go to ${session ? `opencode session <code>${escape(session)}</code>` : "a listener"}${review.chat.listening ? ", which is listening" : ""}.
      ${link("review.chooseSession", [], "Change session")} &middot; ${link("review.openTerminal", [], "Open it in a terminal")}</p>`);
    const actions = [link("review.allChanges", [], "Open all changes")];
    if (review.target && !review.target.local) actions.push(link("review.post", [], "Post review..."));
    parts.push(`<p class="actions">${actions.join("")}</p>`);
    if (review.chat.answering || review.chat.queued) {
      parts.push(`<p class="meta">${review.chat.answering ? "The agent is answering" : `${review.chat.queued} question(s) waiting`}...</p>`);
    }
    if (pr?.summary) parts.push(`<h2>Summary</h2>${await render(pr.summary)}`);
    if (pr?.description) parts.push(`<h2>Description</h2>${await render(pr.description)}`);
    const drafts = review.drafts();
    const groups: [string, string, typeof drafts][] = [
      ["Staged", "#8957e5", drafts.filter((item) => !review.posted.has(item.n) && item.staged)],
      ["Not staged", "#1f6feb", drafts.filter((item) => !review.posted.has(item.n) && !item.staged)],
      [`Pending on ${review.forge}`, "#cca700", drafts.filter((item) => review.posted.get(item.n)?.pending)],
      ["Posted", "#3fb950", drafts.filter((item) => review.posted.has(item.n) && !review.posted.get(item.n)!.pending)],
    ];
    for (const [title, color, items] of groups) {
      if (!items.length) continue;
      parts.push(`<h2 style="color:${color}">${title} (${items.length})</h2>`);
      for (const item of items) {
        parts.push(`<div class="card" style="border-left: 3px solid ${color}"><div class="head">${link("review.openThread", [`c${item.n}`], `${item.n}. ${item.location}`)}</div>${await render(item.body)}${await context(item)}</div>`);
      }
    }
    const threads = review.threadDrafts();
    if (threads.length) {
      parts.push(`<h2>Your threads</h2>`);
      for (const item of threads) {
        const color = VERDICT_COLOR[item.verdict] || "inherit";
        const head = `${link("review.openThread", [item.id, item.url], item.id)} <b style="color:${color}">${escape(item.verdict)}</b>: ${escape(item.finding)}
          &middot; resolve: ${item.resolve ? "yes" : "no"}`;
        const extra = item.reply ? `<p><b>Reply draft:</b></p>${await render(item.reply)}` : "";
        parts.push(`<div class="card" style="border-left: 3px solid ${color}"><div class="head">${head}</div>${await rich(item.body)}${extra}</div>`);
      }
    }
    const chat = review.chat.messages;
    if (chat.length) {
      parts.push(`<h2>Questions and answers</h2>`);
      for (const message of chat) {
        const who = message.role === "user" ? `${face(review.github.pr?.viewer)}You` : "Agent";
        const about = message.about === "post" ? "posting" : message.about;
        parts.push(`<div class="card ${message.role === "user" ? "you" : "agent"}"><div class="head">${who} &middot; ${escape(about)}</div>${await rich(message.text)}</div>`);
      }
    }
    const conversation = review.github.pr?.conversation || [];
    if (conversation.length) {
      parts.push(`<h2>Conversation</h2>`);
      for (const item of conversation) {
        const head = `${face(item.author)}${escape(item.author)} ${item.kind === "review" ? escape((item.state || "").toLowerCase().replace("_", " ")) : "commented"}
          &middot; <a href="${escape(item.url)}">${escape(new Date(item.time).toLocaleString())}</a>`;
        parts.push(`<div class="card"><div class="head">${head}</div>${await render(item.body)}</div>`);
      }
    }
    const nonce = crypto.randomBytes(16).toString("base64");
    const hljs = this.panel.webview.asWebviewUri(vscode.Uri.file(path.join(vendor(), "highlight.min.js")));
    // Scripts only from the vendored highlighter and the nonce'd loop below; the text itself
    // comes from the PR and must never run.
    const csp = `default-src 'none'; style-src 'unsafe-inline'; img-src https: data:; `
      + `script-src ${this.panel.webview.cspSource} 'nonce-${nonce}';`;
    this.panel.webview.html = `<!DOCTYPE html><html><head><meta charset="utf-8">
      <meta http-equiv="Content-Security-Policy" content="${csp}"><style>${STYLE}</style></head>
      <body>${parts.join("\n")}
      <script src="${hljs}"></script>
      <script nonce="${nonce}">
        for (const cell of document.querySelectorAll("td.src[data-lang]")) {
          const lang = cell.dataset.lang;
          if (window.hljs && hljs.getLanguage(lang)) {
            cell.innerHTML = hljs.highlight(cell.textContent, { language: lang, ignoreIllegals: true }).value;
          }
        }
      </script></body></html>`;
  }
}
