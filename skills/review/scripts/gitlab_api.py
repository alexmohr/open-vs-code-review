"""GitLab merge requests through `glab`, shaped like what the review scripts read from GitHub.

Usage: python3 -I gitlab_api.py --fetch <host>/<group>/<project>!<N> <dir>
       python3 -I gitlab_api.py --head <host>/<group>/<project>!<N>

`--fetch` writes pr.json (the fields of `gh pr view --json`), pr.diff and threads.jsonl (the
user's own published review threads) into <dir> and prints the head and its pipeline.
"""

import hashlib
import json
import os
import re
import subprocess
import sys
from urllib.parse import quote

TARGET = re.compile(r"^target:\s*([^/\s]+\.[^/\s]+)/((?:[^/\s#!]+/)+[^/\s#!]+)!(\d+)\s*$", re.M)
HUNK = re.compile(r"^@@ -(\d+)(?:,(\d+))? \+(\d+)(?:,(\d+))? @@")
# A published note line such as `/approve` or `/merge` runs as a command on GitLab.
QUICK_ACTION = re.compile(r"^\s*/[a-z_]+(?:\s|$)")


def command(host, endpoint):
    return ["glab", "api", "--hostname", host, endpoint]


def api(host, endpoint, method="GET", body=None, raw=False):
    call = command(host, endpoint) + ["--method", method]
    data = None
    if body is not None:
        call += ["--header", "Content-Type: application/json", "--input", "-"]
        data = json.dumps(body).encode()
    result = subprocess.run(call, input=data, capture_output=True, timeout=120)
    if result.returncode != 0:
        raise ValueError("GitLab: " + (result.stdout + result.stderr).decode(errors="replace").strip()[:500])
    if raw:
        return result.stdout
    return json.loads(result.stdout) if result.stdout.strip() else None


def pages(host, endpoint):
    found, page = [], 1
    joiner = "&" if "?" in endpoint else "?"
    while True:
        batch = api(host, f"{endpoint}{joiner}per_page=100&page={page}")
        found += batch
        if len(batch) < 100:
            return found
        page += 1


def project(repo):
    return f"projects/{quote(repo, safe='')}"


def merge_request(target):
    host, repo, number = target.groups()
    return f"{project(repo)}/merge_requests/{number}"


def web(target):
    host, repo, _ = target.groups()
    return f"https://{host}/{repo}"


def mr_url(target):
    return f"{web(target)}/-/merge_requests/{target.groups()[2]}"


def file_command(target, ref, path):
    host, repo, _ = target.groups()
    return command(host, f"{project(repo)}/repository/files/{quote(path, safe='')}/raw?ref={ref}")


def unified(changes):
    """The API's per-file diffs as one `git diff`."""
    out = []
    for change in changes:
        old, new = change["old_path"], change["new_path"]
        out.append(f"diff --git a/{old} b/{new}")
        if change.get("renamed_file"):
            out += [f"rename from {old}", f"rename to {new}"]
        patch = (change.get("diff") or "").rstrip("\n")
        if patch.startswith("@@"):
            out.append("--- /dev/null" if change.get("new_file") else f"--- a/{old}")
            out.append("+++ /dev/null" if change.get("deleted_file") else f"+++ b/{new}")
            out.append(patch)
        elif patch:
            out.append(patch)
    return "\n".join(out) + "\n" if out else ""


def changes(target):
    host = target.groups()[0]
    found = pages(host, f"{merge_request(target)}/diffs")
    # GitLab leaves out the patch of a large file here; the raw diffs have it.
    if any(c.get("collapsed") or c.get("too_large") for c in found):
        found = api(host, f"{merge_request(target)}/changes?access_raw_diffs=true")["changes"]
    return found


