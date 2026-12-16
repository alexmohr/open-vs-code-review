"""Build a pending GitHub review payload from a review comments file.

For a GitLab merge request (`target: host/group/project!N`), `--append -` creates the comments as
draft notes, and `--threads -` and `--post-one` act on the merge request; there is no payload.

Usage: python3 -I build_review.py comments.md > review.json
       python3 -I build_review.py --post <review dir>
       python3 -I build_review.py --context pr.diff comments.md
       python3 -I build_review.py --code pr.diff threads.md threads.jsonl
       python3 -I build_review.py --append <review node id> comments.md
       python3 -I build_review.py --threads <review node id or -> threads.md threads.jsonl
       python3 -I build_review.py --post-one <n> comments.md
       python3 -I build_review.py --stage|--unstage <n>[,<n>...] comments.md

The file has front matter with `commit:` and, after the closing `-->` of the header comment,
one section per inline comment headed `## <n>. <path>:<line>` or `## <n>. <path>:<start>-<end>`.
The number is optional and left out of the payload.
The payload has no `event`, so POSTing it to /pulls/{n}/reviews creates a PENDING review.

`--context` rewrites the file in place, adding a table of the comments above the first one and,
below each heading, the links to the lines, the code around them and the verbatim text of every `<!-- cite: <label> | <file>:<lines> -->` in the
section. The head version of each file comes from `gh` for a PR, else from the working tree or git
(run it from the repository root). Neither the block nor the cite lines are part of the payload.

`--code` rewrites a PR's thread report in place. It adds a table of the verdicts, below every
`<!-- thread: <url> -->` the links to the thread and its changes since, the first line of the
thread and the latest reply, and below every `<!-- code: <path>:<lines> -->` the links and the
code at the head, which may lie outside the diff. The code is marked against the commit the
thread was opened on, so `-` and `+` show what changed since. The report is never posted.

`--threads` acts on the choices in a thread report: it adds each `<!-- reply -->` draft to the
PENDING review as a reply in its thread and resolves each thread marked `<!-- resolve: yes -->`.
A reply already in the thread is skipped, a resolved thread is left alone, and it never
unresolves. Without replies the review may be `-`.

Only staged comments go into the review (`<!-- staged: <hash> -->`, the hash of the text the
user staged); `--stage` and `--unstage` set that marker when the user asks to.

`--post` is the whole of posting a review from its folder (comments.md, threads.md, threads.jsonl):
it checks that the head has not moved, adds the staged comments to the user's PENDING review
(creating one when there is none, draft notes on GitLab), verifies the count, then acts on the
thread choices. It never submits. Exit status 3 means the head moved or the review is not
postable; nothing was posted and the files need a refresh first.

`--post-one` publishes comment <n> on its own, outside any review, as the user asked from the
editor, and marks its section `<!-- posted: <url> -->`. A marked section is left out of the
payload, so the review never posts it again.

`--append` adds the comments to an existing PENDING review, one thread each, through `gh`. It never
submits. A comment already in the review with the same path and text is skipped, so a rerun after
a failure posts only what is missing.
"""

import hashlib
import json
import os
import re
import subprocess
import sys
from urllib.parse import quote

# -I keeps the script's directory off sys.path; gitlab_api.py sits next to this file.
sys.path.insert(0, os.path.dirname(os.path.abspath(__file__)))
import gitlab_api as gl  # noqa: E402

# The leading `<n>. ` is only a handle for the user; it is not posted.
HEADING = re.compile(r"^## (?:\d+\. )?(\S+):(\d+)(?:-(\d+))?\s*$", re.M)

CONTEXT_START, CONTEXT_END = "<!-- context -->", "<!-- /context -->"
# A block that lost its end marker must not swallow the comments up to the next one.
CONTEXT = re.compile(rf"\n*^{CONTEXT_START}$(?:(?!^## |^{CONTEXT_START}$).)*?^{CONTEXT_END}$", re.M | re.S)
# Any leftover, however mangled, means private text could be posted.
PRIVATE = re.compile(r"<!--\s*(?:/?context|cite)\b")
HUNK = re.compile(r"^@@ -\d+(?:,(\d+))? \+(\d+)(?:,(\d+))? @@")
GITHUB_TARGET = re.compile(r"^target:\s*(?:([^/\s]+)/)?([^/\s]+/[^/\s#]+)#(\d+)\s*$", re.M)


class Target:
    """The review's PR or MR; `groups()` is (host, repo, number), the host None for github.com."""

    def __init__(self, match, gitlab):
        self.match, self.gitlab = match, gitlab
        # Set from the diff, for GitLab's line anchors.
        self.positions = {}

    def groups(self):
        return self.match.groups()

    def group(self, n):
        return self.match.group(n)


def find_target(src):
    if match := gl.TARGET.search(src):
        return Target(match, True)
    match = GITHUB_TARGET.search(src)
    return Target(match, False) if match else None


TARGET_FORM = "[host/]owner/repo#N or host/group/project!N"

CODE = re.compile(r"^<!-- code: ([^\n]+?):(\d+)(?:-(\d+))? -->$", re.M)
THREAD = re.compile(r"^<!-- thread: (\S+) -->$", re.M)
VERDICT = re.compile(r"^## (T\d+) (not addressed|partly|addressed|answered): (.+)$", re.M)

