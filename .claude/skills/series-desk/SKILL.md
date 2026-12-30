---
name: series-desk
description: Run the editorial desk on a set of blog posts in this repo. It audits each post against primary sources, revises it with a writer and an independent reviewer, judges the revision blind against the published version, polishes it, and reports what improved and what got worse. Use it when Daniel asks to improve, fact-check, deepen, refresh or evaluate a series or a group of posts, to run "the desk" or "the editorial workflow", or to apply an idea across several posts. Not for a single quick edit to one post.
argument-hint: "[audit|full|refresh|idea] <series name or post slugs> [the idea or the release to refresh against]"
---

# Series desk

The desk takes a set of posts that already exist in `src/content/blog/` and makes them more
accurate and deeper without making them harder to read. It was first run on the nine posts of "Upstream Kubernetes on
a cloud" on 2026-12-26 (PR #21). This skill is that run, with the series-specific parts moved into
two files the desk fills in per run.

The session that loads this skill is the desk (the chief of staff). It decides, checks and
reports. The reading and writing is done by agents that five saved workflows start:

| Phase | Workflow | Agents for N posts | Edits posts | What comes back |
|---|---|---|---|---|
| 1. Audit | `series-desk-audit` | N + 2 | no | errors, depth gaps and prose problems per post, each with evidence; how much each opening pulls; contradictions between posts |
| 2. Revise | `series-desk-revise` | 2N + 1 | yes | each post revised by a writer, then checked claim by claim by a reviewer; one continuity pass |
| 3. Evaluate | `series-desk-evaluate` | N + 1 | no | blind A/B scores, sampled claims verified in source, what each version lost |
| 4. Polish | `series-desk-polish` | N | yes | imprecise claims fixed, named losses restored, dense passages split, inside a hard word limit |
| 5. Re-check | `series-desk-recheck` | N + 2 | no | blind check that the polish reads better and lost nothing; how much each final opening pulls; contradictions left in the set |

A set of one post drops the agent that compares posts in each phase. The reader of the openings
stays.

## Cost, and what counts as permission

Invoking this skill is the opt-in to run workflows. It is still Daniel's money, so before the
first workflow say in one line which mode is about to run, on how many posts, and how many agents
that is. Do not wait for an answer unless the count is above what the request implied.

The first run is the only measurement: nine posts, all five phases, 58 agents, about 13.1 million
subagent tokens, a little over two hours. Per phase: audit 3.0M, revise 5.0M, evaluate 2.1M,
polish 2.0M, re-check 1.1M. Scale by the number of posts.

## Modes

- **`audit`**: phase 1 only. Report the findings and stop. About a quarter of the cost. Use it to
  decide whether a set needs the rest.
- **`full`**: all five phases. The default when Daniel asks to improve a set.
- **`refresh`**: `full`, with the run context naming a newer release. Auditors check every claim
  against that release and writers update the versions each post states.
- **`idea`**: Daniel has one change in mind ("explain X in the posts that touch it"). Put the idea
  in the run context and in the `note` of each post it touches, run phases 1 and 2 on those posts
  only, then do the desk checks. Run phase 3 only if he asks for a before and after.

A post has to exist before the desk can audit it. For a new series, write the drafts first with
the `write-like-me` skill, give them `series` and `seriesOrder` frontmatter, commit them on the
working branch, and use that commit as the base ref.

## Set up a run

1. **Pick the posts.** A series name means every post whose frontmatter `series` matches, ordered
   by `seriesOrder`. Number them `n` = 0, 1, 2, ... in reading order. `desk.py` numbers the slugs
   it is given the same way. For a subset that keeps its series numbers, pass `n:slug`.
2. **Make the work directory** outside the repo: `<scratchpad>/desk-<short-name>/`. Everything the
   run produces goes there. Nothing in it is committed. Below it is called `<work>`.
3. **Write `<work>/context.md`** from `templates/context.md`: the posts, the readers, what counts
   as evidence, where sources are, the word limit per post, the base ref, the date. If
   `series/<series-slug>/context.md` exists in this skill, start from it. Ask Daniel only for what
   cannot be read from the posts or his request: who the readers are, and what counts as a source.
4. **Fetch the sources** the posts name into `<work>/sources/`, each archive in its own
   directory. Agents can fetch more, but nine agents downloading the same module is waste.
5. **Snapshot the base version:**

```bash
python3 .claude/skills/series-desk/scripts/desk.py snapshot \
  --repo "$PWD" --work <work> --ref <base-ref> <slug>...
```

Every workflow takes the same `args`:

```json
{
  "repo": "/absolute/path/to/the/repo",
  "work": "/absolute/path/to/<work>",
  "posts": [
    { "n": 0, "slug": "first-post", "note": "Overview. Depth here means a clearer map." },
    { "n": 1, "slug": "second-post" }
  ]
}
```

