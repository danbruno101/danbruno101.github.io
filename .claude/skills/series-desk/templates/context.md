# Run context: <name of the set>

The desk fills this in before the first workflow starts. Every agent reads it.

## Posts

In reading order. `n` is the order number the workflows use.

| n | slug | level | word limit | note |
|---|------|-------|------------|------|
| 0 | `<slug>` | <e.g. overview, 200-300> | <e.g. 3,200> | <what is special about this post> |
| 1 | `<slug>` | <e.g. 400> | <e.g. 4,200> | |

Posts are `src/content/blog/<slug>.md`. Images are in `src/content/blog/images/`.

## Readers

Hardest to satisfy first. Say what each one does with a post.

1. <who> (<what they do with it>)
2. <who> (<what they do with it>)

What a post at each level owes them: <e.g. 400 level means mechanisms, real identifiers, defaults
with values, failure modes>.

## Evidence

What counts as a source for these posts: <e.g. upstream source at the release tag each post names,
the project's docs at that tag, kubernetes.io>.
What does not: memory, blog posts, forum answers.
Was anything run or measured for these posts: <no, and every post says so | yes: what, where>.

Already on disk (read, never execute):

- `<work>/sources/<dir>/` (<what, at which version>)

To fetch more: <e.g. plain `curl -sL` to proxy.golang.org, raw.githubusercontent.com,
codeload.github.com, kubernetes.io. No `gh`, no `git clone`.>

## This run

- Mode: <audit | full | refresh | idea>
- Base git ref (the "before"): `<ref>`
- Date to stamp in `updatedDate` and in version paragraphs: <YYYY-MM-DD>
- Text the owner worded, not to be rewritten: <e.g. the first post's intro>
- Lint errors to leave alone: <e.g. one `narration` error on the first post's opening line>
- For idea or refresh mode, the brief from the owner: <the idea, or the release to refresh against>
