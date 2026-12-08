"""What the review page shows from GitHub, read through `gh`: the PR's commits and their diffs,
its conversation, every review thread, and the files the user marked as viewed.

The page server writes to GitHub only to mark a file viewed or not, a flag only the user sees.

GitHub keeps a private viewed flag per file of a PR and resets it to DISMISSED when the file
changes. The cache adds the commit of the review at which the user marked each file viewed, so the
page can show only what changed since:

    ~/.cache/review/seen/<host>/<owner>/<repo>/<number>.json  {"files": {"<path>": "<commit>"}}

The delta is computed from the two versions of the file, not from GitHub's compare, so it stays
right after a force-push or rebase. prune() drops the records of closed and merged PRs; every
page server runs it in the background, at most once a day.
"""

import difflib
import json
import os
import re
import subprocess
import threading
import time

import build_review as br
import gitlab_api as gl

CACHE = os.path.join(os.environ.get("XDG_CACHE_HOME") or os.path.expanduser("~/.cache"), "review", "seen")
PRUNED = os.path.join(CACHE, ".pruned")
DAY = 86400

PAGE = """query($owner: String!, $name: String!, $number: Int!) {
  viewer { login avatarUrl(size: 64) }
  repository(owner: $owner, name: $name) { pullRequest(number: $number) {
    id author { login avatarUrl(size: 64) }
    commits(first: 100) { totalCount nodes { commit { oid messageHeadline messageBody authoredDate
      additions deletions author { name user { login avatarUrl(size: 64) } } } } }
    comments(first: 100) { totalCount nodes { author { login avatarUrl(size: 64) } body createdAt url } }
    reviews(first: 100) { totalCount nodes { author { login avatarUrl(size: 64) } body state submittedAt url } }
    reviewThreads(first: 100) { totalCount nodes { id isResolved isOutdated path line startLine originalLine
      diffSide comments(first: 100) { nodes { author { login avatarUrl(size: 64) } body createdAt url state } } } }
  } } }"""
SHA = re.compile(r"[0-9a-f]{7,40}")

FILES = """query($owner: String!, $name: String!, $number: Int!, $after: String) {
  repository(owner: $owner, name: $name) { pullRequest(number: $number) {
    id files(first: 100, after: $after) { pageInfo { hasNextPage endCursor } nodes { path viewerViewedState } }
  } } }"""
MARK = """mutation($id: ID!, $path: String!) {
  markFileAsViewed(input: {pullRequestId: $id, path: $path}) { clientMutationId } }"""
UNMARK = """mutation($id: ID!, $path: String!) {
  unmarkFileAsViewed(input: {pullRequestId: $id, path: $path}) { clientMutationId } }"""


def graphql(host, query, variables):
    command = ["gh", "api", "graphql", "--input", "-"]
    command += ["--hostname", host] if host else []
    request = json.dumps({"query": query, "variables": variables}).encode()
    result = subprocess.run(command, input=request, capture_output=True, timeout=60)
    if result.returncode != 0:
        raise ValueError("GitHub: " + (result.stdout + result.stderr).decode(errors="replace").strip()[:500])
    return json.loads(result.stdout)["data"]


def write(path, data):
    os.makedirs(os.path.dirname(path), exist_ok=True)
    temporary = f"{path}.tmp-{os.getpid()}"
    with open(temporary, "w", encoding="utf-8") as out:
        json.dump(data, out, indent=1)
    os.replace(temporary, path)


REPLY = """mutation($input: AddPullRequestReviewThreadReplyInput!) {
  addPullRequestReviewThreadReply(input: $input) { comment { url } } }"""
RESOLVE = """mutation($id: ID!) {
  resolveReviewThread(input: { threadId: $id }) { thread { isResolved } } }"""
UNRESOLVE = """mutation($id: ID!) {
  unresolveReviewThread(input: { threadId: $id }) { thread { isResolved } } }"""


