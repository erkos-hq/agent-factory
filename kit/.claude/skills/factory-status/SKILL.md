---
name: factory-status
description: Show where every card is on the factory board and what is waiting for the user. Use when the user asks what is going on, what is blocked, or what to do next.
---
Run `node factory/board.mjs list` and answer in this order, skipping what is empty:

1. **Waiting for you**: cards in Approve spec, Approve merge and Rethink, with the link and what to decide.
2. **Stuck**: cards labelled `blocked`, with the decision they need (last comment on the issue).
3. **On the line**: cards in Red, Green, Review and QA, with their round.
4. **Next**: Ready cards. `node factory/line.mjs` starts them.

5. **Refused by the guard**: if `.factory/audit.jsonl` exists, how many lines it has since yesterday, and the ones worth a look.

One line per card.
