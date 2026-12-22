---
name: factory-release
description: Prepare the next release as a pull request, with version, changelog and a last look at everything that changed since the last tag.
disable-model-invocation: true
---
Prepare a release. Nothing is tagged here. The tag is the last step of the pipeline, after the user approves.

1. Check that you are on the base branch, clean and up to date (`git fetch origin`, `git status`). Run `node factory/release.mjs plan`. If there is nothing to release, say so and stop.
2. Run `node factory/board.mjs list`. If a card is in Approve merge, ask the user whether to wait for it.
3. `git switch -c release/v<version>`. Start the `release-manager` agent with the version and the last tag.
4. Look at the release as a whole. Each card was reviewed alone, and cards can be safe apart and unsafe together. Write `git diff <last tag>...HEAD` to `.factory/packets/release.patch`, and start a new `security-reviewer` with that path and this question: what can an attacker do now that they could not do at the last tag? If it finds a blocker or a major problem, stop. That becomes a card, not a change on this branch.
5. Push the branch and open the PR: `gh pr create --title "chore(release): v<version>" --body-file .factory/pr.md`. The body holds the changelog section, what users must do, how to go back, and the reviewer's minor findings.
6. Tell the user what happens next:
   - They merge the PR.
   - The pipeline tests everything again, builds the files, installs them in an empty folder, and waits.
   - They look at the candidate and approve it on GitHub. On a private repo without Enterprise it does not wait: there, merging the PR is the approval.
   - Only then are the files signed and published, and the tag created.