CITE = re.compile(r"^<!-- cite: ([^|\n]+?) \| ([^\n]+):(\d+(?:-\d+)?(?:,\d+(?:-\d+)?)*) -->$\n?", re.M)
# ISO 8601 is the date format, not a standard a reviewer needs quoted.
STANDARD = re.compile(r"\u00a7|\b(?:ISO(?![ -]?8601)[ /-]?\d{3,5}|ASAM|MBDS)\b")
REFERENCE = re.compile(r"(?:\u00a7\s*|\bTable\s+)(\d+(?:\.\d+)*)")


def is_block_start(line, in_paragraph):
    """Bullets and quotes start a block anywhere; as in GFM, inside a paragraph only `1.` starts
    an ordered list, so a wrapped line such as `404. That's ...` stays part of the paragraph."""
    if re.match(r"^(\s*[-*] |>)", line):
        return True
    ordered = re.match(r"^\s*(\d+)\. ", line)
    return bool(ordered) and (not in_paragraph or ordered.group(1) == "1")


def unwrap(text):
    """Join hard-wrapped paragraph lines; keep blank lines, list items and code blocks."""
    out, para, fence = [], [], False

    def flush():
        if para:
            out.append(" ".join(para))
            para.clear()

    for line in text.split("\n"):
        if line.startswith("```"):
            flush()
            fence = not fence
            out.append(line)
        elif fence or line == "" or is_block_start(line, bool(para)):
            flush()
            out.append(line)
        elif out and re.match(r"^\s*([-*] |\d+\. )", out[-1]) and not para:
            out[-1] += " " + line.strip()
        else:
            para.append(line.strip())
    flush()
    return "\n".join(out)


def parse_diff(text):
    """Map each new-side path to its hunks, as (first new line, rows of (sign, number, code))."""
    files, path, rows, old, new, number = {}, None, None, 0, 0, 0
    for line in text.split("\n"):
        if old > 0 or new > 0:
            sign = line[:1] or " "
            if sign == "\\":
                continue
            old -= sign != "+"
            new -= sign != "-"
            rows.append((sign, None if sign == "-" else number, line[1:]))
            number += sign != "-"
        elif line.startswith("+++ "):
            name = line[4:].rstrip("\t\r")
            path = None if name == "/dev/null" else name.removeprefix("b/")
        elif path and (header := HUNK.match(line)):
            old = int(header.group(1) or 1)
            number, new = int(header.group(2)), int(header.group(3) or 1)
            # An empty new side is numbered by the line before it.
            number += new == 0
            rows = []
            files.setdefault(path, []).append((number, rows))
    return files


def split_lines(data):
    lines = data.decode("utf-8", errors="replace").split("\n")
    return lines[:-1] if lines[-1] == "" else lines


def matches(source, hunks):
    return all(
        number <= len(source) and source[number - 1] == code
        for _, rows in hunks
        for _, number, code in rows
        if number is not None
    )


def head_versions(target, name, commit, path):
    """Candidate contents of the file at the reviewed head, most likely first."""
    if target and target.gitlab:
        commands = [gl.file_command(target, commit, path)]
    elif target:
        host, repo, _ = target.groups()
        command = ["gh", "api", f"repos/{repo}/contents/{quote(path)}?ref={commit}"]
        command += ["-H", "Accept: application/vnd.github.raw"]
        command += ["--hostname", host] if host else []
        commands = [command]
    else:
        if os.path.isfile(path):
            with open(path, "rb") as source:
                yield split_lines(source.read())
        commands = [["git", "show", f"{rev}:{path}"] for rev in (name, commit)]
    for command in commands:
        result = subprocess.run(command, capture_output=True)
        if result.returncode == 0:
            yield split_lines(result.stdout)
        elif target:
            sys.stderr.write(result.stderr.decode(errors="replace"))


def merge(source, hunks):
    """The whole head file as diff rows, with the removed lines in place."""
    rows, number = [], 1
    for first, hunk in hunks:
        rows += [(" ", n, source[n - 1]) for n in range(number, first)]
        rows += hunk
        number = first + sum(n is not None for _, n, _ in hunk)
    return rows + [(" ", n, source[n - 1]) for n in range(number, len(source) + 1)]


def head_rows(target, name, commit, path, hunks):
    versions = head_versions(target, name, commit, path)
    source = next((v for v in versions if matches(v, hunks)), None)
    return None if source is None else merge(source, hunks)


# A comment needs the lines it is about and the item they sit in, not a page of code.
NEAR = 3
# Lines that never name an enclosing item.
NOT_SCOPE = re.compile(r"^\s*(?:[})\]]|//|/\*|\*|#\[|#!?\s|--|$)")


def indent(text):
    return len(text) - len(text.lstrip())


def scope(rows, index):
    """Indices of the lines that open the items enclosing rows[index], outermost first."""
    found, depth = [], indent(rows[index][2])
    for i in range(index - 1, -1, -1):
        sign, number, text = rows[i]
        if number is None or NOT_SCOPE.match(text) or indent(text) >= depth:
            continue
        found.append(i)
        depth = indent(text)
        if depth == 0:
            break
    return found[::-1]


def compact(rows, start, end):
    """The anchored lines with NEAR lines around them, and the scope lines above the window."""
    at = {number: i for i, (_, number, _) in enumerate(rows) if number is not None}
    if start not in at or end not in at:
        return None
    first, last = at[start], at[end]
    while first > 0 and at[start] - first < NEAR:
        first -= 1
    while last < len(rows) - 1 and last - at[end] < NEAR:
        last += 1
    crumbs = [i for i in scope(rows, at[start]) if i < first]
    return crumbs, rows[first : last + 1]


def in_one_hunk(hunks, start, end):
    return any({start, end} <= {number for _, number, _ in rows} for _, rows in hunks)


