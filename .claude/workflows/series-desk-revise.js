export const meta = {
  name: 'series-desk-revise',
  description: 'Series desk, phase 2: revise a set of blog posts from their work orders. One writer per post, then one independent reviewer per post, then one continuity editor when there is more than one post. Edits the working tree.',
  whenToUse: 'Started by the series-desk skill after it has written the work orders. Needs args: repo, work, posts.',
  phases: [
    { title: 'Write', detail: 'one writer per post applies its work order' },
    { title: 'Review', detail: 'one independent reviewer per post checks every added claim' },
    { title: 'Continuity', detail: 'one editor makes the posts consistent with each other' },
  ],
}

// args: { repo, work, posts: [{ n, slug, note? }], postsDir?, skill?, context?, baseRef?, models?, dryRun? }
const A = args || {}
const need = (k) => {
  if (A[k] === undefined || A[k] === null) throw new Error(`series-desk-revise: args.${k} is required`)
  return A[k]
}
const REPO = need('repo')
const WORK = need('work')
const POSTS = need('posts')
const DIR = A.postsDir || 'src/content/blog'
const SKILL = A.skill || `${REPO}/.claude/skills/series-desk`
const CONTEXT = A.context || `${WORK}/context.md`
const BASE = A.baseRef || 'HEAD'
const BRIEF = `${SKILL}/briefs/revise.md`
const SERIES = `${WORK}/orders/series.md`
// args.models picks a model per step, keyed by the word before the colon in an agent's label.
// A step that is not named runs on the session's model.
const STEPS = ['audit', 'continuity', 'openings', 'write', 'review', 'judge', 'polish', 'recheck']
const MODELS = A.models || {}
for (const k of Object.keys(MODELS)) {
  if (!STEPS.includes(k)) throw new Error(`series-desk-revise: args.models.${k} is not a step (${STEPS.join(', ')})`)
  if (typeof MODELS[k] !== 'string' || !MODELS[k]) throw new Error(`series-desk-revise: args.models.${k} must be a model name`)
}
const run = (prompt, opts) => {
  const model = MODELS[opts.label.split(':')[0]]
  if (A.dryRun) return Promise.resolve({ dryRun: true, label: opts.label, model: model || 'session', prompt })
  return agent(prompt, model ? { ...opts, model } : opts)
}

const WRITER_OUT = {
  type: 'object',
  properties: {
    slug: { type: 'string' },
    summary: { type: 'string', description: 'What changed in the post, in five sentences or fewer.' },
    errors_fixed: { type: 'number' },
    errors_rejected: { type: 'array', items: { type: 'string' }, description: 'Audit errors not applied because the evidence did not hold when opened. Say what was found.' },
    depth_added: { type: 'array', items: { type: 'string' }, description: 'One line per addition: what, and in which section.' },
    depth_skipped: { type: 'array', items: { type: 'string' }, description: 'Proposals not applied, with the reason.' },
    new_claims: { type: 'array', items: { type: 'string' }, description: 'Every factual statement added or changed, each with the file and line or URL it was confirmed in.' },
    diagrams: { type: 'array', items: { type: 'string' }, description: 'Diagrams changed or added, and how.' },
    words_before: { type: 'number' },
    words_after: { type: 'number' },
    lint_errors: { type: 'number' },
    for_other_posts: { type: 'array', items: { type: 'string' }, description: 'slug: what that post needs because of what was found or changed.' },
    unsure: { type: 'array', items: { type: 'string' }, description: 'Anything in the post now that the writer is less than certain of.' },
  },
  required: ['slug', 'summary', 'errors_fixed', 'depth_added', 'new_claims', 'words_after', 'lint_errors'],
}

const REVIEW_OUT = {
  type: 'object',
  properties: {
    slug: { type: 'string' },
    verdict: { type: 'string', description: 'Is the revised post better than the base version, and is everything in it supported? Three sentences.' },
    claims_checked: { type: 'number' },
    claims_wrong: { type: 'array', items: { type: 'string' }, description: 'Added or changed statements that did not hold against source, with the evidence, and what they were changed to.' },
    claims_removed: { type: 'array', items: { type: 'string' }, description: 'Statements removed because nothing readable supports them.' },
    regressions: { type: 'array', items: { type: 'string' }, description: 'Things the revision made worse and what was done about each.' },
    copy_edits: { type: 'array', items: { type: 'string' }, description: 'The prose and structure fixes made, briefly.' },
    audit_items_still_open: { type: 'array', items: { type: 'string' }, description: 'High or medium audit findings nobody addressed.' },
    words_after: { type: 'number' },
    lint_errors: { type: 'number' },
    for_other_posts: { type: 'array', items: { type: 'string' } },
  },
  required: ['slug', 'verdict', 'claims_checked', 'claims_wrong', 'regressions', 'words_after', 'lint_errors'],
}

