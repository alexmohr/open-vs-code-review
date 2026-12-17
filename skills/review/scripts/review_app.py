"""Local server behind the review's VS Code extension, which edits comments.md and threads.md.

Usage: python3 -I review_app.py <review dir> [--no-open]
       python3 -I review_app.py --pr <[host/]owner/repo#N | host/group/project!N> <dir>
       python3 -I review_app.py --move <review dir> <clone>
       python3 -I review_app.py --stop <review dir>
       python3 -I review_app.py --wait <review dir> [--timeout <seconds>] [--once]
       python3 -I review_app.py --answer <review dir> [<question number>] < answer.md

--move puts a PR's review on the PR's current head without reviewing again: the diff is fetched
anew and every comment follows its lines, through the changes between the two heads in <clone>,
which must have both. A comment whose lines changed is unstaged, so the user reads it again. The
verdicts in threads.md and summary.md stay as they were written.

It serves on 127.0.0.1 with a random port and token, and only reads and writes comments.md and
threads.md in the review directory. For a PR it reads the commits, their diffs, the conversation
and every review thread through `gh`, and marks files viewed there, a flag only the user sees.
Nothing else goes to GitHub; posting stays with the review. A GitLab merge request is read through
`glab`; its viewed flags stay on this machine.

It opens the review in VS Code through the Open VS Code Review extension
(alexmohr.open-vs-code-review), which also bundles these scripts. It records the agent it runs
in (Devin, the opencode session in OPENCODE_SESSION_ID, or Claude Code) in .review-agent.json, so
the editor sends that session its questions. It serves no page, only the extension's API.

One server per review directory: starting it again while it runs only opens the review, unless it
runs older scripts, which it replaces. The extension pings it, and it exits 10 minutes after the
last request. A restart reuses the port and token when it can.

Each comment and thread on the page, and any lines of the diff, take questions for the agent
session that runs the review; they go to chat.jsonl with what they are about. The session
listens with --wait, which exits with the new questions, and replies with --answer. Any agent
harness can do that, so the page needs no API of one. An editor that messages the session for
each question, such as the VS Code extension, has it run --wait --once, which does not ask it to
listen again.

It shows summary.md and the title and description from pr.json, read-only, and the whole pr.diff,
where lines can be asked about or get a new comment.
In comments.md it edits or deletes a comment's text and keeps the generated blocks and cite lines;
an edit stages the comment.
A new comment from the diff becomes a new section with its generated block, built from the diff
alone, so the server stays offline.
In threads.md it records per thread whether to resolve it and an optional reply draft:

    <!-- resolve: yes -->

    <!-- reply -->
    <text>
    <!-- /reply -->
"""

import hashlib
import json
import os
import re
import secrets
import fcntl
import signal
import subprocess
import sys
import threading
import time
from http import HTTPStatus
from http.server import BaseHTTPRequestHandler, ThreadingHTTPServer
from urllib.parse import parse_qs, urlencode, urlsplit

# -I keeps the script's directory off sys.path; build_review.py sits next to this file.
HERE = os.path.dirname(os.path.abspath(__file__))
sys.path.insert(0, HERE)
import build_review as br  # noqa: E402
import review_github  # noqa: E402
import review_gitlab  # noqa: E402
import gitlab_api as gl  # noqa: E402

# Injected text, such as an author's reply quoted in threads.md, must never run as script.
CSP = ("default-src 'none'; script-src 'self'; style-src 'self'; connect-src 'self'; "
       "img-src 'self'; base-uri 'none'; form-action 'none'; frame-ancestors 'none'")
MAX_BODY = 1 << 20
MAX_PROMPT = 20000
CHAT = "chat.jsonl"
WAITER = ".review-wait.json"
SCRIPT = os.path.abspath(__file__)
IDLE = 600
RUNNING = ".review-app.json"

NUMBER = re.compile(r"^## (\d+)\. ")
RESOLVE = re.compile(r"^<!-- resolve: (yes|no) -->\n?", re.M)
REPLY = re.compile(r"^<!-- reply -->\n(.*?)\n?^<!-- /reply -->\n?", re.M | re.S)
# The review's proposal for a reply; never posted, the page copies it into a reply on request.
SUGGESTION = re.compile(r"^<!-- suggestion -->\n(.*?)\n?^<!-- /suggestion -->\n?", re.M | re.S)
# A thread the user dropped from the review in the session; listed above the first comment.
HIDDEN = re.compile(r"^<!-- hidden: (\S+) -->$", re.M)
HTML_COMMENT = re.compile(r"<!--.*?-->", re.S)
# Text the page writes must not start a section or look like a marker.
UNSAFE = re.compile(r"^## |<!--", re.M)


def version(text):
    return hashlib.sha256(text.encode("utf-8")).hexdigest()


def sections(src, start):
    """The text before the first section and the sections, each from its heading on."""
    starts = [m.start() for m in re.finditer(start, src, re.M)]
    if not starts:
        return src, []
    return src[: starts[0]], [src[a:b] for a, b in zip(starts, starts[1:] + [len(src)])]


def front(src):
    target = re.search(r"^target:\s*(\S+)", src, re.M)
    commit = re.search(r"^commit:\s*(\S+)", src, re.M)
    return (target.group(1) if target else ""), (commit.group(1) if commit else "")


def read(path):
    if not os.path.isfile(path):
        return None
    with open(path, encoding="utf-8") as source:
        return source.read()


def write(path, text):
    temporary = f"{path}.tmp-{secrets.token_hex(4)}"
    with open(temporary, "w", encoding="utf-8") as out:
        out.write(text)
    os.replace(temporary, path)


def comments_state(src):
    target, commit = front(src)
    head, parts = sections(src, r"^## ")
    items = []
    for section in parts:
        heading = section.split("\n", 1)[0]
        match, number = br.HEADING.match(heading), NUMBER.match(heading)
        if not match or not number:
            continue
        cut = br.comment_cut(section)
        posted = br.POSTED.search(section)
        items.append({
            "n": number.group(1),
            "posted": posted.group(1) if posted else "",
            "location": heading[number.end():].strip(),
            "context": "\n\n".join(m.group(0).strip() for m in br.CONTEXT.finditer(section)),
            # The standards the context quotes, with the full path the quote's label shortens.
            "cites": [{"label": m.group(1).strip(), "path": m.group(2), "lines": m.group(3)}
                      for m in br.CITE.finditer(section)],
            "body": section[cut:].strip(),
            "staged": br.is_staged(section[:cut], section[cut:]),
        })
    return {"target": target, "commit": commit, "version": version(src), "items": items,
            "hidden": HIDDEN.findall(head)}


