#!/usr/bin/env python3
"""Post a pull request review with inline comments through the gh CLI.

Input is a JSON file:

    {
      "summary": "Markdown for the review body.",
      "comments": [
        {"path": "rebuild/x.py", "line": 42, "side": "RIGHT", "body": "..."},
        {"path": "rebuild/x.py", "start_line": 40, "line": 44, "body": "..."}
      ]
    }

`side` defaults to RIGHT (the PR's version of the file). Use LEFT only to
comment on a deleted line. Every comment is checked against the PR's diff:
GitHub rejects the whole review if one inline comment points at a line the
diff doesn't show, so a comment that can't be anchored is moved into the
review body (with its path and line) instead of failing the post.

Usage:
    post_review.py <pr> <findings.json> [--repo OWNER/NAME] [--event COMMENT]
                   [--dry-run]
"""

from __future__ import annotations

import argparse
import json
import re
import subprocess
import sys
import tempfile

HUNK = re.compile(r"^@@ -(\d+)(?:,\d+)? \+(\d+)(?:,\d+)? @@")


def gh(*args: str, stdin: str | None = None) -> str:
    proc = subprocess.run(
        ["gh", *args], input=stdin, capture_output=True, text=True, check=False
    )
    if proc.returncode != 0:
        sys.exit(f"gh {' '.join(args[:3])} failed: {proc.stderr.strip()}")
    return proc.stdout


def commentable_lines(diff: str) -> dict[str, dict[str, set[int]]]:
    """Map path -> {"RIGHT": lines, "LEFT": lines} that the diff shows."""
    out: dict[str, dict[str, set[int]]] = {}
    path = None
    old = new = 0
    for raw in diff.splitlines():
        if raw.startswith("diff --git "):
            path = None
            continue
        if raw.startswith("+++ "):
            target = raw[4:]
            path = None if target == "/dev/null" else target.removeprefix("b/")
            if path:
                out.setdefault(path, {"RIGHT": set(), "LEFT": set()})
            continue
        if raw.startswith("--- "):
            continue
        m = HUNK.match(raw)
        if m:
            old, new = int(m.group(1)), int(m.group(2))
            continue
        if path is None or not raw or raw.startswith("\\"):
            continue
        tag = raw[0]
        if tag == "+":
            out[path]["RIGHT"].add(new)
            new += 1
        elif tag == "-":
            out[path]["LEFT"].add(old)
            old += 1
        elif tag == " ":
            out[path]["RIGHT"].add(new)
            out[path]["LEFT"].add(old)
            old += 1
            new += 1
    return out


def main() -> None:
    ap = argparse.ArgumentParser()
    ap.add_argument("pr")
    ap.add_argument("findings")
    ap.add_argument("--repo", default=None)
    ap.add_argument(
        "--event", default="COMMENT", choices=["COMMENT", "REQUEST_CHANGES", "APPROVE"]
    )
    ap.add_argument("--dry-run", action="store_true")
    args = ap.parse_args()

    repo_flag = ["--repo", args.repo] if args.repo else []
    meta = json.loads(
        gh("pr", "view", args.pr, *repo_flag, "--json", "number,headRefOid,url")
    )
    repo = args.repo or json.loads(gh("repo", "view", "--json", "nameWithOwner"))[
        "nameWithOwner"
    ]
    diff = gh("pr", "diff", args.pr, *repo_flag)
    lines = commentable_lines(diff)

    with open(args.findings) as fh:
        findings = json.load(fh)

    inline, unanchored = [], []
    for c in findings.get("comments", []):
        side = c.get("side", "RIGHT")
        shown = lines.get(c["path"], {}).get(side, set())
        start = c.get("start_line")
        wanted = range(start, c["line"] + 1) if start else [c["line"]]
        if c["line"] in shown and all(n in shown for n in wanted):
            item = {"path": c["path"], "line": c["line"], "side": side, "body": c["body"]}
            if start and start != c["line"]:
                item["start_line"] = start
                item["start_side"] = side
            inline.append(item)
        else:
            unanchored.append(c)

    body = findings.get("summary", "").strip()
    if unanchored:
        body += "\n\n### Comments outside the diff\n"
        for c in unanchored:
            body += f"\n**`{c['path']}:{c['line']}`**\n\n{c['body']}\n"

    payload = {
        "commit_id": meta["headRefOid"],
        "event": args.event,
        "body": body,
        "comments": inline,
    }

    print(
        f"PR {meta['url']}: {len(inline)} inline, {len(unanchored)} moved to body, "
        f"event {args.event}"
    )
    if args.dry_run:
        print(json.dumps(payload, indent=2))
        return

    with tempfile.NamedTemporaryFile("w", suffix=".json", delete=False) as tmp:
        json.dump(payload, tmp)
    result = json.loads(
        gh(
            "api",
            "--method",
            "POST",
            f"repos/{repo}/pulls/{meta['number']}/reviews",
            "--input",
            tmp.name,
        )
    )
    print(f"Posted: {result.get('html_url', '(no url returned)')}")


if __name__ == "__main__":
    main()