def positions(diff):
    """Per new path: the old path and, for each new line in a hunk, (old position, added)."""
    files, old_path, current, old, new, left, right = {}, None, None, 0, 0, 0, 0
    for line in diff.split("\n"):
        if left > 0 or right > 0:
            sign = line[:1] or " "
            if sign == "\\":
                continue
            if sign != "-" and current is not None:
                current[new] = (old, sign == "+")
            old, left = old + (sign != "+"), left - (sign != "+")
            new, right = new + (sign != "-"), right - (sign != "-")
        elif line.startswith("--- "):
            old_path = line[4:].rstrip("\t\r").removeprefix("a/")
        elif line.startswith("+++ "):
            name = line[4:].rstrip("\t\r")
            current = None
            if name != "/dev/null":
                path = name.removeprefix("b/")
                current = {}
                files[path] = (path if old_path == "/dev/null" else old_path, current)
        elif header := HUNK.match(line):
            old, left = int(header.group(1)), int(header.group(2) or 1)
            new, right = int(header.group(3)), int(header.group(4) or 1)
    return files


def line_code(path, old, new):
    return f"{hashlib.sha1(path.encode()).hexdigest()}_{old}_{new}"


def versions(target, commit):
    host = target.groups()[0]
    found = pages(host, f"{merge_request(target)}/versions")
    match = next((v for v in found if v["head_commit_sha"] == commit), None)
    if not match:
        raise ValueError(f"GitLab: {commit[:10]} is not a version of this merge request")
    return {"base_sha": match["base_commit_sha"], "start_sha": match["start_commit_sha"],
            "head_sha": match["head_commit_sha"]}


def position(refs, files, comment):
    """The GitLab position of a comment as build_review.payload gives it."""
    path, end = comment["path"], comment["line"]
    start = comment.get("start_line", end)
    old_path, lines = files.get(path, (None, {}))
    if start not in lines or end not in lines:
        raise ValueError(f"{path}:{start}-{end} is not inside the diff")
    old, added = lines[end]
    found = {**refs, "position_type": "text", "old_path": old_path, "new_path": path, "new_line": end}
    if not added:
        found["old_line"] = old
    if start != end:
        found["line_range"] = {"start": range_end(path, lines, start), "end": range_end(path, lines, end)}
    return found


def range_end(path, lines, new):
    old, added = lines[new]
    # GitLab stores these as sent; without the line numbers a range's start cannot be read back.
    found = {"line_code": line_code(path, old, new), "type": "new" if added else "old", "new_line": new}
    if not added:
        found["old_line"] = old
    return found


def check_body(body, where):
    fence = False
    for line in body.split("\n"):
        if line.startswith("```"):
            fence = not fence
        elif not fence and QUICK_ACTION.match(line):
            raise ValueError(f"{where}: `{line.strip()}` would run as a GitLab quick action; reword it")


def add_drafts(target, commit, comments, diff):
    """Each comment as a draft note, which only the user sees until they submit their review."""
    host = target.groups()[0]
    base = f"{merge_request(target)}/draft_notes"
    existing = {((d.get("position") or {}).get("new_path"), d["note"].replace("\r\n", "\n"))
                for d in pages(host, base)}
    refs, files = versions(target, commit), positions(diff)
    planned = []
    for comment in comments:
        location = f"{comment['path']}:{comment['line']}"
        check_body(comment["body"], location)
        planned.append((location, comment, position(refs, files, comment)))
    added = skipped = 0
    for location, comment, where in planned:
        if (comment["path"], comment["body"]) in existing:
            print(f"skipped, already a draft: {location}")
            skipped += 1
            continue
        draft = api(host, base, "POST", {"note": comment["body"], "position": where})
        # GitLab keeps a draft whose line it cannot anchor, without a line code.
        if not draft.get("line_code"):
            api(host, f"{base}/{draft['id']}", "DELETE")
            raise ValueError(f"{location}: GitLab could not anchor it ({added} added before it)")
        added += 1
        print(f"added: {location}")
    print(f"{added} added, {skipped} skipped; review them at {mr_url(target)}/diffs and submit there")


def post(target, commit, comment, diff):
    """One comment published on its own; returns its URL."""
    check_body(comment["body"], f"{comment['path']}:{comment['line']}")
    where = position(versions(target, commit), positions(diff), comment)
    made = api(target.groups()[0], f"{merge_request(target)}/discussions", "POST",
               {"body": comment["body"], "position": where})
    return f"{mr_url(target)}#note_{made['notes'][0]['id']}"


