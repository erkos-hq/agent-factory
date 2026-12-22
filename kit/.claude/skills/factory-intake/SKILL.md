---
name: factory-intake
description: Turn an idea, bug report or feedback into cards on the factory board.
argument-hint: <idea or bug>
disable-model-invocation: true
---
Turn this into cards: $ARGUMENTS

1. Run `node factory/board.mjs list`.
2. Start the `product-manager` agent. Give it the idea in the user's words, what the user has added in this conversation, and the board.
3. Show the user the drafts and the open questions. Settle the questions with them. Change the drafts until they agree.
4. For each card the user accepts, write the body to `.factory/cards/<slug>.md` and run
   `node factory/board.mjs add --title "<title>" --body-file .factory/cards/<slug>.md` (add `--express` for the express route).
5. Tell the user the next step for each card:
   - `full`: `claude --worktree card-<n>`, then `/factory-spec <n>`.
   - `express`: read the card on GitHub and drag it to Ready. That is the approval.
