export const meta = {
  name: 'series-desk-evaluate',
  description: 'Series desk, phase 3: blind before and after evaluation. One judge per post compares two unlabelled versions and verifies sampled claims against source; one judge compares the two full sets. Read-only.',
  whenToUse: 'Started by the series-desk skill after `desk.py prepare-eval` has built the blind copies. Needs args: repo, work, posts.',
  phases: [
    { title: 'Judge posts', detail: 'one blind A/B judge per post, with claim verification' },
    { title: 'Judge series', detail: 'one blind X/Y judge for the whole set read end to end' },
  ],
}

// args: { repo, work, posts: [{ n, slug, note? }], evalDir?, skill?, context?, claims?, models?, dryRun? }
const A = args || {}
const need = (k) => {
  if (A[k] === undefined || A[k] === null) throw new Error(`series-desk-evaluate: args.${k} is required`)
  return A[k]
}
const REPO = need('repo')
const WORK = need('work')
const POSTS = need('posts')
const SKILL = A.skill || `${REPO}/.claude/skills/series-desk`
const CONTEXT = A.context || `${WORK}/context.md`
const EVAL = A.evalDir || `${WORK}/eval`
const N = A.claims || 8
const BRIEF = `${SKILL}/briefs/evaluate.md`
// args.models picks a model per step, keyed by the word before the colon in an agent's label.
// A step that is not named runs on the session's model.
const STEPS = ['audit', 'continuity', 'openings', 'write', 'review', 'judge', 'polish', 'recheck']
const MODELS = A.models || {}
for (const k of Object.keys(MODELS)) {
  if (!STEPS.includes(k)) throw new Error(`series-desk-evaluate: args.models.${k} is not a step (${STEPS.join(', ')})`)
  if (typeof MODELS[k] !== 'string' || !MODELS[k]) throw new Error(`series-desk-evaluate: args.models.${k} must be a model name`)
}
const run = (prompt, opts) => {
  const model = MODELS[opts.label.split(':')[0]]
  if (A.dryRun) return Promise.resolve({ dryRun: true, label: opts.label, model: model || 'session', prompt })
  return agent(prompt, model ? { ...opts, model } : opts)
}

const SCORE = {
  type: 'object',
  properties: {
    accuracy: { type: 'integer' }, depth: { type: 'integer' }, clarity: { type: 'integer' },
    structure: { type: 'integer' }, troubleshooting: { type: 'integer' }, diagrams_and_code: { type: 'integer' },
    readers: { type: 'integer', description: 'Usefulness to the reader groups the run context names, taken together.' },
    overall: { type: 'integer' },
  },
  required: ['accuracy', 'depth', 'clarity', 'structure', 'troubleshooting', 'diagrams_and_code', 'readers', 'overall'],
}

const POST_SCHEMA = {
  type: 'object',
  properties: {
    slug: { type: 'string' },
    scores_A: SCORE,
    scores_B: SCORE,
    readers_A: { type: 'string', description: 'One line per reader group: what version A does and does not give them.' },
    readers_B: { type: 'string' },
    better: { type: 'string', enum: ['A', 'B', 'tie'] },
    margin: { type: 'string', enum: ['none', 'slight', 'clear', 'large'] },
    why: { type: 'string' },
    claims: {
      type: 'array',
      items: {
        type: 'object',
        properties: {
          version: { type: 'string', enum: ['A', 'B'] },
          claim: { type: 'string' },
          verdict: { type: 'string', enum: ['holds', 'wrong', 'imprecise', 'unverifiable'] },
          evidence: { type: 'string' },
        },
        required: ['version', 'claim', 'verdict', 'evidence'],
      },
    },
    valuable_only_in_A: { type: 'array', items: { type: 'string' } },
    valuable_only_in_B: { type: 'array', items: { type: 'string' } },
    weaker_in_A: { type: 'array', items: { type: 'string' } },
    weaker_in_B: { type: 'array', items: { type: 'string' } },
    length_A: { type: 'string' },
    length_B: { type: 'string' },
    fixes_for_better_version: { type: 'array', items: { type: 'string' } },
  },
  required: ['slug', 'scores_A', 'scores_B', 'better', 'margin', 'why', 'claims', 'valuable_only_in_A', 'valuable_only_in_B', 'weaker_in_A', 'weaker_in_B', 'length_A', 'length_B', 'fixes_for_better_version'],
}

const SERIES_SCORE = {
  type: 'object',
  properties: {
    story_end_to_end: { type: 'integer' }, consistency: { type: 'integer' }, duplication: { type: 'integer' },
    handoffs_and_links: { type: 'integer' }, terminology: { type: 'integer' }, first_post_as_entry: { type: 'integer' },
    reader_paths: { type: 'integer' }, overall: { type: 'integer' },
  },
  required: ['story_end_to_end', 'consistency', 'duplication', 'handoffs_and_links', 'terminology', 'first_post_as_entry', 'reader_paths', 'overall'],
}

