export const meta = {
  name: 'series-desk-recheck',
  description: 'Series desk, phase 5: short blind re-check after the polish pass. Per post, is the polished text clearer than the revision it replaced and did it lose anything; one read of the final openings, and one read of the final set for contradictions. Read-only.',
  whenToUse: 'Started by the series-desk skill after `desk.py prepare-eval --text-only` has built the second set of blind copies. Needs args: repo, work, posts.',
  phases: [
    { title: 'Re-check', detail: 'one text-only A/B reader per post, one reader of the openings and one reader for the whole set' },
  ],
}

// args: { repo, work, posts: [{ n, slug, note? }], postsDir?, skill?, evalDir?, context?, models?, dryRun? }
const A = args || {}
const need = (k) => {
  if (A[k] === undefined || A[k] === null) throw new Error(`series-desk-recheck: args.${k} is required`)
  return A[k]
}
const REPO = need('repo')
const WORK = need('work')
const POSTS = need('posts')
const DIR = A.postsDir || 'src/content/blog'
const CONTEXT = A.context || `${WORK}/context.md`
const EVAL = A.evalDir || `${WORK}/eval2`
const SKILL = A.skill || `${REPO}/.claude/skills/series-desk`
const OPENINGS_BRIEF = `${SKILL}/briefs/openings.md`
// args.models picks a model per step, keyed by the word before the colon in an agent's label.
// A step that is not named runs on the session's model.
const STEPS = ['audit', 'continuity', 'openings', 'write', 'review', 'judge', 'polish', 'recheck']
const MODELS = A.models || {}
for (const k of Object.keys(MODELS)) {
  if (!STEPS.includes(k)) throw new Error(`series-desk-recheck: args.models.${k} is not a step (${STEPS.join(', ')})`)
  if (typeof MODELS[k] !== 'string' || !MODELS[k]) throw new Error(`series-desk-recheck: args.models.${k} must be a model name`)
}
const run = (prompt, opts) => {
  const model = MODELS[opts.label.split(':')[0]]
  if (A.dryRun) return Promise.resolve({ dryRun: true, label: opts.label, model: model || 'session', prompt })
  return agent(prompt, model ? { ...opts, model } : opts)
}

const S = {
  type: 'object',
  properties: { clarity: { type: 'integer' }, structure: { type: 'integer' }, overall: { type: 'integer' } },
  required: ['clarity', 'structure', 'overall'],
}
const SCHEMA = {
  type: 'object',
  properties: {
    slug: { type: 'string' },
    scores_A: S,
    scores_B: S,
    better: { type: 'string', enum: ['A', 'B', 'tie'] },
    margin: { type: 'string', enum: ['none', 'slight', 'clear', 'large'] },
    why: { type: 'string' },
    lost_in_A: { type: 'array', items: { type: 'string' } },
    lost_in_B: { type: 'array', items: { type: 'string' } },
    still_hard_to_read_in_better: { type: 'array', items: { type: 'string' } },
    statements_that_disagree: { type: 'array', items: { type: 'string' } },
  },
  required: ['slug', 'scores_A', 'scores_B', 'better', 'margin', 'why', 'lost_in_A', 'lost_in_B', 'still_hard_to_read_in_better', 'statements_that_disagree'],
}
const SERIES_SCHEMA = {
  type: 'object',
  properties: {
    contradictions: { type: 'array', items: { type: 'string' } },
    broken_promises: { type: 'array', items: { type: 'string' } },
    long_repeats: { type: 'array', items: { type: 'string' } },
    terminology: { type: 'array', items: { type: 'string' } },
    reading_path_problems: { type: 'array', items: { type: 'string' } },
    verdict: { type: 'string' },
  },
  required: ['contradictions', 'broken_promises', 'long_repeats', 'terminology', 'reading_path_problems', 'verdict'],
}

const RULES = `Rules: read only the files named here and the run context at ${CONTEXT} (for who the readers are).
Do not read anything else under ${REPO} or ${WORK}, do not run git, do not edit anything, do not start
sub-agents. You do not check facts against source: other reviewers did. Judge the text as a reader.
Length is not a merit. Use the whole 1 to 10 scale and be hard on both.`

