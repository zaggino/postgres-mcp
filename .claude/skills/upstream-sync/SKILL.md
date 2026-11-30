---
name: upstream-sync
description: Review the commits added to upstream crystaldba/postgres-mcp since the last sync, record the ones that apply to this TypeScript fork as docs/TODO.md entries, and move the review marker in docs/upstream.md. Use when asked to sync, merge or check upstream, or when the fork is shown as behind crystaldba/postgres-mcp.
---

# Upstream sync

Upstream is Python and the fork no longer tracks it (`AGENTS.md`, "Upstream is a reference"), so its commits are never merged. Each one is reviewed against this code; the ones that still apply here become `docs/TODO.md` entries, and the review marker in `docs/upstream.md` moves to the last commit reviewed. Fixing an entry is later work, not part of the sync.

## 1. Find the range

The marker is the line in `docs/upstream.md` that starts `Upstream reviewed through commit`; the SHA in backticks after it is the last upstream commit already reviewed.

```sh
gh api "repos/crystaldba/postgres-mcp/compare/<marker-sha>...main" --jq '.total_commits'
gh api --paginate "repos/crystaldba/postgres-mcp/compare/<marker-sha>...main?per_page=100" \
  --jq '.commits[] | "\(.sha[0:7]) \(.commit.author.date[0:10]) \(.commit.message | split("\n")[0])"'
```

The first command prints the number of new commits, the second lists them oldest first; the endpoint pages its commits (30 by default), so keep `--paginate`. A total of 0 means nothing new: report that and stop, without a pull request; the marker's date moves only with a reviewed commit. If the compare fails (the marker SHA no longer resolves upstream), stop and report it; do not guess a range. The compare API lists at most 250 commits; when the total is larger, review the 250 listed and move the marker to the last of them. No upstream remote and no merge: the GitHub "behind" counter stays non-zero by design.

## 2. Triage every commit

The PR number is the last `(#N)` in the commit subject; for a commit without one, `gh api repos/crystaldba/postgres-mcp/commits/<sha>/pulls` finds it. Read each commit's pull request (`gh pr view <n> -R crystaldba/postgres-mcp --json title,body,files`) and diff (`gh api repos/crystaldba/postgres-mcp/commits/<sha> --jq '.files[] | .filename, .patch'`), find the code here that does the same job (see `AGENTS.md`, Architecture), and put the commit in one class:

| Class                      | Meaning                                                                                                     | Outcome                                |
| -------------------------- | ----------------------------------------------------------------------------------------------------------- | -------------------------------------- |
| **Applies**                | The defect, gap or feature exists here too.                                                                 | New TODO entry, or extend the open one |
| **Already covered**        | This code already has the fix or feature. Cite the file and line, or the PR here.                           | None                                   |
| **Intentional difference** | This fork chose otherwise on purpose (for example `isError` semantics, the access-mode design).             | None, unless step 3 says so            |
| **N/A**                    | Upstream-only: Docker image, PyPI, Python tooling, the LLM tuning method, upstream's own docs and CI setup. | None                                   |

- A commit that bundles several changes is triaged per change, and each change that applies is its own entry.
- For each change that applies, search `docs/TODO.md` for an open entry on the same issue and extend it (its date stays; its priority and type may change) instead of adding a duplicate.
- Decide the obvious ones yourself. Check each commit whose class depends on reading code here (a behaviour, an allowlist entry, a SQL path) with a read-only subagent where one is available (`sonnet-reviewer` if configured), in parallel, or inline otherwise.
- A subagent's brief carries the upstream PR number, title and diff; the part of this repo to compare (from `AGENTS.md`); the question "does this code have the same defect or gap, and where?"; and the instruction not to edit, check out or switch branches.
- A subagent's answer is a claim: check the cited lines before using it.

## 3. Check `docs/upstream.md` against each commit

`docs/upstream.md` tells someone moving from upstream what differs. A commit that makes upstream match an existing entry here (for example, upstream adding a flag an entry says it lacks) makes that entry wrong: list the entry and the correction, which is deleting the entry when no difference is left or upstream is now ahead (the gap is then the **Applies** TODO entry), or rewording what it says upstream does (`AGENTS.md`, "Keep 'Differences from upstream' current"). Do this for every commit that is not **N/A**, an **Applies** one included. An **Intentional difference** that the page does not mention yet is a candidate entry: propose it rather than writing it.

## 4. Present the triage and wait

Show the user one table: upstream PR (linked), title, class, the evidence (file and line here, or the reason), the `docs/upstream.md` entries checked in step 3, and for **Applies** the proposed TODO heading (priority and type), or the open entry it extends. Add the `docs/upstream.md` corrections and candidates from step 3. Write nothing until the user approves; apply their changes to the table first.

## 5. Write

- **`docs/TODO.md`**: the approved new entries and extensions, following `AGENTS.md` ("Follow-ups"). Each links the upstream pull request (`[crystaldba/postgres-mcp#N](https://github.com/crystaldba/postgres-mcp/pull/N)`) as the reference for its fix.
- **`docs/upstream.md`**: the approved corrections; each approved candidate, appended as an entry starting with the link of the PR here that made the difference; and the marker moved to the last commit reviewed, as a 7-character SHA in backticks followed by `on` and the review date.

## 6. Deliver

Open a pull request as for any other change, titled `docs(upstream): review upstream through <sha>`. When the sync was approved with no entries and no corrections, the PR changes only the marker; that still records that the range was reviewed.