class Seen:
    lock = threading.Lock()

    def __init__(self, target):
        """`target` is the build_review.Target of the review's front matter."""
        self.target = target
        self.host, repo, number = target.groups()
        self.owner, self.name = repo.split("/")
        self.number = int(number)
        self.path = os.path.join(CACHE, self.host or "github.com", self.owner, self.name, f"{self.number}.json")
        self.pr = None
        self.deltas = {}
        self.versions = {}

    def load(self):
        try:
            with open(self.path, encoding="utf-8") as record:
                files = json.load(record).get("files")
            return files if isinstance(files, dict) else {}
        except (OSError, ValueError, AttributeError):
            return {}

    def save(self, files):
        if files:
            write(self.path, {"files": files})
        elif os.path.exists(self.path):
            os.remove(self.path)

    def github(self):
        """Each file's viewed state on GitHub: VIEWED, UNVIEWED or DISMISSED (changed since)."""
        states, after = {}, None
        while True:
            data = graphql(self.host, FILES, {"owner": self.owner, "name": self.name,
                                              "number": self.number, "after": after})
            pr = data["repository"]["pullRequest"]
            self.pr = pr["id"]
            states.update({node["path"]: node["viewerViewedState"] for node in pr["files"]["nodes"]})
            if not pr["files"]["pageInfo"]["hasNextPage"]:
                return states
            after = pr["files"]["pageInfo"]["endCursor"]

    def state(self, head):
        """GitHub's flags with the cached commits, which follow them: a file viewed on GitHub was
        seen as it is now, an unviewed one was never seen, and a dismissed one keeps its commit."""
        states = self.github()
        with self.lock:
            files = self.load()
            for path, state in states.items():
                if state == "VIEWED":
                    files[path] = head
                elif state == "UNVIEWED":
                    files.pop(path, None)
            files = {path: commit for path, commit in files.items() if path in states}
            self.save(files)
        return {path: {"state": state, "seen": files.get(path)} for path, state in states.items()}

    def reply(self, thread, body, resolve=None):
        """Publish a reply in a review thread, then resolve it (True) or reopen it (False)."""
        url = None
        if body.strip():
            data = graphql(self.host, REPLY, {"input": {"pullRequestReviewThreadId": thread, "body": body}})
            url = data["addPullRequestReviewThreadReply"]["comment"]["url"]
        if resolve is not None:
            graphql(self.host, RESOLVE if resolve else UNRESOLVE, {"id": thread})
        return {"url": url, "resolved": resolve}

    def page(self):
        """Commits, conversation and review threads, newest data each call."""
        data = graphql(self.host, PAGE, {"owner": self.owner, "name": self.name, "number": self.number})
        pr = data["repository"]["pullRequest"]
        self.pr = pr["id"]
        avatars = {}

        def login(actor):
            name = (actor or {}).get("login") or "ghost"
            if (actor or {}).get("avatarUrl"):
                avatars[name] = actor["avatarUrl"]
            return name

        login(pr.get("author"))
        commits = [{"sha": c["oid"], "title": c["messageHeadline"], "body": c["messageBody"],
                    "time": c["authoredDate"], "additions": c["additions"], "deletions": c["deletions"],
                    "author": login((c["author"] or {}).get("user")) if (c["author"] or {}).get("user")
                    else (c["author"] or {}).get("name") or ""}
                   for c in (node["commit"] for node in pr["commits"]["nodes"])]
        conversation = [{"kind": "comment", "author": login(c["author"]), "body": c["body"], "time": c["createdAt"],
                         "url": c["url"]} for c in pr["comments"]["nodes"]]
        # A pending review is the user's own draft, shown on the Comments and Threads tabs instead.
        conversation += [{"kind": "review", "state": r["state"], "author": login(r["author"]), "body": r["body"],
                          "time": r["submittedAt"], "url": r["url"]}
                         for r in pr["reviews"]["nodes"] if r["state"] != "PENDING"]
        conversation.sort(key=lambda item: item["time"] or "")
        threads = [{"id": t["id"], "path": t["path"], "line": t["line"], "start": t["startLine"], "original": t["originalLine"],
                    "side": t["diffSide"], "resolved": t["isResolved"], "outdated": t["isOutdated"],
                    "comments": [{"author": login(c["author"]), "body": c["body"], "time": c["createdAt"],
                                  "url": c["url"], "pending": c["state"] == "PENDING"}
                                 for c in t["comments"]["nodes"]]}
                   for t in pr["reviewThreads"]["nodes"]]
        truncated = [name for name in ("commits", "comments", "reviews", "reviewThreads")
                     if pr[name]["totalCount"] > len(pr[name]["nodes"])]
        # The user's login, so a comment can be told to be theirs after they edited it on GitHub.
        viewer = login(data.get("viewer")) if data.get("viewer") else ""
        return {"commits": commits, "conversation": conversation, "threads": threads, "truncated": truncated,
                "viewer": viewer, "avatars": avatars}

    def commit(self, sha, known):
        """The diff of one commit of the PR."""
        if not SHA.fullmatch(sha or "") or sha not in known:
            raise ValueError("not a commit of this PR")
        if sha not in self.deltas:
            command = ["gh", "api", f"repos/{self.owner}/{self.name}/commits/{sha}",
                       "-H", "Accept: application/vnd.github.diff"]
            command += ["--hostname", self.host] if self.host else []
            result = subprocess.run(command, capture_output=True, timeout=120)
            if result.returncode != 0:
                raise ValueError("GitHub: " + result.stderr.decode(errors="replace").strip()[:500])
            self.deltas[sha] = result.stdout.decode("utf-8", errors="replace")
        return self.deltas[sha]

    def version(self, path, commit):
        """The lines of a file at a commit, or None where it does not exist."""
        key = (path, commit)
        if key not in self.versions:
            self.versions[key] = next(br.head_versions(self.target, None, commit, path), None)
        return self.versions[key]

    def line_map(self, path, commit, head, numbers):
        """Where the given lines of the file at `commit` are at `head`: only lines that are still
        there unchanged, matched by difflib, so a comment on them lands on the same code."""
        if commit == head:
            return {str(n): n for n in numbers}
        old, new = self.version(path, commit), self.version(path, head)
        if old is None or new is None:
            return {}
        at = {}
        for block in difflib.SequenceMatcher(None, old, new, autojunk=False).get_matching_blocks():
            for k in range(block.size):
                at[block.a + k + 1] = block.b + k + 1
        return {str(n): at[n] for n in numbers if n in at}

    def mark(self, path, viewed, head):
        if self.pr is None:
            self.github()
        graphql(self.host, MARK if viewed else UNMARK, {"id": self.pr, "path": path})
        with self.lock:
            files = self.load()
            if viewed:
                files[path] = head
            else:
                files.pop(path, None)
            self.save(files)
        return {"state": "VIEWED" if viewed else "UNVIEWED", "seen": head if viewed else None}

    def delta(self, path, since, head):
        """The unified diff of one file from the commit it was viewed at to the review's head."""
        key = (path, since, head)
        if key not in self.deltas:
            old, new = (next(br.head_versions(self.target, None, commit, path), None) for commit in (since, head))
            if new is None:
                raise ValueError(f"{path} could not be read at {head[:10]}")
            lines = difflib.unified_diff(old or [], new, f"a/{path}", f"b/{path}", lineterm="", n=3)
            self.deltas[key] = f"diff --git a/{path} b/{path}\n" + "\n".join(lines) + "\n"
        return self.deltas[key]