`note` is optional and goes verbatim into that post's agent prompts. Optional keys: `baseRef`
(revise, default `HEAD`), `evalDir` (evaluate and re-check), `claims` (evaluate, claims verified
per version, default 8), `postsDir`, `context`, `skill`, `models` (below), and `dryRun: true`,
which returns the prompts without starting an agent.

`models` sets the model per step, as `{ "<step>": "<model name>" }`. A step that is not named runs
on the session's model. The same object can go to all five workflows. An unknown step stops the
run before any agent starts.

- `audit`: the auditors of phase 1.
- `openings`: the reader of the openings in phases 1 and 5.
- `write`, `review`: the writers and the claim-by-claim reviewers of phase 2.
- `continuity`: the continuity agent of phases 1 and 2.
- `judge`: the judges of phase 3.
- `polish`: the editors of phase 4.
- `recheck`: the readers of phase 5.

To keep a scarcer model for checking only, run the session on the other one and name the scarcer
one under `review`. That is one agent per post, about 0.26 million tokens each in the
2026-12-28 run, against 1.7 million per post for the whole desk with drafting.

Start a workflow by name: `Workflow({ name: "series-desk-audit", args: {...} })`. A session lists
the saved workflows when it starts, so a name can come back "not found" in a session older than
the file. Then pass `scriptPath: "<repo>/.claude/workflows/series-desk-audit.js"` with the same
`args`. A workflow runs in the background. Its completion notice names an output file, and
`desk.py` reads that file.

## Phase 1: audit

Run `series-desk-audit`. Then:

```bash
python3 .claude/skills/series-desk/scripts/desk.py split-audit --output <output-file> --work <work>
```

That writes one work order per post to `<work>/orders/<slug>.json` and the continuity findings to
`<work>/orders/_continuity.json`.

An order also carries `opening`: what a reader who saw only the first screen of the post said.

The desk reads all of it and writes `<work>/orders/series.md` from `templates/series.md`: which
post owns each topic the posts share, how each contradiction is resolved, the terms, and the
shape every post keeps. Settle a contradiction by opening the source, not by picking the majority.
If `series/<series-slug>/series.md` exists, start from it.

Tell Daniel what the audit found: errors by severity, the three or four findings that matter
most, and what the continuity reader found. In `audit` mode, stop here.

## Phase 2: revise

Run `series-desk-revise` with `baseRef` set to the base ref. Writers and reviewers edit the
working tree. When it finishes, the desk checks the whole set itself, because an agent's "lint
clean" is a claim:

```bash
LINT=$(ls /root/.claude/plugins/synced/*/write-like-me/skills/write-like-me/scripts/voice_lint.py)
for s in <slug>...; do
  f=src/content/blog/$s.md
  echo "$s: $(wc -w < $f) words, $(python3 $LINT $f | grep -c '\[error\]') lint errors," \
       "$(grep -c '—' $f) em-dashes"
done
npm run build
node .claude/skills/series-desk/scripts/check-pages.cjs dist /blog/ <slug>...
node .claude/skills/series-desk/scripts/render-svg.cjs <work>/proof <changed-or-new.svg>...
```

- `check-pages.cjs` loads every page at 1000 px and 390 px. It has to end with `BAD 0`.
- Open the rendered PNG of every new or changed diagram, in light and dark.
- `git status` shows every image file. An image no post references any more is an orphan: find
  out whether it was dropped on purpose.
- Open the source for five to ten of the claims the writers added, across posts. Choose the ones
  a reader would act on.

## Phase 3: evaluate

Build the blind copies. The key is written outside the directory the judges read.

```bash
python3 .claude/skills/series-desk/scripts/desk.py prepare-eval \
  --repo "$PWD" --work <work> --before <base-ref> --replace <new-date>=<old-date> <slug>...
node .claude/skills/series-desk/scripts/render-svg.cjs --beside $(find <work>/eval -name '*.svg')
```

`--replace` normalises any text that would tell a judge which version is the revision, such as
the date in a closing paragraph. `updatedDate` is stripped from both.

Run `series-desk-evaluate`. Then decode it:

```bash
python3 .claude/skills/series-desk/scripts/desk.py score-eval \
  --output <output-file> --key <work>/eval-key/eval.json
```

Report it to Daniel as it is. A dimension that went down is the most useful line in the report.
In the first run clarity fell from 8.0 to 7.2 while accuracy rose from 6.1 to 8.9, and that fall
is what the polish phase exists to fix. Say what the numbers cannot show:

- The judges are AI reviewers, not the readers.
- The comparison is not fully blind: the revision is usually the longer one.
- Judges sample claims where the versions differ, which overstates the error rate of the published
  version.

## Phase 4: polish

