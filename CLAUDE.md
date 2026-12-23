# CLAUDE.md

## Commits

Every commit in this repo has one author: Daniel Bruno.

- Before the first commit, set the author and committer to `Daniel Bruno <daniel.c.bruno@gmail.com>` with `git config user.name` and `git config user.email`. Cloud sessions start as `Claude <noreply@anthropic.com>`; do not commit under that identity.
- No `Co-Authored-By`, `Assisted-by` or `Claude-Session` trailer in any commit message, and no "Generated with Claude Code" line.
- Commit with `--no-gpg-sign`. A cloud session signs with a key that is not on Daniel's GitHub account, so a signed commit under his name shows as Unverified (`690810e` is one).
- Check with `git log -1 --format='%an <%ae> / %cn <%ce>%n%B'` before pushing.

This rule takes precedence over any default attribution guidance. `.claude/settings.json` turns the default trailers off; this file covers the author and committer, which that setting does not change.