def prune():
    """Drop the records of PRs that are closed or merged. Runs at most once a day."""
    try:
        if time.time() - os.path.getmtime(PRUNED) < DAY:
            return
    except OSError:
        pass
    os.makedirs(CACHE, exist_ok=True)
    with open(PRUNED, "w", encoding="utf-8"):
        pass
    for root, _, names in os.walk(CACHE):
        for name in names:
            if not name.endswith(".json"):
                continue
            path = os.path.join(root, name)
            parts = os.path.relpath(root, CACHE).split(os.sep)
            if parts[0] == "gitlab":
                command = gl.command(parts[1], f"projects/{parts[2]}/merge_requests/{name[:-5]}")
            else:
                host, owner, repo = parts[-3:]
                prefix = "" if host == "github.com" else f"{host}/"
                command = ["gh", "pr", "view", name[:-5], "-R", f"{prefix}{owner}/{repo}", "--json", "state",
                           "--jq", ".state"]
            try:
                result = subprocess.run(command, capture_output=True, timeout=60)
            except (OSError, subprocess.TimeoutExpired):
                continue
            # Only a definite answer removes a record; a network error keeps it for the next run.
            if result.returncode != 0:
                continue
            state = result.stdout.decode().strip()
            if parts[0] == "gitlab":
                state = str(json.loads(state).get("state")).upper()
            if state in ("CLOSED", "MERGED"):
                os.remove(path)
    for root, dirs, names in os.walk(CACHE, topdown=False):
        if root != CACHE and not dirs and not names:
            os.rmdir(root)


def prune_in_background():
    threading.Thread(target=lambda: _quietly(prune), daemon=True).start()


def _quietly(job):
    try:
        job()
    except Exception:  # noqa: BLE001 - a failed cleanup must never stop the page server
        pass