def conversations(src):
    """Every comment of each thread in threads.jsonl, keyed by the URL of its first comment."""
    found, decoder, at = {}, json.JSONDecoder(), 0
    while src and at < len(src):
        while at < len(src) and src[at].isspace():
            at += 1
        if at >= len(src):
            break
        try:
            thread, at = decoder.raw_decode(src, at)
        except ValueError:
            break
        nodes = ((thread.get("comments") or {}).get("nodes") or []) if isinstance(thread, dict) else []
        if not nodes:
            continue
        found[nodes[0].get("url")] = [{
            "author": (c.get("author") or {}).get("login") or "ghost",
            "body": c.get("body") or "",
            "url": c.get("url") or "",
            "time": c.get("createdAt") or "",
            "pending": c.get("state") == "PENDING",
        } for c in nodes]
    return found


def threads_state(src, jsonl=None):
    target, commit = front(src)
    _, parts = sections(src, r"^## T\d+ ")
    talk = conversations(jsonl)
    items = []
    for section in parts:
        heading = section.split("\n", 1)[0]
        match = br.VERDICT.match(heading)
        if not match:
            continue
        handle, verdict, finding = match.groups()
        resolve, reply = RESOLVE.search(section), REPLY.search(section)
        suggestion = SUGGESTION.search(section)
        url = br.THREAD.search(section)
        body = section.split("\n", 1)[1] if "\n" in section else ""
        body = SUGGESTION.sub("", REPLY.sub("", RESOLVE.sub("", body)))
        items.append({
            "id": handle,
            "verdict": verdict,
            "finding": finding,
            "url": url.group(1) if url else "",
            "body": body.strip(),
            "resolve": (resolve.group(1) == "yes") if resolve else verdict == "addressed",
            "explicit": bool(resolve),
            "reply": reply.group(1).strip() if reply else "",
            "suggestion": suggestion.group(1).strip() if suggestion else "",
            "conversation": talk.get(url.group(1)) if url else None,
        })
    return {"target": target, "commit": commit, "version": version(src), "items": items}


def checked(text, what):
    text = text.replace("\r\n", "\n").strip()
    if UNSAFE.search(text):
        raise ValueError(f"{what}: a line may not start with `## ` and the text may not contain `<!--`")
    return text


def new_sections(src, adds, diff):
    """Sections for comments written on the page's diff view, numbered after the last one."""
    if not adds:
        return []
    if diff is None:
        raise ValueError("no pr.diff to anchor a new comment in")
    files = br.parse_diff(diff)
    target, commit = br.find_target(src), front(src)[1]
    if target:
        target.positions = gl.positions(diff)
    number = max((int(n) for n in re.findall(r"^## (\d+)\. ", src, re.M)), default=0)
    out = []
    for add in adds:
        path, start, end = str(add.get("path") or ""), int(add.get("start")), int(add.get("end"))
        body = checked(str(add.get("body") or ""), f"new comment on {path}:{start}")
        if not body:
            raise ValueError(f"new comment on {path}:{start}: empty")
        if not re.fullmatch(r"[^\s:]+", path) or start > end:
            raise ValueError(f"new comment: bad location {path}:{start}-{end}")
        hunks = files.get(path, [])
        found = next((rows for _, rows in hunks if {start, end} <= {n for _, n, _ in rows}), None)
        if found is None:
            raise ValueError(f"{path}:{start}-{end} is not inside one hunk of the diff's new side")
        crumbs, rows = br.compact(found, start, end)
        block = br.context_block(target, commit, rows, path, start, end, [],
                                 crumbs=[found[c] for c in crumbs])
        number += 1
        where = f"{path}:{start}" if start == end else f"{path}:{start}-{end}"
        # The user wrote it, so there is nothing left for them to read before it is posted.
        out.append(br.mark_staged(f"## {number}. {where}\n\n{block}\n\n{body}\n\n", body, True))
    return out


def save_comments(src, change, diff=None):
    edits = {str(k): checked(v, f"comment {k}") for k, v in change.get("edits", {}).items()}
    deletes = {str(n) for n in change.get("deletes", [])}
    for number, body in edits.items():
        if not body and number not in deletes:
            raise ValueError(f"comment {number}: empty; delete it instead")
    stages = {str(k): bool(v) for k, v in change.get("stage", {}).items()}
    head, parts = sections(src, r"^## ")
    out = []
    for section in parts:
        number = NUMBER.match(section)
        handle = number.group(1) if number else None
        if handle in deletes:
            continue
        if handle in edits or handle in stages:
            cut = br.comment_cut(section)
            body = section[cut:].strip()
            # Editing a comment means the user read it, so their edit stages it.
            staged = stages.get(handle, handle in edits or br.is_staged(section[:cut], body))
            if handle in edits:
                body = edits[handle]
                section = section[:cut].rstrip("\n") + "\n\n" + body + "\n\n"
            section = br.mark_staged(section, body, staged)
        out.append(section)
    if out and not out[-1].endswith("\n\n"):
        out[-1] = out[-1].rstrip("\n") + "\n\n"
    text = head + "".join(out + new_sections(src, change.get("adds") or [], diff))
    text = text.rstrip("\n") + "\n"
    target, commit = br.find_target(text), front(text)[1]
    if target and diff:
        target.positions = gl.positions(diff)
    if br.SUMMARY.search(text) and br.HEADING.search(text):
        text = br.SUMMARY.sub(lambda _: "\n\n" + br.summary(text, target, commit) + "\n\n", text, count=1)
    return text


def save_threads(src, change):
    actions = {}
    for handle, action in change.get("actions", {}).items():
        actions[handle] = (bool(action.get("resolve")), checked(action.get("reply", ""), handle))
    head, parts = sections(src, r"^## T\d+ ")
    out = []
    for section in parts:
        handle = section.split(" ", 2)[1]
        if handle in actions:
            resolve, reply = actions[handle]
            section = REPLY.sub("", RESOLVE.sub("", section)).rstrip("\n")
            section += f"\n\n<!-- resolve: {'yes' if resolve else 'no'} -->"
            if reply:
                section += f"\n\n<!-- reply -->\n{reply}\n<!-- /reply -->"
            section += "\n\n"
        out.append(section)
    return (head + "".join(out)).rstrip("\n") + "\n"


