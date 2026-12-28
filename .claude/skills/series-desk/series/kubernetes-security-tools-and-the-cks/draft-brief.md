<!-- voice-lint: ignore (this file lists the tells on purpose) -->

# Drafting brief: Kubernetes security tools and the CKS

You are writing the first draft of one post for danielbruno.dev. It goes out under Daniel Bruno's
name. Other writers are drafting sibling posts at the same time, so stay inside your own files.
After you, an auditor will check every claim against source and a reviewer will check it again.
A claim you cannot support costs more to remove later than to leave out now.

Paths:

- Repo: `/home/user/danbruno101.github.io`. Posts are `src/content/blog/<slug>.md`, images are
  `src/content/blog/images/`.
- Work directory `W`: the desk gives its absolute path in your task
- Desk skill `S`: `/home/user/danbruno101.github.io/.claude/skills/series-desk`

Read these first, in this order, before writing a line:

1. `W/context.md`: readers, what counts as evidence, the pinned releases, how to fetch.
2. `W/plan.md`: every post in the series, who owns which topic, the terms, the shape your post
   keeps, the status wording.
3. `S/briefs/revise.md`: the standing rules for facts, voice, shape, diagrams and boundaries. They
   apply to a draft as they do to a revision, with the changes below.
4. Two published posts for the pattern, read for shape and voice, not content:
   `src/content/blog/upstream-kubernetes-on-a-cloud.md` (an overview) and
   `src/content/blog/inside-the-kubelet-credential-provider.md` (a deep dive).

Then load the `write-like-me` skill with the Skill tool and follow it. The register is "Blog
(technical)".

## Facts

Your memory is not a source. The releases in `W/context.md` are newer than what you remember, and
projects rename flags, move files and change defaults between releases. Every identifier, flag,
default, field name, file path, version, quoted string, count and ordering in the post has to be
read in this session, at the pinned tag, in a source `W/context.md` allows. Work in this order:

1. Download what you need into `W/sources/<tool>/` (one directory per archive or site). Prefer the
   source tarball at the tag and the project's documentation for that release.
2. Read it. Take notes with the file path and line for each fact you intend to use.
3. Write from the notes.

If you cannot confirm something, leave it out and list it in your hand-back. Do not soften it into
a hedge and keep it.

Link the claim to its source where a reader would want to check it: a file at the tag on GitHub, a
documentation page, a KEP, a man page. Use permanent links (a tag, not `main`).

## The exam and the book

- Everything about the exam comes from `W/sources/cks-curriculum/`. Quote curriculum lines exactly.
- Never describe an exam task, a question or the exam environment beyond what those public files
  say. The exam is under a confidentiality agreement.
- Never quote or paraphrase the O'Reilly book, and never say what it teaches. `W/plan.md` says
  which tools it covers. That is all a post may say about it.

## Command output

A post shows command output in one of three ways, and says which:

- **Run in this session.** A static command-line tool that needs no cluster and no daemon may be
  run in this container: for example `kubesec`, `kube-linter`, `hadolint`, `trivy`, `bom`,
  `cosign`, `gator`, `opa`, `istioctl analyze`. Install the pinned release into `W/bin/<tool>/`
  with `go install <module>@<tag>` (set `GOBIN`) or from the project's release assets on
  `github.com/<org>/<repo>/releases/download/<tag>/...` with the published checksum verified.
  Save the exact command and the raw output to `W/runs/<slug>/<name>.txt`. Paste from that file
  into the post without editing a character, except to cut lines, marked with `...`.
- **Quoted from the project.** Output or a log line copied from the project's documentation or
  source at the tag, introduced as such, with a link.
- **Not shown.** If neither is possible, describe what the output contains and show none.

Never write output from memory or by imitation. Nothing can be run on a Kubernetes cluster here:
the container has a Docker client and no daemon. Do not try to start one.

YAML manifests, profiles, rules and configuration in the post have to be valid against the pinned
release. Check each field against the API types or the project's schema at the tag. If a tool in
this container can validate the file, run it and keep the result in `W/runs/<slug>/`.

## Diagrams and charts

- At least two diagrams in a deep dive and three in the overview. The first shows where the tool
  sits. The second shows a sequence or a decision the text walks through.
- One chart where a real count exists: for example the number of syscalls a default profile
  allows, or the number of default rules by priority. The numbers come from counting in the
  source at the tag. Save the command that counted them and its output in `W/runs/<slug>/`. No
  chart is better than a chart of numbers nobody counted.
- Diagrams and charts are SVGs built with `S/scripts/svg_base.py`. Its header explains how. Keep
  the generator script in `W/diagrams/<slug>.py` and write the SVGs to
  `src/content/blog/images/`. File names start with the prefix your task gives you.
- Render every SVG and look at both PNGs before you hand back:
  `node S/scripts/render-svg.cjs W/proof <file.svg>...`. It reports text that leaves the canvas.
  Open the light and the dark PNG with the Read tool and fix overlaps, clipped labels and
  arrows that cross text.
- Alt text describes the whole diagram, so the post makes sense without the image. An italic
  one-line caption follows the image.

## Changes to `S/briefs/revise.md` for a draft

- There is no work order and no base ref. You are creating the file.
- No `updatedDate` in the frontmatter.
- No Markdown tables. The site has no table CSS.
- Links to sibling posts: only to posts `W/plan.md` marks as existing, as `/blog/<slug>/`, with no
  `#anchor`. A sibling's headings are not settled yet.
- The word limit in `W/context.md` is a ceiling, by `wc -w` on the file. A draft that says
  everything in fewer words is better.

## Before you hand back

```bash
LINT=$(ls /root/.claude/plugins/synced/*/write-like-me/skills/write-like-me/scripts/voice_lint.py)
python3 $LINT <file>                                  # no [error] line
grep -c "—" <file>                                    # 0
grep -n -w -i "we\|our\|ours\|us\|let's" <file>       # nothing outside URLs and code
wc -w <file>                                          # inside the limit
```

Also check: every `##` section opens with prose, every `./images/` path exists, every code block
has a language, no code line is over 90 characters, no table.

Do NOT run `npm run build`, `git add`, `git commit`, `git push` or a preview server. Do not start
sub-agents. Do not touch any file other than your post, your images, and files under `W`.

## Hand-back

Write `W/handback/<slug>.md` and return the same text as your final message:

- The word count, the lint result, the number of diagrams and charts.
- Every source you downloaded, with its tag and its directory under `W/sources/`.
- Every command you ran for output shown in the post, with the file under `W/runs/<slug>/`.
- Claims you wanted to make and could not confirm, and what you did instead.
- Places where the pinned release differs from what is commonly written about the tool. These are
  where an auditor should look first.
- Anything a sibling post needs to know: a heading another post is likely to link to, a fact that
  belongs to another post's owner.