def fenced(lines):
    ticks = max((len(run) for run in re.findall(r"`{3,}", "\n".join(lines))), default=2)
    fence = "`" * (ticks + 1)
    return [f"{fence}diff", *lines, fence]


def quotation(label, file, ranges):
    """The cited lines copied from the standard, so the reader never relies on a paraphrase."""
    resolved = os.path.expanduser(os.path.expandvars(file))
    with open(resolved, "rb") as standard:
        source = split_lines(standard.read())
    out = ["", f"**{label}** (`{os.path.basename(resolved)}:{ranges}`)"]
    for span in ranges.split(","):
        first, _, last = span.partition("-")
        first, last = int(first), int(last or first)
        if not 1 <= first <= last <= len(source):
            sys.exit(f"cite `{label}`: lines {span} are not in {resolved}")
        out.append("")
        out += [f"> {line.rstrip()}".rstrip() for line in source[first - 1 : last]]
    return out


def citations(heading, section):
    cites = CITE.findall(section)
    if "<!-- cite:" in CITE.sub("", section):
        sys.exit(f"{heading}: malformed cite line")
    body = CITE.sub("", section)
    labels = " ".join(label for label, _, _ in cites)
    if STANDARD.search(body):
        if not cites:
            sys.exit(f"{heading}: refers to a standard but has no cite line")
        for number in REFERENCE.findall(body):
            if not re.search(rf"(?<![\d.]){re.escape(number)}(?!\.?\d)", labels):
                sys.exit(f"{heading}: no cite label names {number}")
    return [line for cite in cites for line in quotation(*cite)]


def diff_url(target, path, start, end):
    """The link to the lines in the PR's or MR's diff."""
    if target.gitlab:
        lines = target.positions.get(path, (None, {}))[1]
        anchor = gl.line_code(path, lines[start][0], start) if start in lines else None
        return f"{gl.mr_url(target)}/diffs" + (f"#{anchor}" if anchor else "")
    host, repo, number = target.groups()
    digest = hashlib.sha256(path.encode()).hexdigest()
    anchor = f"R{start}" if start == end else f"R{start}-R{end}"
    return f"https://{host or 'github.com'}/{repo}/pull/{number}/files#diff-{digest}{anchor}"


def blob_url(target, commit, path, start, end):
    host, repo, _ = target.groups()
    # Rendered file types ignore line anchors unless the source view is requested.
    plain = "?plain=1" if path.lower().endswith((".md", ".rst", ".adoc")) else ""
    if target.gitlab:
        lines = f"L{start}" if start == end else f"L{start}-{end}"
        return f"{gl.web(target)}/-/blob/{commit}/{quote(path)}{plain}#{lines}"
    lines = f"L{start}" if start == end else f"L{start}-L{end}"
    return f"https://{host or 'github.com'}/{repo}/blob/{commit}/{quote(path)}{plain}#{lines}"


def links(target, commit, path, start, end, in_diff):
    blob = f"[file at {commit[:10]}]({blob_url(target, commit, path, start, end)})"
    # The PR diff has no anchor for a line it does not show.
    return f"[PR diff]({diff_url(target, path, start, end)}) | {blob}" if in_diff else blob


def excerpt_lines(rows, start, end, crumbs=()):
    width = len(str(max(number or 0 for _, number, _ in [*crumbs, *rows])))
    code, previous = [], None
    for sign, number, text in crumbs:
        if previous is not None and number != previous + 1:
            code.append(f"  {'':>{width}}  ...")
        code.append(f"{sign} {number:>{width}}  {text}".rstrip())
        previous = number
    if crumbs and rows[0][1] != previous + 1:
        code.append(f"  {'':>{width}}  ...")
    for sign, number, text in rows:
        mark = ">" if number is not None and start <= number <= end else " "
        code.append(f"{sign} {number or '':>{width}}{mark} {text}".rstrip())
    return code


def context_block(target, commit, rows, path, start, end, quotes, in_diff=True, crumbs=()):
    code = excerpt_lines(rows, start, end, crumbs)
    location = f"{path}:{start}" if start == end else f"{path}:{start}-{end}"
    head = links(target, commit, path, start, end, in_diff) if target else f"`{location}`"
    return "\n".join([CONTEXT_START, head, "", *fenced(code), *quotes, CONTEXT_END])


def front_matter_commit(src):
    commit = re.search(r"^commit:\s*(\S+)", src, re.M)
    if not commit:
        sys.exit("no `commit:` in front matter")
    return commit.group(1)


SUMMARY_START, SUMMARY_END = "<!-- summary -->", "<!-- /summary -->"
SUMMARY = re.compile(rf"\n*^{SUMMARY_START}$.*?^{SUMMARY_END}$\n*", re.M | re.S)
LABEL = re.compile(r"^(\w+)(?: \([^)]*\))?: (.+)$")


def summary(src, target, commit):
    """A table of the comments, so the file can be skimmed before reading each one."""
    parts = HEADING.split(CITE.sub("", CONTEXT.sub("", src)))
    rows = ["| # | Label | Location | Subject |", "|---|---|---|---|"]
    numbers = re.findall(r"^## (\d+)\. ", src, re.M)
    for n, i in enumerate(range(1, len(parts), 4)):
        file, start, end, text = parts[i], int(parts[i + 1]), parts[i + 2], parts[i + 3]
        end = int(end or start)
        first = next((line for line in text.strip().split("\n") if line.strip()), "")
        label, subject = (LABEL.match(first).groups() if LABEL.match(first) else ("", first))
        where = f"{file}:{start}" if start == end else f"{file}:{start}-{end}"
        where = f"`{where}`"
        if target:
            where = f"[{where}]({diff_url(target, file, start, end)})"
        handle = numbers[n] if n < len(numbers) else ""
        cell = subject.replace("|", "\\|")
        rows.append(f"| {handle} | {label} | {where} | {cell} |")
    return "\n".join([SUMMARY_START, *rows, SUMMARY_END])