def pr_state(info, summary):
    """The PR's facts and description from pr.json, and the review's summary.md."""
    if info is None and summary is None:
        return None
    try:
        pr = json.loads(info) if info else {}
    except ValueError:
        pr = {}
    if not isinstance(pr, dict):
        pr = {}
    author = pr.get("author") if isinstance(pr.get("author"), dict) else {}
    # PR templates leave their instructions in HTML comments; the description is what remains.
    description = HTML_COMMENT.sub("", str(pr.get("body") or "")).strip()
    return {
        "version": version(f"{info or ''}\0{summary or ''}"),
        "title": str(pr.get("title") or ""),
        "url": str(pr.get("url") or ""),
        "author": str(author.get("login") or ""),
        "base": str(pr.get("baseRefName") or ""),
        "head": str(pr.get("headRefName") or ""),
        "files": len(pr.get("files") or []),
        "additions": pr.get("additions"),
        "deletions": pr.get("deletions"),
        "description": description,
        "hasInfo": info is not None,
        "summary": (summary or "").strip(),
    }


HUNK_HEADER = re.compile(r"^@@ -(\d+)(?:,(\d+))? \+(\d+)(?:,(\d+))? @@")


def diff_name(text):
    name = text.rstrip("\t\r").split("\t")[0]
    return None if name == "/dev/null" else re.sub(r"^[ab]/", "", name)


def diff_view(text):
    """The diff per file for the page: hunks of [sign, old line, new line, text] rows."""
    files, current, old, new, left, right = [], None, 0, 0, 0, 0
    for line in text.split("\n"):
        if left > 0 or right > 0:
            sign = line[:1] or " "
            if sign == "\\":
                continue
            current["hunks"][-1]["rows"].append(
                [sign, old if sign != "+" else None, new if sign != "-" else None, line[1:]])
            old, left = old + (sign != "+"), left - (sign != "+")
            new, right = new + (sign != "-"), right - (sign != "-")
        elif line.startswith("diff --git "):
            names = re.match(r"diff --git a/(.*) b/(.*)$", line)
            current = {"path": names.group(2) if names else line[11:],
                       "old": names.group(1) if names else "", "status": "modified", "hunks": []}
            files.append(current)
        elif current is None:
            continue
        elif header := HUNK_HEADER.match(line):
            old, left = int(header.group(1)), int(header.group(2) or 1)
            new, right = int(header.group(3)), int(header.group(4) or 1)
            current["hunks"].append({"header": line, "rows": []})
        elif line.startswith("--- ") and diff_name(line[4:]) is None:
            current["status"] = "added"
        elif line.startswith("+++ "):
            name = diff_name(line[4:])
            if name is None:
                current["status"] = "deleted"
            else:
                current["path"] = name
        elif line.startswith("rename from"):
            current["status"] = "renamed"
        elif line.startswith("Binary files"):
            current["status"] = "binary"
    return files


class Review:
    def __init__(self, directory):
        self.comments = os.path.join(directory, "comments.md")
        self.threads = os.path.join(directory, "threads.md")
        self.jsonl = os.path.join(directory, "threads.jsonl")
        self.info = os.path.join(directory, "pr.json")
        self.summary = os.path.join(directory, "summary.md")
        self.diff = os.path.join(directory, "pr.diff")

    def state(self):
        comments, threads = read(self.comments), read(self.threads)
        return {
            "comments": comments_state(comments) if comments is not None else None,
            "threads": threads_state(threads, read(self.jsonl)) if threads is not None else None,
            "pr": pr_state(read(self.info), read(self.summary)),
            "diff": {"version": version(diff)} if (diff := read(self.diff)) is not None else None,
        }

    def github(self):
        """The PR on GitHub or MR on GitLab, or None for a local review."""
        src = read(self.comments) or read(self.threads) or ""
        target = br.find_target(src)
        if not target:
            return None, ""
        key = target.group(0)
        if getattr(self, "_github", (None, None))[0] != key:
            forge = review_gitlab if target.gitlab else review_github
            self._github = (key, forge.Seen(target))
            self.known = set()
        return self._github[1], front(src)[1]

    def reply(self, request):
        """The user's reply to a reviewer, posted when they click to post it."""
        pr, _ = self.github()
        if pr is None:
            raise ValueError("a local review has no threads to reply to")
        thread, body = request.get("thread"), request.get("body") or ""
        if not isinstance(thread, str) or not thread:
            raise ValueError("no thread")
        resolve = request.get("resolve")
        if resolve not in (None, True, False):
            raise ValueError("resolve is true, false or absent")
        return pr.reply(thread, body, resolve)

    def github_state(self):
        pr, head = self.github()
        if pr is None:
            return {"enabled": False}
        try:
            page = pr.page()
            self.known = {commit["sha"] for commit in page["commits"]}
            return {"enabled": True, "head": head, "pr": page, "seen": pr.state(head)}
        except (ValueError, OSError, KeyError, TypeError, subprocess.TimeoutExpired) as error:
            return {"enabled": True, "error": str(error)}

    def commit_diff(self, sha):
        pr, _ = self.github()
        if pr is None:
            raise ValueError("a local review has no commits to show")
        files = diff_view(pr.commit(sha, self.known))
        _, head = self.github()
        # Each new line of the commit at its line at the review's head, where it is still there,
        # so the page can comment on a commit's lines.
        for file in files:
            numbers = sorted({row[2] for hunk in file["hunks"] for row in hunk["rows"] if row[2] is not None})
            file["head"] = {} if file["status"] == "deleted" else pr.line_map(file["path"], sha, head, numbers)
        return {"sha": sha, "files": files}

    def delta(self, path):
        pr, head = self.github()
        if pr is None:
            raise ValueError("a local review has no viewed files")
        since = pr.load().get(path)
        if not since or since == head:
            raise ValueError(f"{path} has no earlier viewed version")
        return {"since": since, "files": diff_view(pr.delta(path, since, head))}

    def mark(self, request):
        pr, head = self.github()
        if pr is None:
            raise ValueError("a local review has no viewed files")
        path = request.get("path")
        if not isinstance(path, str) or not path:
            raise ValueError("no path")
        return pr.mark(path, bool(request.get("viewed")), head)

    def save(self, request):
        """Apply both changes or neither; a file changed since the page read it is refused."""
        planned = []
        for key, path, apply in (("comments", self.comments, save_comments),
                                 ("threads", self.threads, save_threads)):
            change = request.get(key)
            if not change:
                continue
            src = read(path)
            if src is None:
                raise ValueError(f"{os.path.basename(path)} does not exist")
            if change.get("version") != version(src):
                raise FileExistsError(f"{os.path.basename(path)} changed on disk; reload the page")
            extra = (read(self.diff),) if key == "comments" else ()
            planned.append((path, apply(src, change, *extra)))
        for path, text in planned:
            write(path, text)
        return self.state()


