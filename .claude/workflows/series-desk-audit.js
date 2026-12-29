export const meta = {
  name: 'series-desk-audit',
  description: 'Series desk, phase 1: audit a set of blog posts against their sources. One auditor per post, plus one reader of the openings, plus one continuity reader when there is more than one post. Read-only.',
  whenToUse: 'Started by the series-desk skill. Needs args: repo, work, posts.',
  phases: [
    { title: 'Audit', detail: 'one auditor per post: facts, depth, readers, prose' },
    { title: 'Openings', detail: 'one reader sees only the first screen of every post' },
    { title: 'Continuity', detail: 'one reader checks the posts against each other' },
  ],
}

// args: { repo, work, posts: [{ n, slug, note? }], postsDir?, skill?, context?, models?, dryRun? }
const A = args || {}
const need = (k) => {
  if (A[k] === undefined || A[k] === null) throw new Error(`series-desk-audit: args.${k} is required`)
  return A[k]
}
const REPO = need('repo')
const WORK = need('work')
const POSTS = need('posts')
const DIR = A.postsDir || 'src/content/blog'
const SKILL = A.skill || `${REPO}/.claude/skills/series-desk`
const CONTEXT = A.context || `${WORK}/context.md`
const BRIEF = `${SKILL}/briefs/audit.md`
const OPENINGS_BRIEF = `${SKILL}/briefs/openings.md`
// args.models picks a model per step, keyed by the word before the colon in an agent's label.
// A step that is not named runs on the session's model.
const STEPS = ['audit', 'continuity', 'openings', 'write', 'review', 'judge', 'polish', 'recheck']
const MODELS = A.models || {}
for (const k of Object.keys(MODELS)) {
  if (!STEPS.includes(k)) throw new Error(`series-desk-audit: args.models.${k} is not a step (${STEPS.join(', ')})`)
  if (typeof MODELS[k] !== 'string' || !MODELS[k]) throw new Error(`series-desk-audit: args.models.${k} must be a model name`)
}
const run = (prompt, opts) => {
  const model = MODELS[opts.label.split(':')[0]]
  if (A.dryRun) return Promise.resolve({ dryRun: true, label: opts.label, model: model || 'session', prompt })
  return agent(prompt, model ? { ...opts, model } : opts)
}

const FINDINGS = {
  type: 'object',
  properties: {
    slug: { type: 'string' },
    verdict: { type: 'string', description: 'Three or four sentences: how good is this post now, and what one change would improve it most.' },
    versions_checked: { type: 'array', items: { type: 'string' } },
    solid: { type: 'array', items: { type: 'string' }, description: 'Claims or sections checked against source and found correct. Short.' },
    errors: {
      type: 'array',
      description: 'Statements that are wrong, stale, or not supported by the source.',
      items: {
        type: 'object',
        properties: {
          quote: { type: 'string', description: 'The exact sentence or phrase in the post.' },
          problem: { type: 'string' },
          evidence: { type: 'string', description: 'File path and line at a version, or URL, plus what it says.' },
          fix: { type: 'string', description: 'The corrected statement.' },
          severity: { type: 'string', enum: ['high', 'medium', 'low'] },
        },
        required: ['quote', 'problem', 'evidence', 'fix', 'severity'],
      },
    },
    depth: {
      type: 'array',
      description: 'Where the post should go deeper. Each one researched: the auditor read the source and states the mechanism.',
      items: {
        type: 'object',
        properties: {
          where: { type: 'string', description: 'Section heading it belongs in, or "new section after <heading>".' },
          gap: { type: 'string', description: 'What a reader at the post\'s level still cannot do or explain after reading.' },
          content: { type: 'string', description: 'The facts to add, stated precisely: identifiers, defaults, strings, order of events.' },
          evidence: { type: 'string' },
          reader: { type: 'string', description: 'Which reader group needs it most.' },
          value: { type: 'string', enum: ['high', 'medium', 'low'] },
          est_words: { type: 'number' },
        },
        required: ['where', 'gap', 'content', 'evidence', 'value'],
      },
    },
    writing: {
      type: 'array',
      description: 'Prose and structure problems.',
      items: {
        type: 'object',
        properties: {
          where: { type: 'string' },
          problem: { type: 'string' },
          fix: { type: 'string' },
          severity: { type: 'string', enum: ['high', 'medium', 'low'] },
        },
        required: ['where', 'problem', 'fix', 'severity'],
      },
    },
    cuts: { type: 'array', items: { type: 'string' }, description: 'Passages that could be cut or shortened to pay for added depth, with the reason.' },
    diagrams: { type: 'array', items: { type: 'string' }, description: 'For each diagram: does it match the text and the source, and is one missing where it would carry the explanation.' },
    cross_post: { type: 'array', items: { type: 'string' }, description: 'Anything that concerns another post in the set.' },
  },
  required: ['slug', 'verdict', 'errors', 'depth', 'writing'],
}