const CONT_OUT = {
  type: 'object',
  properties: {
    summary: { type: 'string' },
    edits: { type: 'array', items: { type: 'string' }, description: 'slug: what changed and why.' },
    contradictions_left: { type: 'array', items: { type: 'string' }, description: 'Disagreements between posts that could not be settled from source. Quote both.' },
    dead_links: { type: 'array', items: { type: 'string' } },
    lint: { type: 'array', items: { type: 'string' }, description: 'slug: number of lint [error] lines after the pass.' },
  },
  required: ['summary', 'edits', 'contradictions_left'],
}

const head = `Read ${BRIEF} first and follow it, then the run context at ${CONTEXT} and the series decisions at ${SERIES}.
Repo root: ${REPO}. The base version of every post is git ref \`${BASE}\`.`

const writerPrompt = (p) => `You are the WRITER for one post on an editorial desk. ${head}

Your post: \`${DIR}/${p.slug}.md\` (order ${p.n}). ${p.note || ''}
Your work order: \`${WORK}/orders/${p.slug}.json\`. It holds an independent audit of the post: \`errors\`
(wrong, stale or unsupported statements, each with evidence and a fix), \`depth\` (researched additions,
each with evidence and a value rating), \`writing\` (prose and structure problems with fixes), \`cuts\`,
\`diagrams\` and \`cross_post\` notes, and \`opening\` (what a reader who saw only the opening said). If \`${WORK}/orders/_continuity.json\` exists, read the entries that
name your post. Put anything you download in \`${WORK}/sources/rev-${p.slug}/\`.

Do the work in this order:

1. Read your post in full, then the work order in full.
2. ERRORS. For every error, open the evidence and confirm it. If it holds, fix the post (and the diagram,
   if the diagram repeats it). If it does not hold, leave the post as it is and report why.
3. DEPTH. Apply every \`high\` value addition you can confirm in source, then \`medium\` ones while the post
   stays inside its length limit. The audit's top recommendation is in its \`verdict\`: do that one
   properly, even if it means restructuring a section. Write each addition as mechanism, not as a list of
   facts: what happens, in what order, what the reader sees. Skip what the series decisions give to a
   sibling post, and link the sibling.
4. WRITING. Apply the \`high\` and \`medium\` writing fixes, and the \`low\` ones that cost nothing. If
   \`opening.pull\` is under 7, rewrite the opening as the brief's section on openings says. Do it even
   when nothing in the opening is wrong.
5. CUTS. Use the audit's cuts, and your own, to pay for what you added.
6. SERIES DECISIONS. Apply the ownership, terms and shape rules to your post.
7. Read the whole post once more from the top as a reader who has not seen the audit. Fix anything that
   reads as bolted on: an addition has to sit where a reader needs it, in the same voice as the rest.
8. Run the checks the brief lists.

The post must end up better for its readers, not only longer. Hand back the structured result with slug
"${p.slug}". \`new_claims\` has to list every factual statement you added or changed, with where you
confirmed it, because an independent reviewer checks them next.`