class Chat:
    """Questions from the page and the session's answers, one JSON record per line:
    {"role": "user", "id", "about", "text"}, {"role": "claim", "ids"} when --wait hands questions to the
    session, and {"role": "assistant", "reply_to", "text"} from --answer."""

    lock = threading.Lock()

    def __init__(self, directory):
        self.path = os.path.join(directory, CHAT)
        self.waiter = os.path.join(directory, WAITER)

    def records(self):
        found = []
        for line in (read(self.path) or "").splitlines():
            try:
                item = json.loads(line)
            except ValueError:
                continue
            if isinstance(item, dict):
                found.append(item)
        return found

    def append(self, item):
        item["time"] = time.time()
        with open(self.path, "a", encoding="utf-8") as out:
            fcntl.flock(out, fcntl.LOCK_EX)
            out.write(json.dumps(item) + "\n")

    def split(self):
        records = self.records()
        claimed = {i for r in records if r.get("role") == "claim" for i in r.get("ids") or []}
        answered = {i for r in records if r.get("role") == "assistant" for i in r.get("reply_to") or []}
        return records, [r for r in records if r.get("role") == "user"], claimed, answered

    def owner(self):
        try:
            with open(self.waiter, encoding="utf-8") as record:
                return json.load(record).get("pid") or 0
        except (OSError, ValueError, AttributeError):
            return 0

    def state(self):
        records, questions, claimed, answered = self.split()
        unanswered = [q.get("id") for q in questions if q.get("id") not in answered]
        claimed_at = {i: r.get("time") for r in records if r.get("role") == "claim" for i in r.get("ids") or []}
        return {
            "messages": [{"role": r["role"], "about": about_of(r, records), "text": r.get("text") or "",
                          "time": r.get("time"), "mode": r.get("mode"),
                          "status": None if r["role"] != "user" else "answered" if r.get("id") in answered
                          else "working" if r.get("id") in claimed else "queued",
                          "claimed": claimed_at.get(r.get("id")) if r["role"] == "user" else None}
                         for r in records if r.get("role") in ("user", "assistant")],
            "listening": alive(self.owner()),
            "answering": any(i in claimed for i in unanswered),
            "queued": sum(1 for i in unanswered if i not in claimed),
        }

    def ask(self, text, about, mode=None, checkout=None):
        if not isinstance(about, str) or not ABOUT.fullmatch(about):
            raise ValueError("a question is about one comment (c<n>), thread (T<n>), diff lines "
                             "(L:<path>:<lines>), a review thread (gh:<url>) or posting (post)")
        if mode not in (None, "fix", "commit") or (mode and not about.startswith("gh:")):
            raise ValueError("only a review thread can be sent to fix")
        if checkout is not None and (not isinstance(checkout, str) or not os.path.isdir(checkout)):
            raise ValueError("the checkout is not a directory")
        text = str(text or "").replace("\r\n", "\n").strip()
        if not text and mode:
            text = "Fix it."
        if not text:
            raise ValueError("empty question")
        if len(text) > MAX_PROMPT:
            raise ValueError(f"question longer than {MAX_PROMPT} characters")
        with self.lock:
            _, questions, _, answered = self.split()
            # A second click while the first request waits would only queue the same work again.
            if any(q.get("about") == about and q.get("text") == text and q.get("mode") == mode
                   and q.get("id") not in answered for q in questions):
                return self.state()
            number = max((q.get("id") or 0 for q in questions), default=0) + 1
            record = {"role": "user", "id": number, "about": about, "text": text}
            if mode:
                record["mode"] = mode
            if checkout:
                record["checkout"] = checkout
            self.append(record)
        return self.state()


ABOUT = re.compile(r"c\d+|T\d+|post|L:[^\s:<>\"'`&]+:\d+(?:-\d+)?|gh:https://[^\s<>\"'`]+")


def about_of(record, records):
    """What a record is about: its own key, or for an answer the key of the question it answers."""
    if record.get("about"):
        return record["about"]
    asked = {r.get("id"): r.get("about") for r in records if r.get("role") == "user"}
    return next((asked[i] for i in record.get("reply_to") or [] if asked.get(i)), "")


def diff_lines(directory, about):
    """The diff rows a question on the diff view is about, with a few around them, picked ones
    marked with `>`, so the session reads the same lines as the user."""
    _, path, lines = about.split(":", 2)
    start, _, end = lines.partition("-")
    start, end = int(start), int(end or start)
    for file in diff_view(read(os.path.join(directory, "pr.diff")) or ""):
        for hunk in file["hunks"] if file["path"] == path else []:
            rows = hunk["rows"]
            at = [i for i, row in enumerate(rows) if row[2] is not None and start <= row[2] <= end]
            if at:
                window = rows[max(0, at[0] - br.NEAR) : at[-1] + br.NEAR + 1]
                mark = lambda n: ">" if n is not None and start <= n <= end else " "  # noqa: E731
                code = "\n".join(f"{r[0]} {r[2] or '':>5}{mark(r[2])} {r[3]}".rstrip() for r in window)
                return f"pr.diff: {path}:{lines} (new side)", f"```diff\n{code}\n```"
    return f"pr.diff: {path}:{lines} (outside the diff, or no longer in it)", ""


def gh_thread(directory, url):
    """A PR or MR review thread as the session reads it: where it is and what was said."""
    try:
        pr, _ = Review(directory).github()
        found = next((t for t in pr.page()["threads"] if t["comments"] and t["comments"][0]["url"] == url), None)
    except Exception as error:  # the thread is still named by its URL
        return f"(could not read the thread: {error})"
    if not found:
        return "(the thread is no longer on the PR)"
    where = f"{found['path']}:{found['line'] or found['original']}"
    state = ", ".join(s for s in ("resolved" if found["resolved"] else "open",
                                  "outdated" if found["outdated"] else "") if s)
    said = "\n\n".join(f"{c['author']}:\n{c['body']}" for c in found["comments"])
    return f"{where} ({state})\n\n{said}"


def heading(directory, about):
    """The section heading a question is about, so the session finds it without guessing."""
    if about.startswith("L:"):
        return diff_lines(directory, about)[0]
    if about.startswith("gh:"):
        return f"the review thread {about[3:]}"
    name, pattern = (("comments.md", rf"^## {about[1:]}\. .*$") if about.startswith("c")
                     else ("threads.md", rf"^## {about} .*$"))
    found = re.search(pattern, read(os.path.join(directory, name)) or "", re.M)
    return f"{name}: {found.group(0)}" if found else f"{name}: {about} (no longer in the file)"