const CONTINUITY = {
  type: 'object',
  properties: {
    contradictions: {
      type: 'array',
      items: {
        type: 'object',
        properties: {
          topic: { type: 'string' },
          statements: { type: 'array', items: { type: 'string' }, description: 'slug: exact quote' },
          which_is_right: { type: 'string', description: 'With evidence if checked, or "unchecked".' },
        },
        required: ['topic', 'statements'],
      },
    },
    duplication: { type: 'array', items: { type: 'string' }, description: 'The same mechanism explained at length in two posts: which post should own it and what the other keeps.' },
    terminology: { type: 'array', items: { type: 'string' }, description: 'One thing under two names, or one name for two things. Name the form to standardise on.' },
    missing_links: { type: 'array', items: { type: 'string' }, description: 'slug -> slug: the sentence where a link to the sibling post is missing.' },
    handoffs: { type: 'array', items: { type: 'string' }, description: 'Read in order: where the story from one post to the next breaks, repeats, or assumes something no earlier post said.' },
    overview_gaps: { type: 'array', items: { type: 'string' }, description: 'Things a later post establishes that the first post states differently or leaves out.' },
    structure: { type: 'array', items: { type: 'string' }, description: 'Differences in shape between the posts that a reader would notice.' },
  },
  required: ['contradictions', 'duplication', 'terminology', 'handoffs'],
}

const list = POSTS.map((p) => `${p.n}. ${p.slug}`).join('\n')

const auditPrompt = (p) => `Read ${BRIEF} first and follow it, then the run context at ${CONTEXT}.

Repo root: ${REPO}. Your post: \`${DIR}/${p.slug}.md\` (order ${p.n} in the set). ${p.note || ''}
Put anything you download in \`${WORK}/sources/audit-${p.slug}/\`.

Do these four jobs on it, in this order.

1. TECHNICAL REVIEWER. Read the post line by line. List every checkable statement: identifiers, flags and
their defaults, field names, versions, quoted strings (log lines, event reasons, error messages), metric
and condition names, timeouts, orderings ("X happens before Y"), ownership statements. Check them against
the evidence the run context allows, at the versions the post names. Be exhaustive on quoted strings,
defaults and orderings: those are where posts like this go wrong. Report each one that is wrong, stale or
unsupported as an error with the exact quote, the evidence and the corrected statement. Open each image
the post uses (an SVG's source is text) and check its labels the same way.

2. DEPTH EDITOR. Decide where a reader at this post's level is left short. Typical gaps: a failure mode
named without how to recognise it; a mechanism described from outside without the function, loop or
object that does it; a default given without what happens at the limit; an interface listed without what
an implementer must get right; a "depends on" statement without the exact field or call. For each gap you
propose, do the research now: read the source and write the facts to add, precisely, with evidence. Do
not propose depth you have not read the source for. Rank by value to the reader. Aim for the five to ten
additions that would most change what a reader can do after reading.

3. READER PANEL. Read it once as each reader group the run context names. For each, ask: what would this
reader try to do next, and does the post let them? Fold what you find into depth or writing findings and
name the reader.

4. LINE EDITOR. Find prose and structure problems that make the post harder to follow: a paragraph that
states facts in an order that hides the cause, a section that should come earlier, a term used before it
is defined, a code block or diagram the text does not explain, a missing transition. Give the fix.

Also list what could be cut to pay for the added depth, and anything you noticed about other posts.
Return the structured result with slug "${p.slug}". Do not edit anything in the repo.`

const continuityPrompt = `Read ${BRIEF} first and follow it, then the run context at ${CONTEXT}.

You are the CONTINUITY READER. Repo root: ${REPO}. Read these posts in full, in order, from \`${DIR}/<slug>.md\`:
${list}

You are not checking facts against source (other auditors do that per post). You are checking the posts
against each other and as one story read end to end.

Find:
- Contradictions: the same fact stated two ways in two posts (a default, a quoted string, a name, which
  component does what, a version, an ownership statement). Quote both. If a quick look at the sources the
  run context lists settles which is right, say so with the evidence.
- Duplication: a mechanism explained at length in two posts. Say which post should own it.
- Terminology: one thing with two names or two capitalisations, or one name for two things. Name the form
  to standardise on and where each post departs.
- Missing links: a sentence that mentions a sibling post's subject without linking it.
- Handoffs: reading in order, where the story breaks, repeats itself, or relies on something no earlier
  post said. Say whether each post's opening makes sense to someone arriving from the previous post, and
  whether its closing sends them on.
- Overview gaps: where the first post's summary of a later post's subject no longer matches that post.
- Structure: differences in shape between the posts that a reader would notice.

Be specific: slug, heading, exact quote. Do not edit anything. Return the structured result.`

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

phase('Audit')
const audits = pipeline(POSTS, (p) => run(auditPrompt(p), { label: `audit:${p.slug}`, phase: 'Audit', schema: FINDINGS }))

phase('Openings')
const openings = run(openingsPrompt, { label: 'openings', phase: 'Openings', schema: OPENINGS })

phase('Continuity')
const continuity = POSTS.length > 1
  ? run(continuityPrompt, { label: 'continuity', phase: 'Continuity', schema: CONTINUITY })
  : Promise.resolve(null)

const [a, o, c] = await Promise.all([audits, openings, continuity])
log(`Audit done for ${a.filter(Boolean).length} of ${POSTS.length} posts`)
return { audits: a, openings: o, continuity: c }