const OPENINGS = {
  type: 'object',
  properties: {
    posts: {
      type: 'array',
      items: {
        type: 'object',
        properties: {
          slug: { type: 'string' },
          pull: { type: 'integer', description: '1 to 10: how much the opening alone makes a reader go on.' },
          stops_at: { type: 'string', description: 'The exact sentence where a busy reader would stop, or "reads on".' },
          why: { type: 'string', description: 'One or two sentences.' },
          hook: { type: 'string', description: 'Under 7 only: the situation, surprise or consequence that should come first, and any fact the writer has to confirm.' },
        },
        required: ['slug', 'pull', 'stops_at', 'why'],
      },
    },
    repeated_patterns: { type: 'array', items: { type: 'string' }, description: 'The same way of opening used by several posts. Name them.' },
  },
  required: ['posts', 'repeated_patterns'],
}

const openingsPrompt = `Read ${OPENINGS_BRIEF} first and follow it. Then run this one command and read what it prints:

python3 ${SKILL}/scripts/desk.py openings --repo ${REPO} --posts-dir ${DIR} ${POSTS.map((p) => `${p.n}:${p.slug}`).join(' ')}

It prints the title, the description and the opening of ${POSTS.length} post(s). Judge those and nothing else.
Return the structured result, one entry per post.`

phase('Re-check')
const jobs = POSTS.map((p) => () => run(`Two versions of the same blog post are at ${EVAL}/${p.n}-${p.slug}/A.md and
${EVAL}/${p.n}-${p.slug}/B.md. One is an edit of the other; you are not told which. ${p.note || ''}

${RULES}

Read both in full, then:
1. Score each from 1 to 10 on clarity (can each sentence and bullet be read once and understood; is one
   idea carried per sentence), structure (order of sections, how fast a reader finds their part), and
   overall.
2. Say which is better, by what margin, and why in at most 120 words.
3. lost_in_A / lost_in_B: anything useful to a reader that one version has and the other does not (a
   fact, a command, a code block, a diagram reference, a link). Quote a few words and name the section.
4. still_hard_to_read_in_better: up to 6 passages in the better version that still need two readings.
   Quote them and name the section.
5. statements_that_disagree: any place where the two versions state a fact differently, not just
   reworded. Quote both.

Return the structured result with slug "${p.slug}".`, { label: `recheck:${p.n}-${p.slug}`, phase: 'Re-check', schema: SCHEMA }))

jobs.push(() => run(openingsPrompt, { label: 'openings', phase: 'Re-check', schema: OPENINGS }))
if (POSTS.length > 1) {
  jobs.push(() => run(`The ${POSTS.length} posts of one set are in ${REPO}/${DIR}/ as:
${POSTS.map((p) => `${p.n}. ${p.slug}.md`).join('\n')}
Read only those files, in that order, in full, and the run context at ${CONTEXT} for who the readers are.
Do not edit anything, do not run git, do not start sub-agents. You do not check facts against source; you
check the posts against each other. They were just edited in parallel by different editors, so look
hardest at the joints.

Report:
- contradictions: a statement in one post that disagrees with a statement in another. Quote both with the
  post numbers and sections. Only real disagreements, not different levels of detail.
- broken_promises: a post that says a sibling covers something the sibling does not cover, or a link
  sentence that describes the target wrongly.
- long_repeats: the same explanation given at length (more than about 60 words) in two or more posts.
- terminology: one thing under two names, or one name for two things, across posts.
- reading_path_problems: closing sections that send a reader in a loop or only backwards, or a reader
  group with no path.
- verdict: at most 120 words on whether the set reads as one series.`, { label: 'recheck:series', phase: 'Re-check', schema: SERIES_SCHEMA }))
}

const out = await parallel(jobs)
return {
  posts: out.slice(0, POSTS.length).map((r, i) => r || { slug: POSTS[i].slug, failed: true }),
  openings: out[POSTS.length] || { failed: true },
  series: POSTS.length > 1 ? (out[POSTS.length + 1] || { failed: true }) : null,
}
