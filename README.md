# Open VS Code Review

Review GitHub and GitLab pull requests with an AI agent, then read, refine and post the review in VS Code.

**[See it in action](https://alexmohr.github.io/open-vs-code-review/)**: screenshots of what it does.

The agent (opencode, or any harness that runs agent skills) reviews a PR with the `review` skill:
research in narrow subagents, every finding verified by a read-only `review-verifier`, the result
an editable `comments.md` and, for a PR you have reviewed before, a report on whether your threads
are addressed. The VS Code extension opens that review in a new window on a temporary checkout of
the PR head:

- the whole diff, with the draft comments and every review thread at their lines;
- drafts split into staged, not staged, pending on GitHub and posted; edit, delete or post one on
  its own. Stage a comment once you read it (the ones you write or edit yourself are staged): only staged comments go into the review, posting
  warns about the others, and a rewrite by the agent unstages it. Select several in the sidebar
  (Shift or Ctrl/Cmd click) to stage, unstage, post or delete them together from the context menu;
- no threads resolved on GitHub or dropped in the agent session;
- the overview, the commits, what changed since your review, files marked viewed on GitHub;
- GitHub threads marked "done for me" (Ctrl+Alt+D), kept on your machine and never sent to
  GitHub: they collapse and move to "Done for you", and a new comment by someone else reopens them;
- an "agent replied" marker on threads and drafts whose last word is the agent's, in the editor,
  the Comments panel and the sidebar, until you read it: the thread stays on screen for a few
  seconds, or you open it from the sidebar;
- your questions on lines of the diff, listed under "Questions to the agent" in the sidebar, the
  latest first; a click opens the thread at its lines, also after a window reload. Dismiss one with
  the "x" on its thread or its row, or several selected ones from the context menu: it leaves the
  sidebar and the diff, stays in the overview, and comes back when you ask about the same lines
  again;
- the same thread actions on the sidebar's thread rows as in the Comments panel;
- hunks marked seen, per PR, so you can continue an interrupted review or re-review only what
  changed: a hunk the author edits counts as unseen again (Ctrl+Alt+Enter marks the hunk at the
  cursor and jumps to the next unseen one, F7 or Ctrl+Alt+N jumps). The buttons are above each hunk,
  also below a long one, and for the hunk in view in the editor's title and the status bar; a hunk
  opens in the diff of its whole file, or in the multi-file diff with `review.hunkView` set to
  `all`;
- the sidebar follows the cursor: it selects the file and hunk you are at in the editor;
- F4 in a diff opens the file on its own at the cursor's line, also from the left side ("Go to
  Source Line" in the context menu);
- your own edits in the review's checkout, shown on save as if they were committed: their hunks join
  the changed files, unseen until you mark them, "Local changes" lists them apart, and comments stay
  on their lines. Nothing is staged or committed for you, and a comment on an edited line can only go to the agent;
- the right side of the diff is your file while the review's branch is checked out, also after the
  PR was rebased and pushed: edit it there, undo a change with the arrow between the two sides, or a
  whole file with "Revert File..." in the sidebar's context menu;
- "Move Review to the PRs New Head", on "Since your review", after the PR's branch changed: no
  agent reviews again, the diff is the current one and your drafts and questions follow their
  lines. A draft whose lines changed or left the diff is unstaged and named, for you to read
  again; the agent's summary and thread verdicts stay as they were;
- the standards a comment cites, collapsed under it, with their formulas rendered and a link to
  the clause in the standard's own file;
- several lines as context for a question: select them and press Ctrl+Alt+A ("Ask Agent About
  Selected Lines" in the context menu), also across hunks or outside them in a changed file; lines
  selected while you ask in an existing thread are sent along;
- an "Ask" box on every comment and thread that sends the question to the agent session that wrote
  the review (`review.openTerminal` also opens that session in a terminal when none shows it);
- your own PR's review threads ("Work on My PR Review Threads..."): discuss a thread with the
  agent, then "Fix with Agent", which fixes it in your checkout of the PR branch, uncommitted
  ("Fix with Agent and Commit" in the context menu commits it; it never pushes), answers in the
  thread with a summary and drafts a reply you post with one click;
- on a branch with an open, reviewed PR, its review threads on your files without being asked
  (setting `review.autoOpen`), with the reviewers' avatars;
- "Open PR for This Branch" opens the checked-out branch's PR on your checkout, without
  picking it from the list or making a temporary checkout;
- links to the PR open in VS Code instead of the browser;
- the temporary checkout is removed when the window closes, or on "Clean Up", unless it has
  uncommitted changes or unpushed commits.

Nothing is submitted for you: posting creates a pending GitHub review that you submit yourself.

## Layout

| Path | What |
|---|---|
| `skills/review/` | The agent skill: `SKILL.md` and its Python scripts. The only copy of the scripts. |
| `agents/opencode/`, `agents/claude/` | The `review-verifier` subagent the skill uses, per harness. |
| `extension/` | The VS Code extension. Packaging bundles the skill's scripts into it. |
| `docs/` | The [website](https://alexmohr.github.io/open-vs-code-review/), served by GitHub Pages. |

## Install

Requirements: VS Code 1.95+, Node.js 20+, Python 3.10+, git and an authenticated `gh` CLI, for GitLab PRs an authenticated `glab` CLI
(`glab auth login --hostname <host>`). On GitLab the review is posted as draft notes, and files
marked viewed stay on your machine.
For the agent connection, [opencode](https://opencode.ai) with its background server.

The skill and the subagent, for opencode:

```bash
mkdir -p ~/.agents/skills ~/.config/opencode/agents
cp -R skills/review ~/.agents/skills/
cp agents/opencode/review-verifier.md ~/.config/opencode/agents/
```

For Claude Code, copy `skills/review` to `~/.claude/skills/` and `agents/claude/review-verifier.md`
to `~/.claude/agents/`.

The extension:

```bash
cd extension
npm ci
npx vsce package
code --install-extension "$PWD"/open-vs-code-review-*.vsix
```

The right-click menus on comments, thread titles and the Comments panel (reply, resolve, fix,
copy link) use proposed VS Code API. To get them, add this to `~/.vscode/argv.json` and restart
VS Code (quit, not reload); without it everything else works, and the thread's title bar still has
resolve, fix and copy link:

```jsonc
"enable-proposed-api": ["alexmohr.open-vs-code-review"]
```

Disable the GitHub Pull Requests extension (`github.vscode-pull-request-github`), at least in
the workspaces you use this one in: on a checked-out PR branch both show the PR's threads on your
files, so each appears twice. In the Extensions view, open its gear menu and choose "Disable" or
"Disable (Workspace)". This extension does not replace its PR list, PR creation, checks or
merging.

Then ask the agent to review a PR ("review PR 123"). When the review is ready, it opens in VS Code.

Or start in VS Code: "Review: Open a PR..." lists the open PRs of the window's
repository and takes the URL of any other. It opens the diff and threads for your own comments;
"Review with Agent" then has an opencode session review it (when the review's agent is not opencode,
it copies the request for you to paste into your agent).

## Keyboard shortcuts

They act on the comment or thread whose lines hold the cursor. On macOS, Ctrl is Control and Alt
is Option, and the buttons show the macOS glyphs; elsewhere they spell out the key names.

| Keys | |
|---|---|
| Ctrl+Alt+S | Stage or unstage the draft |
| Ctrl+Alt+E, Ctrl+Alt+Backspace | Edit, delete the draft |
| Ctrl+Alt+P | Post the draft now |
| Ctrl+Alt+U, Ctrl+Alt+R | Use the suggested reply, toggle resolving on post |
| Ctrl+Alt+C, Ctrl+Alt+Shift+C | Reply on GitHub, reply and resolve |
| Ctrl+Alt+D | Mark the thread done for you only, or undo it |
| Ctrl+Alt+Shift+R | Resolve on GitHub |
| Ctrl+Alt+F | Fix with the agent |
| Ctrl+Alt+Shift+P | Post the agent's answer as a reply |
| Ctrl+Alt+L | Copy the thread's link |
| Cmd/Ctrl+Enter, Escape | In a comment's text box: its first button, cancel an edit |
| Cmd/Ctrl+Shift+Enter | In a comment's text box: ask the agent |

## Settings

| Setting | Default | |
|---|---|---|
| `review.root` | `/tmp/review` | Where the skill keeps reviews. |
| `review.worktreeRoot` | empty | Where temporary checkouts go and clones are looked for; empty: next to the clone. |
| `review.agent` | `opencode` | For reviews that record no agent: `review_app.py` records Devin, opencode or Claude Code per review, so they can run side by side. `listener` only records questions for `review_app.py --wait`. |
| `review.openTerminal` | `false` | Open the agent session in a terminal when a review opens. |
| `review.terminal` | `terminal` | `kitty`, `iterm` or `terminal` (Terminal.app; `x-terminal-emulator` on Linux). |
| `review.script` | empty | A `review_app.py` to run instead of the bundled one. |

The skill names other skills (`sovd`, `uds`, `doip`, `odx`) as optional yardsticks; without them
it reviews against correctness and the repository's own rules.

## License

MIT, see [LICENSE](LICENSE). `extension/media/highlight.min.js` is highlight.js, BSD-3-Clause, see
`extension/media/highlight.LICENSE`.