def add_context(diff_path, path):
    src = SUMMARY.sub("\n\n", CONTEXT.sub("", open(path, encoding="utf-8").read()))
    commit = front_matter_commit(src)
    target = find_target(src)
    local = re.search(r"^target:\s*local:(\S+)", src, re.M)
    if not target and not local:
        sys.exit(f"`target:` must be {TARGET_FORM} or local:<name>")
    with open(diff_path, "rb") as diff:
        text = diff.read().decode("utf-8", errors="replace")
    files = parse_diff(text)
    if target:
        target.positions = gl.positions(text)
    parts = HEADING.split(src)
    headings = list(HEADING.finditer(src))
    # A review with no findings has no comment to anchor or table to add.
    if not headings:
        return
    merged, blocks, failed = {}, [], []
    for i, heading in enumerate(headings):
        file, start = heading.group(1), int(heading.group(2))
        end = int(heading.group(3) or start)
        title = heading.group(0).strip()
        hunks = files.get(file, [])
        # A local path review may cover unchanged files, which have no hunk to anchor in.
        if not in_one_hunk(hunks, start, end) and (target or file in files):
            failed.append(f"{title}: not inside a diff hunk")
            continue
        if file not in merged:
            name = local.group(1) if local else None
            merged[file] = head_rows(target, name, commit, file, hunks)
        if merged[file] is None:
            failed.append(f"{title}: no version of the file matches the diff")
        elif (window := compact(merged[file], start, end)) is None:
            failed.append(f"{title}: no such lines")
        else:
            crumbs, rows = window
            crumbs = [merged[file][c] for c in crumbs]
            quotes = citations(title, parts[4 * i + 4])
            blocks.append(context_block(target, commit, rows, file, start, end, quotes,
                                        crumbs=crumbs))
    if failed:
        sys.exit("file unchanged:\n" + "\n".join(failed))
    pending = iter(blocks)
    # HEADING's trailing `\s*` swallows the blank lines after the heading.
    out = HEADING.sub(lambda m: f"{m.group(0).rstrip()}\n\n{next(pending)}\n\n", src)
    # The table goes after the header comment; text before the first heading is never posted.
    table = summary(out, target, commit)
    first = HEADING.search(out).start()
    out = out[:first].rstrip("\n") + "\n\n" + table + "\n\n" + out[first:]
    with open(path, "w", encoding="utf-8") as comments_file:
        comments_file.write(out)


def invert(patch):
    """The patch from the other side: what turns the new file back into the old one."""
    out = []
    for line in patch.split("\n"):
        header = HUNK.match(line)
        if header:
            old, new = re.match(r"^@@ -(\S+) \+(\S+) @@", line).groups()
            out.append(f"@@ -{new} +{old} @@")
        elif line[:1] in "+-":
            out.append({"+": "-", "-": "+"}[line[0]] + line[1:])
        else:
            out.append(line)
    return "\n".join(out)


def interdiff(target, base, head):
    """The changes from `base` to `head`, as parse_diff gives them, keyed by the new path, and
    the inverted changes keyed by the old path; None if the server has none."""
    host, repo, _ = target.groups()
    if target.gitlab:
        command = gl.command(host, f"{gl.project(repo)}/repository/compare?from={base}&to={head}")
    else:
        command = ["gh", "api", f"repos/{repo}/compare/{base}...{head}", "--jq", ".files"]
        command += ["--hostname", host] if host else []
    result = subprocess.run(command, capture_output=True)
    if result.returncode != 0:
        sys.stderr.write(result.stderr.decode(errors="replace"))
        return None
    found = json.loads(result.stdout)
    if target.gitlab:
        found = [{"filename": d["new_path"], "previous_filename": d["old_path"], "patch": d["diff"].rstrip("\n"),
                  "status": "removed" if d.get("deleted_file") else "modified"}
                 for d in found["diffs"] if d.get("diff")]
    text, back = [], []
    for change in found:
        # GitHub leaves out the patch of a large or binary file.
        if "patch" not in change:
            continue
        old = change.get("previous_filename", change["filename"])
        back += [f"+++ b/{old}", invert(change["patch"])]
        if change["status"] != "removed":
            text += [f"+++ b/{change['filename']}", change["patch"]]
    return parse_diff("\n".join(text)), parse_diff("\n".join(back))


def quoted(text):
    return [f"> {line}".rstrip() for line in text.strip().split("\n")]


def before_rows(target, since, path, back):
    """The file as the thread saw it, with the lines gone since marked `-`; None if unknown."""
    if back is None:
        return None
    hunks = back.get(path, [])
    source = next((v for v in head_versions(target, None, since, path) if matches(v, hunks)), None)
    if source is None:
        return None
    # In the inverted diff `+` is a line only the old file has and `-` one added since.
    flip = {"+": "-", " ": " "}
    return [(flip[sign], number, text) for sign, number, text in merge(source, hunks) if sign != "-"]