def act_on_thread(target, handle, discussion, resolve, reply):
    """A reply as a draft note in the thread, then resolve it; never reopen."""
    host = target.groups()[0]
    found = api(host, f"{merge_request(target)}/discussions/{discussion}")
    drafts = f"{merge_request(target)}/draft_notes"
    bodies = {n["body"].replace("\r\n", "\n") for n in found["notes"]}
    bodies |= {d["note"].replace("\r\n", "\n") for d in pages(host, drafts)
               if d.get("discussion_id") == discussion}
    if reply and reply in bodies:
        print(f"{handle}: reply already there")
    elif reply:
        check_body(reply, handle)
        api(host, drafts, "POST", {"note": reply, "in_reply_to_discussion_id": discussion})
        print(f"{handle}: reply added as a draft")
    first = found["notes"][0]
    if resolve and first.get("resolved"):
        print(f"{handle}: already resolved")
    elif resolve:
        api(host, f"{merge_request(target)}/discussions/{discussion}?resolved=true", "PUT")
        print(f"{handle}: resolved")
    if not reply and not resolve:
        print(f"{handle}: nothing to do")


def threads(target, discussions):
    """The diff discussions, as (id, position, notes)."""
    for discussion in discussions:
        notes = [n for n in discussion["notes"] if not n.get("system")]
        where = notes[0].get("position") if notes else None
        if where and where.get("position_type") == "text":
            yield discussion["id"], where, notes


def own_threads(target, viewer, discussions):
    """The threads the user started, in the shape of the GitHub threads.jsonl."""
    for identifier, where, notes in threads(target, discussions):
        if notes[0]["author"]["username"] != viewer:
            continue
        line = where.get("new_line") or where.get("old_line")
        start = ((where.get("line_range") or {}).get("start") or {}).get("new_line")
        yield {
            "id": identifier,
            "path": where.get("new_path") or where.get("old_path"),
            "line": line,
            "originalLine": line,
            "originalStartLine": start,
            "comments": {"nodes": [{
                "author": {"login": n["author"]["username"]},
                "body": n["body"],
                "url": f"{mr_url(target)}#note_{n['id']}",
                "state": "SUBMITTED",
                "createdAt": n["created_at"],
                "originalCommit": {"oid": where["head_sha"]},
            } for n in notes]},
        }


def facts(target):
    """pr.json, pr.diff and the merge request itself."""
    host = target.groups()[0]
    mr = api(host, merge_request(target))
    diff = unified(changes(target))
    rows = [line for line in diff.split("\n") if not line.startswith(("+++ ", "--- "))]
    info = {
        "title": mr["title"],
        "body": mr.get("description") or "",
        "author": {"login": mr["author"]["username"]},
        "url": mr["web_url"],
        "headRefOid": mr["sha"],
        "headRefName": mr["source_branch"],
        "baseRefName": mr["target_branch"],
        "files": [{"path": m.group(1)} for m in re.finditer(r"^diff --git a/.* b/(.*)$", diff, re.M)],
        "additions": sum(line.startswith("+") for line in rows),
        "deletions": sum(line.startswith("-") for line in rows),
    }
    return info, diff, mr


def fetch(target, directory):
    host = target.groups()[0]
    info, diff, mr = facts(target)
    viewer = api(host, "user")["username"]
    mine = own_threads(target, viewer, pages(host, f"{merge_request(target)}/discussions"))
    os.makedirs(directory, exist_ok=True)
    for name, text in (("pr.json", json.dumps(info, indent=1)), ("pr.diff", diff),
                       ("threads.jsonl", "".join(json.dumps(t) + "\n" for t in mine))):
        with open(os.path.join(directory, name), "w", encoding="utf-8") as out:
            out.write(text)
    pipeline = mr.get("head_pipeline") or {}
    print(f"head: {mr['sha']}")
    print(f"pipeline: {pipeline.get('status') or 'none'} {pipeline.get('web_url') or ''}".rstrip())


def main():
    argv = sys.argv[1:]
    target = TARGET.search(f"target: {argv[1]}") if len(argv) > 1 else None
    if target and argv[0] == "--fetch" and len(argv) == 3:
        fetch(target, argv[2])
    elif target and argv[0] == "--head" and len(argv) == 2:
        print(api(target.groups()[0], merge_request(target))["sha"])
    else:
        sys.exit(__doc__)


if __name__ == "__main__":
    try:
        main()
    except ValueError as error:
        sys.exit(str(error))