const reviewPrompt = (p, w) => `You are the REVIEWER for one post on an editorial desk: technical reviewer first, copy editor second.
You have not seen how the writer worked and you should not trust the result. ${head}

The post: \`${DIR}/${p.slug}.md\`. A writer has just revised it. \`git diff ${BASE} -- ${DIR}/${p.slug}.md\`
(run from the repo root) shows every change against the base version. The audit the writer worked from is
\`${WORK}/orders/${p.slug}.json\`. Put anything you download in \`${WORK}/sources/rev-${p.slug}/\`.

The writer's own list of added or changed claims, with the evidence they say they used:
${JSON.stringify((w && w.new_claims) || [], null, 1)}

The writer was unsure of: ${JSON.stringify((w && w.unsure) || [])}

Your job, and you EDIT THE FILE yourself to fix what you find:

1. TECHNICAL REVIEW. Go through the diff. For every statement that was added or changed, find it in
   primary source yourself: do not take the writer's citation on trust, open the file. Check identifiers,
   defaults, quoted strings, orderings and "X does Y" statements. If a statement is wrong, correct it from
   the source. If you cannot find support for it anywhere you can read, remove it. Check changed or new
   diagrams the same way.
2. REGRESSIONS. Compare with the base version (\`git show ${BASE}:${DIR}/${p.slug}.md\`). Did the revision
   drop a correct, useful statement, muddle a passage that was clear, break a link, an image path or a
   code block, or lose a required section? Put back what was lost.
3. AUDIT COVERAGE. Check that every \`high\` and \`medium\` error in the audit was either fixed or knowingly
   rejected. Fix the ones that were missed, after confirming the evidence.
4. COPY EDIT. Read the whole post top to bottom as a reader. Fix: additions that read as bolted on;
   paragraphs that list facts without the mechanism; a term used before it is defined; sections in an
   order that hides the cause; sentences over about 35 words; a bullet that carries more than one case;
   repetition. Apply the terms and shape rules. Keep the post inside its length limit: cut the weakest
   material if it is over.
5. Run the checks the brief lists.

Do not rewrite for taste. Change what is wrong, unsupported, unclear or against the rules, and leave the
rest. Hand back the structured result with slug "${p.slug}".`

phase('Write')
const perPost = await pipeline(
  POSTS,
  (p) => run(writerPrompt(p), { label: `write:${p.slug}`, phase: 'Write', schema: WRITER_OUT }),
  (w, p) => run(reviewPrompt(p, w), { label: `review:${p.slug}`, phase: 'Review', schema: REVIEW_OUT })
    .then((r) => ({ slug: p.slug, writer: w, review: r }), (e) => ({ slug: p.slug, writer: w, review: null, error: String(e && e.message) })),
)

const notes = perPost.filter(Boolean).flatMap((x) => [
  ...(((x.writer && x.writer.for_other_posts) || []).map((n) => `from ${x.slug} writer: ${n}`)),
  ...(((x.review && x.review.for_other_posts) || []).map((n) => `from ${x.slug} reviewer: ${n}`)),
])
log(`Writers and reviewers done for ${perPost.filter(Boolean).length} of ${POSTS.length} posts; ${notes.length} cross-post notes`)

let continuity = null
if (POSTS.length > 1) {
  phase('Continuity')
  continuity = await run(`You are the CONTINUITY EDITOR on an editorial desk. ${POSTS.length} posts of one set have each just been
revised by a different writer and checked by a different reviewer, in parallel, so they may now disagree
with each other. ${head}
Nobody else is editing now: you may edit all of the posts, but ONLY for consistency between them. Do not
add depth and do not rewrite for taste.

The posts are \`${DIR}/<slug>.md\` for these slugs, in order:
${POSTS.map((p) => `${p.n}. ${p.slug}`).join('\n')}

Notes the writers and reviewers left for other posts:
${JSON.stringify(notes, null, 1)}

Do this:
1. Read all of them in full, in order.
2. Act on the notes above where they are right. Check in source before changing a fact.
3. Find every fact stated in more than one post (a default, a name, a quoted string, which component does
   what, a version, an ownership statement, an ordering) and make sure the posts agree. When two disagree,
   settle it from primary source and fix the wrong one. If you cannot settle it, leave both and report it.
4. Check the ownership list in the series decisions: where a post explains at length what another post
   owns, cut it to a clause and a link. Where a post promises that a sibling "covers" something, open the
   sibling and make the promise match what is there.
5. Apply the terms list across all posts.
6. Check the story end to end: each post's closing sends the reader on; the first post's summary of each
   later post still matches it; every link between the posts and every \`#anchor\` on such a link points at
   something that exists (an anchor is the heading text lower-cased, spaces as hyphens, punctuation
   removed).
7. Run the voice linter on every file you touched and leave no \`[error]\` beyond those the run context
   says to keep.

Hand back the structured result.`, { label: 'continuity', phase: 'Continuity', schema: CONT_OUT })
}

return { perPost, continuity }