def thread_block(target, commit, thread, back=None):
    """Links to the thread and the changes since it, its first line, the latest reply, and the
    code the thread was opened on with the lines that are gone since."""
    host, repo, number = target.groups()
    base = f"https://{host or 'github.com'}/{repo}"
    comments = thread["comments"]["nodes"]
    first = comments[0]
    since = first["originalCommit"]["oid"]
    path, line = thread["path"], thread["originalLine"]
    start = thread.get("originalStartLine") or line
    at = blob_url(target, since, path, start, line)
    changed = (f"{gl.web(target)}/-/compare/{since}...{commit}" if target.gitlab
               else f"{base}/pull/{number}/files/{since}..{commit}")
    head = [
        f"[thread]({first['url']}) | [changes since]({changed})",
        "",
    ]
    subject = next(line for line in first["body"].split("\n") if line.strip())
    head += quoted(f"**{first['author']['login']}:** {subject}")
    replies = [c for c in comments[1:] if c["author"]["login"] != first["author"]["login"]]
    if replies:
        head += [">", *quoted(f"**{replies[-1]['author']['login']}:** {replies[-1]['body']}")]
    else:
        head += [">", "> No reply."]
    rows = before_rows(target, since, path, back)
    window = None if rows is None else compact(rows, start, line)
    where = f"{path}:{line}" if start == line else f"{path}:{start}-{line}"
    label = f"**At your comment:** [`{where}` at {since[:10]}]({at})"
    if window is None:
        head += ["", label, "", "The code at that commit is not available."]
    else:
        crumbs = [rows[c] for c in window[0]]
        head += ["", label, "", *fenced(excerpt_lines(window[1], start, line, crumbs))]
    return "\n".join([CONTEXT_START, *head, CONTEXT_END])


def thread_summary(src, threads):
    rows = ["| | Verdict | Finding | Thread |", "|---|---|---|---|"]
    for section in re.split(r"^(?=## T\d+ )", src, flags=re.M):
        heading, url = VERDICT.match(section), THREAD.search(section)
        if heading and url:
            handle, verdict, finding = heading.groups()
            finding = finding.replace("|", "\\|")
            rows.append(f"| {handle} | {verdict} | {finding} | [thread]({url.group(1)}) |")
    return "\n".join([SUMMARY_START, *rows, SUMMARY_END])


def add_code(diff_path, path, threads_path):
    src = SUMMARY.sub("\n\n", CONTEXT.sub("", open(path, encoding="utf-8").read()))
    commit = front_matter_commit(src)
    target = find_target(src)
    if not target:
        sys.exit(f"`target:` must be {TARGET_FORM}")
    if "<!-- code:" in CODE.sub("", src) or "<!-- thread:" in THREAD.sub("", src):
        sys.exit("file unchanged: malformed code or thread line")
    with open(threads_path, encoding="utf-8") as lines:
        threads = [json.loads(line) for line in lines if line.strip()]
    by_url = {t["comments"]["nodes"][0]["url"]: t for t in threads}
    with open(diff_path, "rb") as diff:
        text = diff.read().decode("utf-8", errors="replace")
    files = parse_diff(text)
    target.positions = gl.positions(text)
    sources, changes, failed = {}, {}, []

    def rows_since(file, since):
        """The head file with the changes since the commented commit marked."""
        if file not in sources:
            versions = head_versions(target, None, commit, file)
            sources[file] = next((v for v in versions if matches(v, files.get(file, []))), None)
        if since not in changes:
            changes[since] = interdiff(target, since, commit)
        source, hunks = sources[file], ((changes[since] or ({}, {}))[0]).get(file, [])
        if source is None or not matches(source, hunks):
            return None
        return merge(source, hunks)

    out = []
    for section in re.split(r"^(?=## )", src, flags=re.M):
        heading = section.split("\n", 1)[0]
        url = THREAD.search(section)
        thread = by_url.get(url.group(1)) if url else None
        if heading.startswith("## T") and not thread:
            failed.append(f"{heading}: no `<!-- thread: <url> -->` of a thread in {threads_path}")
            out.append(section)
            continue
        since = thread["comments"]["nodes"][0]["originalCommit"]["oid"] if thread else commit

        def block(line):
            file, start = line.group(1), int(line.group(2))
            end = int(line.group(3) or start)
            rows = rows_since(file, since)
            window = None if rows is None else compact(rows, start, end)
            if window is None:
                failed.append(f"{heading}: {line.group(0)}: no such lines at the head")
                return line.group(0)
            crumbs, shown = [rows[c] for c in window[0]], window[1]
            in_diff = in_one_hunk(files.get(file, []), start, end)
            code = context_block(target, commit, shown, file, start, end, [], in_diff, crumbs)
            return f"{line.group(0)}\n\n{code}"

        if thread:
            if since not in changes:
                changes[since] = interdiff(target, since, commit)
            back = changes[since][1] if changes[since] else None
            block_text = thread_block(target, commit, thread, back)
            section = THREAD.sub(lambda m: f"{m.group(0)}\n\n{block_text}", section)
        out.append(CODE.sub(block, section))
    if failed:
        sys.exit("file unchanged:\n" + "\n".join(failed))
    out = "".join(out)
    first = VERDICT.search(out)
    if first:
        table = thread_summary(out, threads)
        out = out[: first.start()].rstrip("\n") + "\n\n" + table + "\n\n" + out[first.start() :]
    with open(path, "w", encoding="utf-8") as report:
        report.write(out)


POSTED = re.compile(r"^<!-- posted: (\S+) -->$\n?", re.M)


# The user read the comment and wants it posted. The hash is of the text they staged, so a later
# rewrite, by the agent or by hand, unstages it.
STAGED = re.compile(r"^<!-- staged(?:: (\S+))? -->$\n?", re.M)