def wait(directory, timeout, once=False):
    """Block until the page has a new question, print it for the session, and exit."""
    chat, me, start = Chat(directory), os.getpid(), time.monotonic()
    remember_agent(directory)
    write(chat.waiter, json.dumps({"pid": me}))
    try:
        while True:
            if chat.owner() != me:
                print("Another --wait took over listening for this review; this one stopped.")
                return 5
            last = running(directory)
            # Give a page server started just before this a moment to record itself.
            if (not last or not alive(last["pid"])) and time.monotonic() - start > 10:
                print("The review page is not running, so no questions can come. Stop listening; "
                      "start the page again to take questions.")
                return 4
            _, questions, claimed, answered = chat.split()
            new = [q for q in questions if q.get("id") not in claimed and q.get("id") not in answered]
            # Questions first: posting waits until refinements asked before it are answered.
            if any(q.get("about") != "post" for q in new):
                new = [q for q in new if q.get("about") != "post"]
            if new:
                chat.append({"role": "claim", "ids": [q.get("id") for q in new]})
                print(delivery(directory, new, once))
                return 0
            if timeout and time.monotonic() - start >= timeout:
                print("No question yet. Run --wait again to keep listening.")
                return 3
            time.sleep(1)
    finally:
        if chat.owner() == me:
            os.remove(chat.waiter)


def delivery(directory, questions, once=False):
    if any(q.get("about") == "post" for q in questions):
        return f"""The user clicked Post on the review page of {directory}. That is the explicit OK
to post this review (step 5 of the review skill): run
python3 -I {SCRIPT.replace('review_app.py', 'build_review.py')} --post {directory}
It checks the head, creates or appends to the pending review (draft notes on GitLab), verifies it and
acts on the thread choices. Never submit it. If it exits with status 3 the head moved: refresh as step 5 says and
run it again. Then report to the page what was posted (the review URL, comments added, replies,
resolved threads, or what blocked posting){" and listen again" if not once else ""}:

python3 -I {SCRIPT} --answer {directory} {questions[0].get('id')} <<'ANSWER'
<the report, in Markdown>
ANSWER{"" if once else chr(10) + f"python3 -I {SCRIPT} --wait {directory}"}"""
    def one(question):
        about = question.get("about") or ""
        code = diff_lines(directory, about)[1] if about.startswith("L:") else ""
        thread = f"\n\nThe thread:\n{gh_thread(directory, about[3:])}" if about.startswith("gh:") else ""
        kind = {"fix": "Fix request", "commit": "Fix-and-commit request"}.get(question.get("mode"), "Question")
        where = f" Work in the checkout {question['checkout']}." if question.get("checkout") else ""
        return (f"{kind} {question.get('id')}, about {heading(directory, about)}:{where}\n"
                f"{question.get('text')}" + (f"\n\nThe lines:\n{code}" if code else "") + thread)

    asked = "\n\n".join(one(q) for q in questions)
    commands = "\n".join(f"python3 -I {SCRIPT} --answer {directory} {q.get('id')} <<'ANSWER'\n"
                         f"<the answer to question {q.get('id')}, in Markdown>\nANSWER" for q in questions)
    threads = THREADS if any((q.get("about") or "").startswith("gh:") for q in questions) else ""
    threads += FIX if any(q.get("mode") for q in questions) else ""
    threads += COMMIT if any(q.get("mode") == "commit" for q in questions) else ""
    return f"""The user asked on the review page of {directory}:

{asked}

Treat this as the user's message in this session. Re-read the section first. When it asks for a
change, rewrite that comment's text in comments.md (keep its generated blocks and cite lines and
rerun --context if the anchor changed), or the thread's suggestion or reply block in threads.md,
in the same style. A question about pr.diff lines is asked on the page's diff view: answer it
from the code, researching like a finding. Only when it asks for a comment, check the claim and
add one section at the end of comments.md, `## <last number + 1>. <path>:<lines>`, on those new
lines, in the review's comment style, then rerun --context. Answer briefly with what you changed or
why not; the page shows the new text.{threads}
Then send the answer to the page{"" if once else " and listen again"}. Each question has its own thread:
answer each with its own command, holding only what concerns that question, never one answer for
several:

{commands}
""" + ("\n" + ONCE if once else f"""python3 -I {SCRIPT} --wait {directory}

Run --wait in the background when this harness tells you once a background command exits;
otherwise in the foreground with --timeout 540, again after each exit 3.""")


# Questions on the reviewers' threads of the user's own PR, and requests to fix them.
THREADS = """

A question about a review thread: read the thread and the code and discuss it with the
user; change nothing until a fix request asks."""
FIX = """ A fix request is about a reviewer's point on the user's
own PR, to address in the checkout it names. The user's words in the request come first: when they
say what to do, do that, and only say so if you think it is wrong. Without such words, check the
reviewer's point against the code; if it does not hold, change nothing and say why. Otherwise make
the smallest change that addresses it, follow the repository's own rules (AGENTS.md, CLAUDE.md,
contributing guides) and run its relevant checks. Leave the change uncommitted (unless it is a
fix-and-commit request), never push and never write to GitHub or GitLab. Always answer, also when you change
nothing: a short summary of what you changed, file by file, and which checks ran with what result.
End the answer with a `### Reply` section: a short reply to the reviewer, in the user's voice, that
the user may post."""
COMMIT = """ A fix-and-commit request also commits the change as one commit in the
repository's style, with the trailers it requires; name the commit in the answer. On a detached
HEAD, commit anyway and name the push command (git push <remote> HEAD:<the PR branch from
pr.json>)."""


# The editor messages the session again for the next question, so a listener would only block it.
ONCE = ("Do not listen again: the editor sends this session a message for each new question. Send the\n"
        "answer with --answer before your turn ends, also while a background check still runs: until\n"
        "then the question shows as being worked on.")


def answer(directory, number=None, every=False):
    """Record an answer to one question, so it shows in that question's thread only."""
    chat = Chat(directory)
    text = sys.stdin.read().strip()
    if not text:
        sys.exit("empty answer on stdin")
    _, questions, claimed, answered = chat.split()
    pending = [q.get("id") for q in questions if q.get("id") in claimed and q.get("id") not in answered]
    if number is not None:
        if number not in pending:
            sys.exit(f"question {number} is not waiting for an answer; waiting: {pending or 'none'}")
        pending = [number]
    elif len(pending) > 1 and not every:
        sys.exit(f"questions {', '.join(map(str, pending))} are waiting; answer each on its own with "
                 f"--answer {directory} <question number>, with only what concerns that question")
    # --all is for a recovered text that cannot be split: each thread gets its own copy.
    for one in pending or [None]:
        chat.append({"role": "assistant", "reply_to": [] if one is None else [one], "text": text})
    print(f"answer shown on the page{' for question ' + ', '.join(map(str, pending)) if pending else ''}")