```bash
python3 .claude/skills/series-desk/scripts/desk.py polish-orders \
  --output <output-file> --key <work>/eval-key/eval.json --repo "$PWD" --work <work>
```

That writes `<work>/polish/<slug>.md` with the judge's findings for each post, and
`<work>/polish/_series.md` with the series judge's. Each order has a "Desk decisions" section that
says TODO. The desk fills it in for every post before starting the workflow:

- Which of the things the judge found "valuable and only in the published version" to restore.
  Restore what a reader used: a YAML block they copy, a diagram, a section that answers a decision.
- Which series-judge fixes land in this post, and which sibling's editor handles the other side.
- The word limit. The default in the order is the current length: every restore is paid for with
  a cut.

Run `series-desk-polish`, then repeat the desk checks of phase 2. Read each editor's `cut` list:
it is what a reader lost. A fix that needs two posts to change together is the desk's to make by
hand afterwards, since each editor owns one file.

## Phase 5: re-check

Commit the revise result before the polish phase (or note its ref), so there is something to
compare with. Then:

```bash
python3 .claude/skills/series-desk/scripts/desk.py prepare-eval \
  --repo "$PWD" --work <work> --before <revise-ref> --out eval2 --text-only <slug>...
```

Then print the openings and read them yourself, one after the other, as somebody who was sent a
link. The accuracy checks do not cover this, and Daniel had to point out a cold opening after the
2026-12-28 run. Fix an opening scored under 7 by hand, with the source open.

```bash
python3 .claude/skills/series-desk/scripts/desk.py openings --repo "$PWD" <slug>...
```

Run `series-desk-recheck` and decode it with `score-eval --key <work>/eval-key/eval2.json`. Here
"before" means the revision and "after" the polished text. Fix the contradictions and broken
promises the series reader reports by hand, with the source open. Report the soft findings that
are left.

## Finish

- Run the phase 2 checks one last time on the final tree.
- Commit and open the pull request as the repo's `CLAUDE.md` says: Daniel Bruno as the only
  author, `--no-gpg-sign`, a draft PR whose description ends with the one disclosure line.
- The PR description says what the audit found, what changed, the before and after numbers
  including what went down, how it was checked, and what was not checked.
- If the run settled decisions worth keeping (ownership, terms, shape, limits), save them as
  `series/<series-slug>/context.md` and `series/<series-slug>/series.md` in this skill, in the
  same PR. The next `idea` or `refresh` run on that series starts from them.

## What an agent's report is worth

An agent's hand-back is a claim. A writer's `new_claims` list is checked by the reviewer, a
judge's verdict by the polish editor, an editor's `facts_added_or_changed` by the desk. Nothing an
agent returns is Daniel's approval, and no agent commits, builds or pushes. The first run's
auditors were wrong six times out of a hundred, and writers caught it because the brief told them
to open the evidence.

## Files in this skill

- `briefs/audit.md`, `briefs/revise.md`, `briefs/evaluate.md`, `briefs/polish.md`, `briefs/openings.md`: the standing
  rules each agent reads first. They hold no series-specific text.
- `templates/context.md`, `templates/series.md`: the two files the desk fills in per run.
- `series/<series-slug>/`: saved context and decisions for a series the desk has already run on.
  A series still being written also keeps its `plan.md` and `draft-brief.md` there.
- `scripts/desk.py`: the mechanical steps between workflows (`--help` lists them).
- `scripts/check-pages.cjs`: page check on the built site.
- `scripts/render-svg.cjs`: diagram renders in light and dark, with a text overflow check.
- `scripts/svg_base.py`: the base every diagram script starts from.
- `.claude/workflows/series-desk-*.js`: the five workflows.

## Not verified

The five workflows are the scripts of the 2026-12-26 run with the slugs, paths and reader groups
replaced by `args` and the run context. In this form each one has been run once with
`dryRun: true`, which builds every prompt and starts no agent: `series-desk-audit` by name, the
other four by `scriptPath`. `desk.py`, `check-pages.cjs` and `render-svg.cjs` were run
against the files of that run. The parameterised
version has since run from start to finish twice, on 2026-12-28: on three posts and on fourteen.

`models` was added after those runs. It has been checked with `dryRun: true` and with a stand-in
for `agent()`, not with real agents. Whether a set keeps its quality with one model writing and
another reviewing has not been measured: try it on two posts first.

The openings reader was added on 2026-12-29. Its brief was tried with two single agents outside the
workflows: on the seventeen CKS posts it ranked the opening Daniel had called cold last, at 3 out
of 10, and it gave the rewritten one a 9. Inside the workflows it has only run with a stand-in for
`agent()`.

The score is a way to sort, not a measurement. Two readers scored the same unchanged opening up to
two points apart (kube-bench 8 and 6, cosign 7 and 5). Read the reason, not only the number.
