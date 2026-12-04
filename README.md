# Open VS Code Review

Review GitHub pull requests with an AI agent, then read, refine and post the review in VS Code.

The agent (opencode, or any harness that runs agent skills) reviews a PR with the `review` skill:
research in narrow subagents, every finding verified by a read-only `review-verifier`, the result
an editable `comments.md` and, for a PR you have reviewed before, a report on whether your threads
are addressed. The VS Code extension opens that review in a new window on a temporary checkout of
the PR head:

- the whole diff, with the draft comments and every review thread at their lines;
- drafts split into not posted, pending on GitHub and posted; edit, delete or post one on its own;
- the overview, the commits, what changed since your review, files marked viewed on GitHub;
- hunks marked seen, per PR, so you can continue an interrupted review or re-review only what
  changed: a hunk the author edits counts as unseen again (Ctrl+Alt+Enter marks the hunk at the
  cursor and jumps to the next unseen one, Ctrl+Alt+N jumps);
- the standards a comment cites, collapsed under it, with their formulas rendered and a link to
  the clause in the standard's own file;
- an "Ask" box on every comment and thread that sends the question to the agent session that wrote
  the review, and opens that session in a terminal when none shows it;
- links to the PR open in VS Code instead of the browser;
- the temporary checkout is removed when the window closes, or on "Clean Up".

Nothing is submitted for you: posting creates a pending GitHub review that you submit yourself.

## Layout

| Path | What |
|---|---|
| `skills/review/` | The agent skill: `SKILL.md` and its Python scripts. The only copy of the scripts. |
| `agents/opencode/`, `agents/claude/` | The `review-verifier` subagent the skill uses, per harness. |
| `extension/` | The VS Code extension. Packaging bundles the skill's scripts into it. |

## Install

Requirements: VS Code 1.95+, Node.js 20+, Python 3.10+, git and an authenticated `gh` CLI.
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

Then ask the agent to review a PR ("review PR 123"). When the review is ready, it opens in VS Code.

## Settings

| Setting | Default | |
|---|---|---|
| `review.root` | `/tmp/review` | Where the skill keeps reviews. |
| `review.worktreeRoot` | empty | Where temporary checkouts go and clones are looked for; empty: next to the clone. |
| `review.agent` | `opencode` | `listener` only records questions for `review_app.py --wait`. |
| `review.openTerminal` | `true` | Open the agent session in a terminal when a review opens. |
| `review.terminal` | `terminal` | `kitty`, `iterm` or `terminal` (Terminal.app; `x-terminal-emulator` on Linux). |
| `review.script` | empty | A `review_app.py` to run instead of the bundled one. |

The skill names other skills (`sovd`, `uds`, `doip`, `odx`) as optional yardsticks; without them
it reviews against correctness and the repository's own rules.

## License

MIT, see [LICENSE](LICENSE). `extension/media/highlight.min.js` is highlight.js, BSD-3-Clause, see
`extension/media/highlight.LICENSE`.
