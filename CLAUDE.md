# Dhyana

## Commits
- Use Conventional Commits: `type(scope): what changed`, lowercase, imperative,
  no full stop, under 72 characters.
- Types: feat, fix, perf, refactor, test, docs, build, chore.
- Scopes: blink, cef, tabs, privacy, media, autofill, a11y, devices, ui, zen, build.
- Add a body only when the reason isn't clear from the change.
- No `Co-Authored-By` or other attribution lines.
- WIP and merge commits are fine on a feature branch, but not on `dev`: a feature
  lands there as one commit, or a few that each stand alone.

## Zen updates
- Each Zen release lands as one commit with one parent:
  `chore(zen): update to <release>`. Never merge Zen's history in, and never
  follow its unreleased commits.
- Use the updater, not a plain `git merge --squash`: it merges against the last
  Zen commit we took, so conflicts settled earlier don't come back.
- Nothing from this repository is sent to Zen.
