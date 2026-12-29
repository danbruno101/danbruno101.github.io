# Series desk: polish brief

A set of posts was revised from a source audit, then judged blind against the published versions.
A revision usually wins on accuracy and depth and loses on clarity: it packs too much into single
bullets and sentences, and it drops a few things readers used. This pass fixes exactly that. It is
an editing pass, not a second rewrite.

Read first, in this order:

1. `briefs/revise.md` in this skill: the facts rule, the voice rules and lint command, the shape
   rules, the diagram tooling, the checks and the boundaries. All of it still applies.
2. The run context and the series decisions your task names.
3. Your order.
4. Your post in the repo, and the published version your task names (the source of anything you
   restore).

## What this pass does

- Applies the desk decisions in your order, then the judge's fixes, in that priority.
- Fixes every claim the judge found imprecise. Reopen the source the judge cites; do not take the
  judge's word. If the judge is wrong, say so in your report and leave the text.
- Makes each passage the judge called weaker readable in one pass: one idea per sentence, one case
  per bullet, a sub-list where a bullet carries three cases, a code block for a shape the reader
  has to copy. Do not thin the facts to get there: split, reorder, or move to the section that
  owns it.
- Restores only what the desk decisions name. Text restored from the published version must be
  checked against the corrected facts of the revision before it goes in: the published version
  had errors, and the audit fixed them.

- Leaves the opening with at least the pull it had. Do not flatten the first two sentences to save
  words.

## Limits

- Length: the limit in your order is hard, by `wc -w` on the file. Every restore is paid for with
  a cut. The judge's length note says where to cut first. Repeats inside the post go before facts
  do. List every cut in your report, so the desk can see what a reader lost.
- Do not add material that is in neither version and not in your order.
- Do not touch a fact you have not been asked to touch. Any statement you add or change that a
  reader could act on goes in your report with the file and line you read.
- Keep the `updatedDate` and the dates in the text as they are. Keep the closing paragraph's shape.
- Edit only your own post and its own images. Another post's file is not yours even where your
  order mentions it: the order says what its editor is doing.
- Run the checks in `briefs/revise.md` before you hand back. If you change an SVG, render it in
  light and dark and look at both.