const SERIES_SCHEMA = {
  type: 'object',
  properties: {
    scores_X: SERIES_SCORE,
    scores_Y: SERIES_SCORE,
    better: { type: 'string', enum: ['X', 'Y', 'tie'] },
    margin: { type: 'string', enum: ['none', 'slight', 'clear', 'large'] },
    why: { type: 'string' },
    contradictions_X: { type: 'array', items: { type: 'string' } },
    contradictions_Y: { type: 'array', items: { type: 'string' } },
    duplication_X: { type: 'array', items: { type: 'string' } },
    duplication_Y: { type: 'array', items: { type: 'string' } },
    better_in_X: { type: 'array', items: { type: 'string' } },
    better_in_Y: { type: 'array', items: { type: 'string' } },
    fixes_for_better_set: { type: 'array', items: { type: 'string' } },
  },
  required: ['scores_X', 'scores_Y', 'better', 'margin', 'why', 'contradictions_X', 'contradictions_Y', 'duplication_X', 'duplication_Y', 'better_in_X', 'better_in_Y', 'fixes_for_better_set'],
}

const postPrompt = (p) => `Read the brief at ${BRIEF} first and follow it exactly, then the run context at ${CONTEXT}.

Your post: \`${p.slug}\` (order ${p.n} in the set). ${p.note || ''}
The two versions are \`${EVAL}/${p.n}-${p.slug}/A.md\` and \`${EVAL}/${p.n}-${p.slug}/B.md\`, with their
diagrams in \`A-images/\` and \`B-images/\` beside them (each .svg has a rendered .png). Read only that
directory, the sources the run context lists, and your own download directory
\`${WORK}/sources/judge-${p.slug}/\`.

Do this:
1. Read A and B in full and look at every diagram of both.
2. Pick ${N} claims from A and ${N} from B to verify. Choose claims that the OTHER version does not make,
   or states differently, and that a reader would act on: a default value, a flag, an exact quoted string,
   a field name, who does what, the order of steps, a version boundary. Where the two versions disagree
   on a fact, that fact must be in your sample, once per version. Verify each against the evidence the
   run context allows. Verdicts: holds, wrong, imprecise (true in spirit but a reader acting on the
   wording would be misled), unverifiable (say what you looked for).
3. Score each version from 1 to 10 on: accuracy (from step 2 plus anything else you checked), depth,
   clarity (can each sentence be read once and understood), structure (order, section shape, how fast a
   reader finds what they need), troubleshooting (can a reader with a broken system get from symptom to
   cause), diagrams_and_code (do they carry information the prose cannot, are they correct), readers
   (usefulness to the reader groups, taken together), then overall. In readers_A and readers_B give one
   line per reader group.
4. Decide which version is better and by what margin, and explain why in at most 150 words.
5. List what is valuable and present in only one version, and specific passages where one version is
   weaker than the other: name the section and quote a few words.
6. For each version, one or two sentences on length: does it earn it, and what would you cut.
7. fixes_for_better_version: up to 8 concrete fixes the better version still needs, most important
   first. Each names the section, quotes the words to change, says what to change them to, and gives the
   evidence if it is a fact.

Return the structured result with slug "${p.slug}".`

const seriesPrompt = `Read the brief at ${BRIEF} first and follow it exactly, then the run context at ${CONTEXT}.

You judge the set as a whole, not one post. Two complete sets of the ${POSTS.length} posts are in
\`${EVAL}/series-X/\` and \`${EVAL}/series-Y/\` (files are numbered in reading order). Read only those two
directories. Images are not included: judge the text. You do not verify facts against source; other
judges do that. Your subject is how the posts work together.

Do this:
1. Read set X in order, then set Y in order. Read every post in full.
2. For each set, look for: statements in one post that contradict another post in the same set (quote
   both, with file numbers); the same explanation given at length in two posts; a post that promises
   something a sibling does not deliver; a term used with two meanings or one thing under two names;
   whether the first post prepares a reader for each later post; whether each post hands the reader to
   the next; whether each reader group can follow a path through the set and come out able to do their job.
3. Score each set from 1 to 10 on: story_end_to_end, consistency (10 = no contradictions found),
   duplication (10 = nothing repeated at length), handoffs_and_links, terminology, first_post_as_entry,
   reader_paths, overall. Use the whole scale and be hard on both.
4. Decide which set is better and by what margin; explain in at most 200 words.
5. List the contradictions and the duplications you found in each set, what is better in X than in Y and
   the reverse, and up to 10 concrete fixes the better set still needs, most important first, each naming
   the file number, the section and the words.

Return the structured result.`

phase('Judge posts')
const jobs = POSTS.map((p) => () => run(postPrompt(p), { label: `judge:${p.n}-${p.slug}`, phase: 'Judge posts', schema: POST_SCHEMA }))
if (POSTS.length > 1) jobs.push(() => run(seriesPrompt, { label: 'judge:series', phase: 'Judge series', schema: SERIES_SCHEMA }))
const judged = await parallel(jobs)

const posts = judged.slice(0, POSTS.length).map((r, i) => r || { slug: POSTS[i].slug, failed: true })
const series = POSTS.length > 1 ? (judged[POSTS.length] || { failed: true }) : null
log(`Judges done: ${posts.filter((x) => !x.failed).length} of ${POSTS.length} posts`)
return { posts, series }