def stamp(body):
    return hashlib.sha256(body.strip().encode("utf-8")).hexdigest()[:12]


def is_staged(section, body):
    found = STAGED.search(section)
    return bool(found) and found.group(1) == stamp(body)


def mark_staged(section, body, staged):
    """The section with its marker set for `body`, or removed."""
    section = STAGED.sub("", section)
    if not staged:
        return section
    heading, _, rest = section.partition("\n")
    return f"{heading}\n\n<!-- staged: {stamp(body)} -->\n{rest}"


def payload(path, src=None, staged_only=True, allow_empty=False):
    src = CONTEXT.sub("", src if src is not None else open(path, encoding="utf-8").read())
    commit = front_matter_commit(src)
    parts = HEADING.split(CITE.sub("", src))
    comments, unstaged = [], []
    for i in range(1, len(parts), 4):
        path_, start, end, text = parts[i], int(parts[i + 1]), parts[i + 2], parts[i + 3]
        # Published on its own from the editor; the review must not post it twice.
        if POSTED.search(text):
            continue
        body = STAGED.sub("", text)
        if staged_only and not is_staged(text, body):
            unstaged.append(f"{path_}:{start}")
            continue
        text = body
        if PRIVATE.search(text):
            sys.exit(f"{path_}:{start}: broken context block or cite line")
        text = unwrap(text.strip())
        if not text:
            continue
        comment = {"path": path_, "side": "RIGHT", "body": text}
        if end:
            comment.update(start_line=start, start_side="RIGHT", line=int(end))
        else:
            comment["line"] = start
        comments.append(comment)
    if unstaged:
        print(f"warning: not staged, left out: {', '.join(unstaged)}", file=sys.stderr)
    if not comments and not allow_empty:
        sys.exit("no staged comments to post" if unstaged else "no `## <n>. <path>:<line>` sections found")
    return {"commit_id": commit, "comments": comments}


def build(path):
    with open(path, encoding="utf-8") as comments_file:
        if gl.TARGET.search(comments_file.read()):
            sys.exit("a GitLab merge request takes no payload; use `--append - <comments.md>`")
    json.dump(payload(path), sys.stdout, ensure_ascii=False, indent=1)


PENDING = """query($id: ID!, $after: String) {
  node(id: $id) { ... on PullRequestReview {
    state comments(first: 100, after: $after) {
      pageInfo { hasNextPage endCursor } nodes { path body } } } } }"""

ADD_THREAD = """mutation($input: AddPullRequestReviewThreadInput!) {
  addPullRequestReviewThread(input: $input) { thread { line startLine } } }"""


def graphql(host, query, variables):
    command = ["gh", "api", "graphql", "--input", "-"]
    command += ["--hostname", host] if host else []
    request = json.dumps({"query": query, "variables": variables}).encode()
    result = subprocess.run(command, input=request, capture_output=True)
    if result.returncode != 0:
        sys.exit((result.stdout + result.stderr).decode(errors="replace"))
    return json.loads(result.stdout)["data"]


def pending_comments(host, review):
    found, after = set(), None
    while True:
        node = graphql(host, PENDING, {"id": review, "after": after})["node"]
        if not node or node.get("state") != "PENDING":
            sys.exit(f"{review} is not a pending review; nothing posted")
        page = node["comments"]
        # The browser saves edited comments with CRLF.
        found |= {(c["path"], c["body"].replace("\r\n", "\n")) for c in page["nodes"]}
        if not page["pageInfo"]["hasNextPage"]:
            return found
        after = page["pageInfo"]["endCursor"]


def read_diff(comments_path):
    with open(os.path.join(os.path.dirname(os.path.abspath(comments_path)), "pr.diff"), "rb") as diff:
        return diff.read().decode("utf-8", errors="replace")


def append(review, path):
    comments = payload(path)["comments"]
    with open(path, encoding="utf-8") as comments_file:
        src = comments_file.read()
    target = find_target(src)
    if not target:
        sys.exit(f"`target:` must be {TARGET_FORM}")
    if target.gitlab:
        gl.add_drafts(target, front_matter_commit(src), comments, read_diff(path))
        return
    host = target.group(1)
    existing = pending_comments(host, review)
    added = skipped = 0
    for comment in comments:
        location = f"{comment['path']}:{comment['line']}"
        if (comment["path"], comment["body"]) in existing:
            print(f"skipped, already in the review: {location}")
            skipped += 1
            continue
        fields = {"pullRequestReviewId": review, "path": comment["path"], "body": comment["body"],
                  "line": comment["line"], "side": comment["side"]}
        if "start_line" in comment:
            fields.update(startLine=comment["start_line"], startSide=comment["start_side"])
        data = graphql(host, ADD_THREAD, {"input": fields})
        # GitHub answers a line it cannot anchor with a null thread rather than an error.
        thread = (data["addPullRequestReviewThread"] or {}).get("thread")
        if not thread:
            sys.exit(f"{location}: not added ({added} added before it)")
        added += 1
        wanted = (comment["line"], comment.get("start_line"))
        got = (thread["line"], thread["startLine"] if "start_line" in comment else None)
        if got != wanted:
            sys.exit(f"{location}: added, but GitHub anchored it at line {got[0]}, "
                     f"start {got[1]} ({added} added including it)")
        print(f"added: {location}")
    print(f"{added} added, {skipped} skipped, {len(existing)} comments were already there")


