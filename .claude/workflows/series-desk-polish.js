export const meta = {
  name: 'series-desk-polish',
  description: 'Series desk, phase 4: polish pass from the blind evaluation. One editor per post fixes imprecise claims, restores named losses and makes dense passages readable, inside a hard word limit. Edits the working tree.',
  whenToUse: 'Started by the series-desk skill after it has written the polish orders. Needs args: repo, work, posts.',
  phases: [
    { title: 'Polish', detail: 'one editor per post, working from the judge findings and desk decisions' },
  ],
}

// args: { repo, work, posts: [{ n, slug, note? }], postsDir?, skill?, context?, models?, dryRun? }
const A = args || {}
const need = (k) => {
  if (A[k] === undefined || A[k] === null) throw new Error(`series-desk-polish: args.${k} is required`)
  return A[k]
}
const REPO = need('repo')
const WORK = need('work')
const POSTS = need('posts')
const DIR = A.postsDir || 'src/content/blog'
const SKILL = A.skill || `${REPO}/.claude/skills/series-desk`
const CONTEXT = A.context || `${WORK}/context.md`
// args.models picks a model per step, keyed by the word before the colon in an agent's label.
// A step that is not named runs on the session's model.
const STEPS = ['audit', 'continuity', 'openings', 'write', 'review', 'judge', 'polish', 'recheck']
const MODELS = A.models || {}
for (const k of Object.keys(MODELS)) {
  if (!STEPS.includes(k)) throw new Error(`series-desk-polish: args.models.${k} is not a step (${STEPS.join(', ')})`)
  if (typeof MODELS[k] !== 'string' || !MODELS[k]) throw new Error(`series-desk-polish: args.models.${k} must be a model name`)
}
const run = (prompt, opts) => {
  const model = MODELS[opts.label.split(':')[0]]
  if (A.dryRun) return Promise.resolve({ dryRun: true, label: opts.label, model: model || 'session', prompt })
  return agent(prompt, model ? { ...opts, model } : opts)
}

const SCHEMA = {
  type: 'object',
  properties: {
    slug: { type: 'string' },
    summary: { type: 'string' },
    desk_items_done: { type: 'array', items: { type: 'string' } },
    desk_items_not_done: { type: 'array', items: { type: 'string' } },
    judge_fixes_done: { type: 'integer' },
    judge_fixes_rejected: { type: 'array', items: { type: 'string' } },
    restored: { type: 'array', items: { type: 'string' } },
    cut: { type: 'array', items: { type: 'string' } },
    facts_added_or_changed: {
      type: 'array',
      items: {
        type: 'object',
        properties: { statement: { type: 'string' }, evidence: { type: 'string' } },
        required: ['statement', 'evidence'],
      },
    },
    diagrams_changed: { type: 'array', items: { type: 'string' } },
    anchors_or_headings_changed: { type: 'array', items: { type: 'string' } },
    words_before: { type: 'integer' },
    words_after: { type: 'integer' },
    lint_errors: { type: 'integer' },
  },
  required: ['slug', 'summary', 'desk_items_done', 'desk_items_not_done', 'judge_fixes_done', 'judge_fixes_rejected', 'restored', 'cut', 'facts_added_or_changed', 'diagrams_changed', 'anchors_or_headings_changed', 'words_before', 'words_after', 'lint_errors'],
}

phase('Polish')
const results = await parallel(POSTS.map((p) => () => run(
  `You are the polish editor for one post of a set. Read the brief at ${SKILL}/briefs/polish.md first and
follow it exactly, including the files it tells you to read. The run context is ${CONTEXT} and the series
decisions are ${WORK}/orders/series.md. Repo root: ${REPO}.

Your post: \`${DIR}/${p.slug}.md\` (order ${p.n}). ${p.note || ''}
Your order: ${WORK}/polish/${p.slug}.md.
The published version to restore from: ${WORK}/before/${p.slug}.md.
Put anything you download in \`${WORK}/sources/polish-${p.slug}/\`.

Work through the order, edit the post in place, run the checks the brief lists, and return the structured
result. In anchors_or_headings_changed list every heading you renamed, moved or removed, old and new,
because other posts may link to it. In facts_added_or_changed list every statement you added or changed
that a reader could act on, with the file and line you read in this session. Set slug to "${p.slug}".`,
  { label: `polish:${p.n}-${p.slug}`, phase: 'Polish', schema: SCHEMA },
)))

const done = results.map((r, i) => r || { slug: POSTS[i].slug, failed: true })
log(`Polish done for ${done.filter((r) => !r.failed).length} of ${POSTS.length} posts`)
return done