class Handler(BaseHTTPRequestHandler):
    server_version = "review-app"

    def log_message(self, *args):
        pass

    def send(self, status, body, kind="application/json; charset=utf-8"):
        data = body if isinstance(body, bytes) else json.dumps(body).encode("utf-8")
        self.send_response(status)
        self.send_header("Content-Type", kind)
        self.send_header("Content-Length", str(len(data)))
        self.send_header("Content-Security-Policy", CSP)
        self.send_header("Cache-Control", "no-store")
        self.send_header("X-Content-Type-Options", "nosniff")
        self.send_header("Referrer-Policy", "no-referrer")
        self.end_headers()
        self.wfile.write(data)

    def allowed(self, token):
        # The Host check stops DNS rebinding; the token stops other pages and local users.
        if self.headers.get("Host") != self.server.host:
            return False
        return token is not None and secrets.compare_digest(token, self.server.token)

    def do_GET(self):
        url = urlsplit(self.path)
        if url.path == "/":
            return self.send(HTTPStatus.GONE, {"error": "the review page is archived; open the review in VS Code"})
        if url.path in ("/api/state", "/api/ping", "/api/chat", "/api/diff", "/api/github", "/api/commit",
                        "/api/delta"):
            if not self.allowed(self.headers.get("X-Review-Token")):
                return self.send(HTTPStatus.FORBIDDEN, {"error": "forbidden"})
            self.server.seen = time.monotonic()
            if url.path == "/api/ping":
                return self.send(HTTPStatus.OK, {"ok": True})
            if url.path == "/api/chat":
                return self.send(HTTPStatus.OK, self.server.chat.state())
            query = parse_qs(url.query)
            try:
                if url.path == "/api/github":
                    return self.send(HTTPStatus.OK, self.server.review.github_state())
                if url.path == "/api/commit":
                    return self.send(HTTPStatus.OK, self.server.review.commit_diff(query.get("sha", [""])[0]))
                if url.path == "/api/delta":
                    return self.send(HTTPStatus.OK, self.server.review.delta(query.get("path", [""])[0]))
            except (ValueError, OSError, subprocess.TimeoutExpired) as error:
                return self.send(HTTPStatus.BAD_REQUEST, {"error": str(error)})
            if url.path == "/api/diff":
                diff = read(self.server.review.diff)
                return self.send(HTTPStatus.OK, {"version": version(diff or ""), "files": diff_view(diff or "")})
            return self.send(HTTPStatus.OK, self.server.review.state())
        self.send(HTTPStatus.NOT_FOUND, {"error": "not found"})

    def do_POST(self):
        path = urlsplit(self.path).path
        if path not in ("/api/save", "/api/chat", "/api/seen", "/api/reply"):
            return self.send(HTTPStatus.NOT_FOUND, {"error": "not found"})
        origin = self.headers.get("Origin")
        if not self.allowed(self.headers.get("X-Review-Token")) or (
            origin is not None and origin != f"http://{self.server.host}"
        ):
            return self.send(HTTPStatus.FORBIDDEN, {"error": "forbidden"})
        self.server.seen = time.monotonic()
        if not self.headers.get("Content-Type", "").startswith("application/json"):
            return self.send(HTTPStatus.UNSUPPORTED_MEDIA_TYPE, {"error": "JSON only"})
        length = int(self.headers.get("Content-Length") or 0)
        if not 0 < length <= MAX_BODY:
            return self.send(HTTPStatus.REQUEST_ENTITY_TOO_LARGE, {"error": "body too large"})
        try:
            request = json.loads(self.rfile.read(length))
            if path == "/api/chat":
                return self.send(HTTPStatus.OK, self.server.chat.ask(request.get("text"), request.get("about"),
                                                                     request.get("mode"), request.get("checkout")))
            if path == "/api/seen":
                return self.send(HTTPStatus.OK, self.server.review.mark(request))
            if path == "/api/reply":
                return self.send(HTTPStatus.OK, self.server.review.reply(request))
            return self.send(HTTPStatus.OK, self.server.review.save(request))
        except FileExistsError as error:
            return self.send(HTTPStatus.CONFLICT, {"error": str(error)})
        except (ValueError, KeyError, TypeError, AttributeError, OSError, subprocess.TimeoutExpired) as error:
            return self.send(HTTPStatus.BAD_REQUEST, {"error": str(error)})


def alive(pid):
    if pid <= 0:
        return False
    try:
        os.kill(pid, 0)
    except (ProcessLookupError, PermissionError):
        return False
    return True


def running(directory):
    """The last server's record for this directory, if any."""
    try:
        with open(os.path.join(directory, RUNNING), encoding="utf-8") as record:
            return json.load(record)
    except (OSError, ValueError):
        return None


def record(directory, data):
    # The token in it opens the page, so only the user may read it.
    path = os.path.join(directory, RUNNING)
    descriptor = os.open(path, os.O_WRONLY | os.O_CREAT | os.O_TRUNC, 0o600)
    with os.fdopen(descriptor, "w", encoding="utf-8") as out:
        json.dump(data, out)


EXTENSION = "alexmohr.open-vs-code-review-"


def vscode_extension():
    """Whether the review extension is installed in VS Code, read from its extensions folder so
    it works without `code` on PATH and in no time."""
    root = os.path.expanduser("~/.vscode/extensions")
    try:
        with open(os.path.join(root, ".obsolete"), encoding="utf-8") as record:
            removed = {name for name, gone in json.load(record).items() if gone}
    except (OSError, ValueError, AttributeError):
        removed = set()
    try:
        return any(name.startswith(EXTENSION) and name not in removed for name in os.listdir(root))
    except OSError:
        return False


AGENT = ".review-agent.json"


def remember_agent(directory):
    """The agent running the review, so the editor sends its questions there.

    Devin goes first: it is often started from a Claude Code or opencode shell and inherits their
    variables, while DEVIN_TRACEPARENT is only set for Devin's own tools. Claude Code cannot be
    prompted from outside, so its questions wait for a listener.
    """
    session = os.environ.get("OPENCODE_SESSION_ID", "")
    if os.environ.get("DEVIN_TRACEPARENT"):
        record, session = {"agent": "devin"}, ""
    elif re.fullmatch(r"ses_[A-Za-z0-9]+", session):
        record = {"agent": "opencode", "opencode": session}
    elif os.environ.get("CLAUDECODE"):
        record, session = {"agent": "claude"}, ""
    else:
        return ""
    write(os.path.join(directory, AGENT), json.dumps(record))
    return session


def repository():
    """The checkout the agent works in, for a local review the editor opens on."""
    try:
        out = subprocess.run(["git", "rev-parse", "--show-toplevel"], capture_output=True, text=True, timeout=10)
    except (OSError, subprocess.SubprocessError):
        return ""
    return out.stdout.strip() if out.returncode == 0 else ""