def post_github(target, fields):
    host, repo, pr = target.groups()
    command = ["gh", "api", "--method", "POST", f"repos/{repo}/pulls/{pr}/comments", "--input", "-"]
    command += ["--hostname", host] if host else []
    result = subprocess.run(command, input=json.dumps(fields).encode(), capture_output=True)
    if result.returncode != 0:
        sys.exit((result.stdout + result.stderr).decode(errors="replace"))
    return json.loads(result.stdout)["html_url"]


def post_one(number, path):
    """Publish one comment as a single review comment, outside any review."""
    with open(path, encoding="utf-8") as comments_file:
        src = comments_file.read()
    target = find_target(src)
    if not target:
        sys.exit(f"`target:` must be {TARGET_FORM}")
    heading = re.search(rf"^## {re.escape(number)}\. .*$", src, re.M)
    if not heading:
        sys.exit(f"no comment {number}")
    end = re.compile(r"^## ", re.M).search(src, heading.end())
    section = src[heading.start() : end.start() if end else len(src)]
    if POSTED.search(section):
        sys.exit(f"comment {number} is already posted: {POSTED.search(section).group(1)}")
    head = src[: re.compile(r"^## ", re.M).search(src).start()]
    # Posting one comment is its own OK from the user.
    comments = payload(path, head + section, staged_only=False)["comments"]
    comment = comments[0]
    if target.gitlab:
        url = gl.post(target, front_matter_commit(src), comment, read_diff(path))
    else:
        url = post_github(target, {"commit_id": front_matter_commit(src), **comment})
    marked = section.replace(heading.group(0), f"{heading.group(0)}\n\n<!-- posted: {url} -->", 1)
    temporary = f"{path}.tmp-{os.getpid()}"
    with open(temporary, "w", encoding="utf-8") as out:
        out.write(src.replace(section, marked, 1))
    os.replace(temporary, path)
    print(url)


HEAD_MOVED = 3


def gh_api(host, args, body=None):
    command = ["gh", "api", *args] + (["--hostname", host] if host else [])
    result = subprocess.run(command, input=json.dumps(body).encode() if body is not None else None,
                            capture_output=True)
    if result.returncode != 0:
        sys.exit((result.stdout + result.stderr).decode(errors="replace"))
    return result.stdout.decode()


def current_head(target):
    host, repo, number = target.groups()
    if target.gitlab:
        return gl.api(host, gl.merge_request(target))["sha"]
    return gh_api(host, [f"repos/{repo}/pulls/{number}", "--jq", ".head.sha"]).strip()


def own_pending_review(target):
    """(id, node id, commit, url) of the user's PENDING review; GitHub shows it only to its author."""
    host, repo, number = target.groups()
    out = gh_api(host, ["--paginate", f"repos/{repo}/pulls/{number}/reviews", "--jq",
                        '.[] | select(.state == "PENDING") | "\\(.id) \\(.node_id) \\(.commit_id) \\(.html_url)"'])
    lines = out.split("\n")[0].split()
    return tuple(lines) if len(lines) == 4 else None


def review_comment_count(target, review_id):
    host, repo, number = target.groups()
    out = gh_api(host, ["--paginate", f"repos/{repo}/pulls/{number}/reviews/{review_id}/comments",
                        "--jq", ".[].id"])
    return len(out.split())


def post_review(directory):
    comments_path = os.path.join(directory, "comments.md")
    threads_path = os.path.join(directory, "threads.md")
    with open(comments_path, encoding="utf-8") as comments_file:
        src = comments_file.read()
    target = find_target(src)
    if not target:
        sys.exit(f"`target:` must be {TARGET_FORM}")
    commit = front_matter_commit(src)
    head = current_head(target)
    if head != commit:
        print(f"the head moved: comments.md is at {commit}, the head is {head}; nothing posted")
        sys.exit(HEAD_MOVED)
    comments = payload(comments_path, allow_empty=True)["comments"]
    plan = thread_actions(threads_path) if os.path.isfile(threads_path) else []
    if not comments and not plan:
        sys.exit("no staged comments and no thread choices; nothing to post")

    if target.gitlab:
        if comments:
            append("-", comments_path)
        if plan:
            act_on_threads("-", threads_path, os.path.join(directory, "threads.jsonl"))
        print(gl.mr_url(target))
        return

    host, repo, number = target.groups()
    pending = own_pending_review(target)
    if pending:
        review_id, node_id, review_commit, url = pending
        if review_commit != commit:
            print(f"warning: the pending review is on {review_commit}, not {commit}", file=sys.stderr)
        before = review_comment_count(target, review_id)
        if comments:
            append(node_id, comments_path)
        print(f"added to your existing pending review: {url}")
    else:
        # Without an event the review stays PENDING.
        body = {"commit_id": commit, "comments": comments}
        created = json.loads(gh_api(host, ["-X", "POST", f"repos/{repo}/pulls/{number}/reviews", "--input", "-"], body))
        review_id, node_id, url, before = created["id"], created["node_id"], created["html_url"], 0
        if created["state"] != "PENDING":
            sys.exit(f"the review is {created['state']}, not PENDING; check {url}")
        print(f"created a pending review: {url}")
    found = review_comment_count(target, review_id)
    if found != before + len(comments):
        sys.exit(f"the review has {found} comments, expected {before + len(comments)}; check {url}")
    print(f"{found} comments in the review ({len(comments)} staged)")
    if plan:
        act_on_threads(node_id, threads_path, os.path.join(directory, "threads.jsonl"))


