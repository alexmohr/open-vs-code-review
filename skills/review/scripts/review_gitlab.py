"""What the review page shows from GitLab, in the shape review_github.Seen gives.

GitLab has no API for the viewed flag of a file, so it is kept only in the cache:

    ~/.cache/review/seen/gitlab/<host>/<project, URL-encoded>/<number>.json
"""

import os
from urllib.parse import quote

import gitlab_api as gl
import review_github


class Seen(review_github.Seen):
    def __init__(self, target):
        self.target = target
        self.host, self.repo, self.number = target.groups()
        self.path = os.path.join(review_github.CACHE, "gitlab", self.host, quote(self.repo, safe=""),
                                 f"{self.number}.json")
        self.mr = gl.merge_request(target)
        self.deltas = {}
        self.versions = {}
        self.changed = {}

    def changed_since(self, commit, head):
        if (commit, head) not in self.changed:
            data = gl.api(self.host, f"{gl.project(self.repo)}/repository/compare"
                                     f"?from={commit}&to={head}&straight=true")
            self.changed[commit, head] = {p for d in data["diffs"] for p in (d["old_path"], d["new_path"])}
        return self.changed[commit, head]

    def state(self, head):
        """A file is viewed until it changes after the commit it was viewed at."""
        paths = [c["new_path"] for c in gl.changes(self.target)]
        with self.lock:
            files = {path: commit for path, commit in self.load().items() if path in paths}
            self.save(files)
        found = {}
        for path in paths:
            seen = files.get(path)
            if not seen:
                state = "UNVIEWED"
            elif seen == head or path not in self.changed_since(seen, head):
                state = "VIEWED"
            else:
                state = "DISMISSED"
            found[path] = {"state": state, "seen": seen}
        return found

    def mark(self, path, viewed, head):
        with self.lock:
            files = self.load()
            if viewed:
                files[path] = head
            else:
                files.pop(path, None)
            self.save(files)
        return {"state": "VIEWED" if viewed else "UNVIEWED", "seen": head if viewed else None}

    def reply(self, thread, body, resolve=None):
        url = None
        discussion = f"{self.mr}/discussions/{quote(thread, safe='')}"
        if body.strip():
            gl.check_body(body, "reply")
            note = gl.api(self.host, f"{discussion}/notes", "POST", {"body": body})
            url = f"{gl.mr_url(self.target)}#note_{note['id']}"
        if resolve is not None:
            gl.api(self.host, f"{discussion}?resolved={'true' if resolve else 'false'}", "PUT")
        return {"url": url, "resolved": resolve}

    def page(self):
        avatars = {}

        def login(actor):
            name = (actor or {}).get("username") or "ghost"
            if (actor or {}).get("avatar_url"):
                avatars[name] = actor["avatar_url"]
            return name

        base = gl.mr_url(self.target)
        me = gl.api(self.host, "user")
        mr = gl.api(self.host, self.mr)
        head = mr["sha"]
        login(mr.get("author"))
        commits = [{"sha": c["id"], "title": c["title"],
                    "body": c.get("message", "").partition("\n")[2].strip(), "time": c["authored_date"],
                    "additions": 0, "deletions": 0, "author": c.get("author_name") or ""}
                   # GitLab lists the newest commit first.
                   for c in reversed(gl.pages(self.host, f"{self.mr}/commits"))]
        discussions = gl.pages(self.host, f"{self.mr}/discussions")
        conversation, threads, inline = [], [], set()
        for identifier, where, notes in gl.threads(self.target, discussions):
            inline.add(identifier)
            threads.append(self.thread(identifier, where, head, bool(notes[0].get("resolved")), [
                {"author": login(n["author"]), "body": n["body"], "time": n["created_at"],
                 "url": f"{base}#note_{n['id']}", "pending": False} for n in notes]))
        for discussion in discussions:
            for note in discussion["notes"] if discussion["id"] not in inline else []:
                entry = {"author": login(note["author"]), "body": note["body"], "time": note["created_at"],
                         "url": f"{base}#note_{note['id']}"}
                if not note.get("system"):
                    conversation.append({"kind": "comment", **entry})
                elif note["body"] == "approved this merge request":
                    conversation.append({"kind": "review", "state": "APPROVED", **entry, "body": ""})
                elif note["body"] == "requested changes":
                    conversation.append({"kind": "review", "state": "CHANGES_REQUESTED", **entry, "body": ""})
        viewer = login(me)
        by_id = {t["id"]: t for t in threads}
        for draft in gl.pages(self.host, f"{self.mr}/draft_notes"):
            comment = {"author": viewer, "body": draft["note"], "time": "",
                       "url": f"{base}#draft_{draft['id']}", "pending": True}
            where = draft.get("position") or {}
            if draft.get("discussion_id") in by_id:
                by_id[draft["discussion_id"]]["comments"].append(comment)
            elif where.get("new_path"):
                # A draft opens no discussion yet, so there is nothing to reply to or resolve.
                threads.append(self.thread("", where, head, False, [comment]))
        conversation.sort(key=lambda item: item["time"] or "")
        return {"commits": commits, "conversation": conversation, "threads": threads, "truncated": [],
                "viewer": viewer, "avatars": avatars}

    @staticmethod
    def thread(identifier, where, head, resolved, comments):
        line = where.get("new_line") or where.get("old_line")
        outdated = where.get("head_sha") != head
        start = ((where.get("line_range") or {}).get("start") or {}).get("new_line")
        return {"id": identifier, "path": where.get("new_path") or where.get("old_path"),
                "line": None if outdated else line, "start": start, "original": line,
                "side": "RIGHT" if where.get("new_line") else "LEFT", "resolved": resolved,
                "outdated": outdated, "comments": comments}

    def commit(self, sha, known):
        if not review_github.SHA.fullmatch(sha or "") or sha not in known:
            raise ValueError("not a commit of this MR")
        if sha not in self.deltas:
            self.deltas[sha] = gl.unified(
                gl.pages(self.host, f"{gl.project(self.repo)}/repository/commits/{sha}/diff"))
        return self.deltas[sha]