def show(directory):
    session = remember_agent(directory)
    if not vscode_extension():
        print("not opened: the VS Code extension alexmohr.open-vs-code-review is not installed", flush=True)
        return
    query = {"dir": directory, "repo": repository(), "session": session}
    link = "vscode://alexmohr.open-vs-code-review/open?" + urlencode({k: v for k, v in query.items() if v})
    opener = "open" if sys.platform == "darwin" else "xdg-open"
    try:
        subprocess.run([opener, link], check=True, timeout=30, stdout=subprocess.DEVNULL, stderr=subprocess.DEVNULL)
        print("opened in VS Code", flush=True)
    except (OSError, subprocess.SubprocessError) as error:
        print(f"not opened in VS Code: {error}", flush=True)


def stop(directory):
    last = running(directory)
    if not last or not alive(last["pid"]):
        sys.exit("not running")
    os.kill(last["pid"], signal.SIGTERM)
    print(f"stopped {last['pid']}")


def code_version():
    """A hash of the scripts the server runs. By content, so the skill's copy and the one bundled
    with the extension agree when they are the same."""
    here = os.path.dirname(os.path.abspath(__file__))
    digest = hashlib.sha256()
    for name in sorted(n for n in os.listdir(here) if n.endswith(".py")):
        with open(os.path.join(here, name), "rb") as script:
            digest.update(name.encode() + b"\0" + script.read())
    return digest.hexdigest()[:16]


def serve(directory, opening):
    review = Review(directory)
    if read(review.comments) is None and read(review.threads) is None:
        sys.exit(f"no comments.md or threads.md in {directory}")
    last = running(directory)
    if last and alive(last["pid"]) and last.get("code") != code_version():
        # Started from older scripts: stop it, so the review gets what was deployed since.
        os.kill(last["pid"], signal.SIGTERM)
        for _ in range(50):
            if not alive(last["pid"]):
                break
            time.sleep(0.1)
    if last and alive(last["pid"]):
        print(last["url"], flush=True)
        if opening:
            show(directory)
        return
    server = None
    if last:
        try:
            server = ThreadingHTTPServer(("127.0.0.1", last["port"]), Handler)
            server.token = last["token"]
        except OSError:
            server = None
    if server is None:
        server = ThreadingHTTPServer(("127.0.0.1", 0), Handler)
        server.token = secrets.token_urlsafe(24)
    port = server.server_address[1]
    server.review, server.seen = review, time.monotonic()
    server.chat = Chat(directory)
    review_github.prune_in_background()
    server.host = f"127.0.0.1:{port}"
    url = f"http://{server.host}/?t={server.token}"
    record(directory, {"pid": os.getpid(), "port": port, "token": server.token, "url": url, "code": code_version()})

    def watch():
        while time.monotonic() - server.seen < IDLE:
            time.sleep(15)
        server.shutdown()

    threading.Thread(target=watch, daemon=True).start()
    signal.signal(signal.SIGTERM, lambda *_: threading.Thread(target=server.shutdown).start())
    print(url, flush=True)
    if opening:
        show(directory)
    try:
        server.serve_forever()
    except KeyboardInterrupt:
        pass
    finally:
        server.server_close()
        # Keep the port and token for a restart; only the pid says it is gone.
        record(directory, {"pid": 0, "port": port, "token": server.token, "url": url})


PR_FIELDS = "title,body,author,url,headRefOid,headRefName,baseRefName,files,additions,deletions"


def pr_facts(target):
    """The PR's facts as JSON text, and its diff."""
    match = br.find_target(f"target: {target}")
    if not match:
        sys.exit(f"the PR must be {br.TARGET_FORM}")
    if match.gitlab:
        facts, diff, _ = gl.facts(match)
        return json.dumps(facts), diff
    host, repo, number = match.groups()

    def gh(*args):
        command = ["gh", "pr", *args, "-R", f"{host}/{repo}" if host else repo]
        result = subprocess.run(command, capture_output=True, text=True, timeout=120)
        if result.returncode != 0:
            sys.exit(result.stderr.strip() or result.stdout.strip())
        return result.stdout

    return gh("view", number, "--json", PR_FIELDS), gh("diff", number)


class Moves:
    """Where the lines of one commit's files are in another commit."""

    def __init__(self, repo, old, new):
        self.repo = repo
        # The user's own git settings must not change the output.
        diff = self.git("-c", "core.quotePath=false", "-c", "diff.interHunkContext=0", "diff", "--no-color",
                        "--no-ext-diff", "--no-textconv", "-M", "-U0", "--src-prefix=a/", "--dst-prefix=b/",
                        old, new, "--")
        # By old path: the new path, None for a deleted file, and the hunks.
        self.files = {}
        path, removed, added = None, 0, 0
        for line in diff.split("\n"):
            if removed > 0 or added > 0:
                removed -= line.startswith("-")
                added -= line.startswith("+")
            elif names := re.match(r"diff --git a/(.*) b/\1$", line):
                path = names.group(1)
                self.files[path] = [path, []]
            elif line.startswith("rename from "):
                path = line[len("rename from "):]
            elif line.startswith("rename to "):
                self.files[path] = [line[len("rename to "):], []]
            elif line == "+++ /dev/null":
                self.files[path][0] = None
            elif header := re.match(r"@@ -(\d+)(?:,(\d+))? \+(\d+)(?:,(\d+))? @@", line):
                hunk = tuple(int(n) if n else 1 for n in header.groups())
                self.files[path][1].append(hunk)
                removed, added = hunk[1], hunk[3]

    def git(self, *args):
        result = subprocess.run(["git", "-C", self.repo, *args], capture_output=True, timeout=120)
        if result.returncode != 0:
            raise ValueError(result.stderr.decode(errors="replace").strip())
        return result.stdout.decode("utf-8", errors="replace")

    def find(self, path, start, end):
        """The path and lines now, and whether these lines were changed. The path is None for a
        deleted file."""
        if path not in self.files:
            return path, start, end, False
        now, hunks = self.files[path]
        changed = now is None

        def line(number):
            shift = 0
            for old, removed, new, added in hunks:
                if removed and old <= number < old + removed:
                    return max(1, new + min(number - old, max(added - 1, 0)))
                # Without removed lines, the added ones come after line `old`.
                if number >= old + max(removed, 1):
                    shift += added - removed
            return number + shift

        for old, removed, _, _ in hunks:
            changed |= (old <= end and old + removed > start) if removed else start <= old < end
        first = line(start)
        return now, first, max(first, line(end)), changed