def comment_cut(section):
    """Where a comment's own text starts: after its generated blocks and marker lines."""
    ends = [m.end() for pattern in (CONTEXT, CITE, POSTED, STAGED) for m in pattern.finditer(section)]
    return max(ends, default=section.find("\n") + 1 if "\n" in section else len(section))


def stage(numbers, path, staged):
    with open(path, encoding="utf-8") as comments_file:
        parts = re.split(r"^(?=## )", comments_file.read(), flags=re.M)
    wanted = set(numbers.split(","))
    for i, section in enumerate(parts[1:], 1):
        number = re.match(r"## (\d+)\. ", section)
        if number and number.group(1) in wanted:
            wanted.remove(number.group(1))
            parts[i] = mark_staged(section, section[comment_cut(section) :], staged)
    if wanted:
        sys.exit(f"no comment {', '.join(sorted(wanted))}")
    temporary = f"{path}.tmp-{os.getpid()}"
    with open(temporary, "w", encoding="utf-8") as out:
        out.write("".join(parts))
    os.replace(temporary, path)


THREAD_STATE = """query($id: ID!) {
  node(id: $id) { ... on PullRequestReviewThread {
    isResolved comments(last: 100) { nodes { body } } } } }"""

ADD_REPLY = """mutation($input: AddPullRequestReviewThreadReplyInput!) {
  addPullRequestReviewThreadReply(input: $input) { comment { url } } }"""

RESOLVE = """mutation($id: ID!) {
  resolveReviewThread(input: { threadId: $id }) { thread { isResolved } } }"""

ACTION = re.compile(r"^<!-- resolve: (yes|no) -->$", re.M)
REPLY_DRAFT = re.compile(r"^<!-- reply -->\n(.*?)\n?^<!-- /reply -->$", re.M | re.S)


def thread_actions(path):
    """(handle, first comment url, resolve, reply) for every thread section of the report."""
    src = CONTEXT.sub("", open(path, encoding="utf-8").read())
    found = []
    for section in re.split(r"^(?=## T\d+ )", src, flags=re.M):
        heading, url = VERDICT.match(section), THREAD.search(section)
        if not heading or not url:
            continue
        resolve, reply = ACTION.search(section), REPLY_DRAFT.search(section)
        text = unwrap(reply.group(1).strip()) if reply else ""
        if PRIVATE.search(text) or "<!--" in text:
            sys.exit(f"{heading.group(1)}: broken reply block")
        # Same default as the page: a fixed thread is resolved without a reply.
        wanted = resolve.group(1) == "yes" if resolve else heading.group(2) == "addressed"
        found.append((heading.group(1), url.group(1), wanted, text))
    return found


def act_on_threads(review, path, threads_path):
    with open(path, encoding="utf-8") as report:
        target = find_target(report.read())
    if not target:
        sys.exit(f"`target:` must be {TARGET_FORM}")
    host = target.group(1)
    with open(threads_path, encoding="utf-8") as lines:
        ids = {t["comments"]["nodes"][0]["url"]: t.get("id") for t in map(json.loads, filter(str.strip, lines))}
    plan = thread_actions(path)
    # GitLab has no review object: a draft reply needs none.
    if not target.gitlab and any(reply for *_, reply in plan) and review == "-":
        sys.exit("replies need the node id of a PENDING review")
    if not target.gitlab and review != "-":
        pending_comments(host, review)
    for handle, url, resolve, reply in plan:
        thread = ids.get(url)
        if not thread:
            sys.exit(f"{handle}: no thread id for {url} in {threads_path}; fetch the threads with `id`")
        if target.gitlab:
            gl.act_on_thread(target, handle, thread, resolve, reply)
            continue
        node = graphql(host, THREAD_STATE, {"id": thread})["node"]
        bodies = {c["body"].replace("\r\n", "\n") for c in node["comments"]["nodes"]}
        if reply and reply in bodies:
            print(f"{handle}: reply already there")
        elif reply:
            fields = {"pullRequestReviewThreadId": thread, "pullRequestReviewId": review, "body": reply}
            graphql(host, ADD_REPLY, {"input": fields})
            print(f"{handle}: reply added to the pending review")
        if resolve and node["isResolved"]:
            print(f"{handle}: already resolved")
        elif resolve:
            graphql(host, RESOLVE, {"id": thread})
            print(f"{handle}: resolved")
        if not reply and not resolve:
            print(f"{handle}: nothing to do")


def main():
    if len(sys.argv) == 4 and sys.argv[1] == "--context":
        add_context(sys.argv[2], sys.argv[3])
    elif len(sys.argv) == 5 and sys.argv[1] == "--code":
        add_code(sys.argv[2], sys.argv[3], sys.argv[4])
    elif len(sys.argv) == 5 and sys.argv[1] == "--threads":
        act_on_threads(sys.argv[2], sys.argv[3], sys.argv[4])
    elif len(sys.argv) == 3 and sys.argv[1] == "--post":
        post_review(sys.argv[2])
    elif len(sys.argv) == 4 and sys.argv[1] == "--post-one":
        post_one(sys.argv[2], sys.argv[3])
    elif len(sys.argv) == 4 and sys.argv[1] in ("--stage", "--unstage"):
        stage(sys.argv[2], sys.argv[3], sys.argv[1] == "--stage")
    elif len(sys.argv) == 4 and sys.argv[1] == "--append":
        append(sys.argv[2], sys.argv[3])
    elif len(sys.argv) == 2:
        build(sys.argv[1])
    else:
        sys.exit(__doc__)


if __name__ == "__main__":
    try:
        main()
    except ValueError as error:
        sys.exit(str(error))