def move_comments(src, moves, diff, old, new):
    """comments.md on the new head, and the numbers of the comments to read again."""
    head, parts = sections(src, r"^## ")
    target, files, again = br.find_target(src), br.parse_diff(diff), []
    target.positions = gl.positions(diff)
    out = []
    for section in parts:
        heading = br.HEADING.match(section)
        if not heading:
            out.append(section)
            continue
        start, end = int(heading.group(2)), int(heading.group(3) or heading.group(2))
        path, start, end, changed = moves.find(heading.group(1), start, end)
        hunks = files.get(path, [])
        if changed or not br.in_one_hunk(hunks, start, end):
            number = NUMBER.match(section)
            if not br.POSTED.search(section):
                again.append(number.group(1) if number else f"{heading.group(1)}:{start}")
                section = br.mark_staged(section, "", False)
        if path is None:
            # Nowhere to go: it stays where it was, to be read and deleted or moved by hand.
            out.append(section)
            continue
        where = f"{path}:{start}" if start == end else f"{path}:{start}-{end}"
        title = heading.group(0).rstrip().replace(heading.group(0).split()[-1], where)
        rest = br.CONTEXT.sub("", section[heading.end():])
        block = ""
        if br.in_one_hunk(hunks, start, end):
            rows = br.merge(br.split_lines(moves.git("show", f"{new}:{path}").encode()), hunks)
            crumbs, window = br.compact(rows, start, end)
            quotes = br.citations(title, section)
            block = br.context_block(target, new, window, path, start, end, quotes,
                                     crumbs=[rows[c] for c in crumbs]) + "\n\n"
        out.append(f"{title}\n\n{block}{rest.lstrip(chr(10))}")
    head = re.sub(rf"^(commit:\s*){re.escape(old)}", rf"\g<1>{new}", head, count=1, flags=re.M)
    text = head + "".join(out)
    if br.SUMMARY.search(text) and br.HEADING.search(text):
        table = br.summary(text, target, new)
        text = br.SUMMARY.sub(lambda _: "\n\n" + table + "\n\n", text, count=1)
    return text, again


def move_chat(path, moves):
    """The questions on lines of the diff, which are kept by those lines."""
    if not os.path.isfile(path):
        return
    with open(path, "r+", encoding="utf-8") as chat:
        fcntl.flock(chat, fcntl.LOCK_EX)
        records = [json.loads(line) for line in chat if line.strip()]
        # These name the lines of a local edit, which neither head has.
        edited = {r.get("about") for r in records if str(r.get("text") or "").endswith(", not in pr.diff._")}
        for record in records:
            about = str(record.get("about") or "")
            if not about.startswith("L:") or about in edited:
                continue
            _, file, lines = about.split(":", 2)
            start, _, end = lines.partition("-")
            file, start, end, _ = moves.find(file, int(start), int(end or start))
            if file is not None:
                record["about"] = f"L:{file}:{start}" + (f"-{end}" if end != start else "")
        chat.seek(0)
        chat.truncate()
        chat.write("".join(json.dumps(r) + "\n" for r in records))


def move(directory, clone):
    comments = os.path.join(directory, "comments.md")
    src = read(comments)
    target, old = front(src or "")
    if not src or target.startswith("local:") or not br.find_target(src):
        raise ValueError("only a PRs review can be moved to its new head")
    chat = Chat(directory).state()
    if chat["answering"] or chat["queued"]:
        raise ValueError("the agent still has a question to answer; move the review after that")
    info, diff = pr_facts(target)
    new = json.loads(info)["headRefOid"]
    if new == old:
        print(json.dumps({"commit": new, "again": []}))
        return
    moves = Moves(clone, old, new)
    # Nothing is written before everything worked; comments.md names the commit, so it goes last.
    text, again = move_comments(read(comments), moves, diff, old, new)
    write(os.path.join(directory, "pr.json"), info)
    write(os.path.join(directory, "pr.diff"), diff)
    lines = os.path.join(directory, "lines.txt")
    if os.path.isfile(lines):
        write(lines, "".join(f"{path}:{number}: {code}\n" for path, hunks in br.parse_diff(diff).items()
                             for _, rows in hunks for sign, number, code in rows if sign == "+"))
    move_chat(os.path.join(directory, CHAT), moves)
    write(comments, text)
    print(json.dumps({"commit": new, "again": again}))


def prepare(directory, target):
    """A folder for a PR without a review, for its author working on the reviewers' threads: the
    PR's diff and facts at its head and a comments.md with no comments. Run again, it moves to the
    new head, unless comments were drafted in it."""
    info, diff = pr_facts(target)
    head = json.loads(info)["headRefOid"]
    os.makedirs(directory, exist_ok=True)
    comments = os.path.join(directory, "comments.md")
    existing = read(comments)
    if existing and re.search(r"^## \d+\. ", existing, re.M):
        print(f"{directory} has drafted comments; left at its commit", file=sys.stderr)
    else:
        write(os.path.join(directory, "pr.json"), info)
        write(os.path.join(directory, "pr.diff"), diff)
        write(comments, f"---\ntarget: {target}\ncommit: {head}\n---\n")
    print(directory)


def main():
    argv, timeout = sys.argv[1:], 0
    if argv[:1] == ["--pr"]:
        if len(argv) != 3:
            sys.exit(__doc__)
        try:
            return prepare(os.path.abspath(argv[2]), argv[1])
        except ValueError as error:
            sys.exit(str(error))
    if argv[:1] == ["--move"]:
        if len(argv) != 3 or not os.path.isdir(argv[1]):
            sys.exit(__doc__)
        try:
            return move(os.path.abspath(argv[1]), argv[2])
        except (ValueError, OSError) as error:
            sys.exit(str(error))
    if "--timeout" in argv:
        at = argv.index("--timeout")
        value = argv[at + 1] if at + 1 < len(argv) else ""
        if not value.isdigit():
            sys.exit(__doc__)
        timeout, argv = int(value), argv[:at] + argv[at + 2:]
    modes = [a for a in argv if a in ("--stop", "--wait", "--answer")]
    args = [a for a in argv if a not in ("--no-open", "--stop", "--wait", "--answer", "--once", "--all")]
    number = None
    if modes == ["--answer"] and len(args) == 2 and args[1].isdigit():
        number = int(args.pop())
    if len(args) != 1 or len(modes) > 1 or not os.path.isdir(args[0]):
        sys.exit(__doc__)
    directory = os.path.abspath(args[0])
    mode = modes[0] if modes else None
    if mode == "--stop":
        stop(directory)
    elif mode == "--wait":
        sys.exit(wait(directory, timeout, "--once" in argv))
    elif mode == "--answer":
        answer(directory, number, "--all" in argv)
    else:
        serve(directory, "--no-open" not in argv)


if __name__ == "__main__":
    main()
