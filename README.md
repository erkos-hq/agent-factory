# agent-factory

A software line run by Claude Code agents. You approve the spec and you merge, or let a separate approver take the low-risk pull requests. Agents do the work in between, and code checks that they followed the rules.

**Backlog → Design → `Approve spec` → Ready → Red → Green → Review → QA → `Approve merge` → Done**

A card that runs out of rounds goes to **Rethink**, and comes back as a new spec or as new, smaller cards.

## The idea

Google's [Elephant-Goldfish Model](https://github.com/google/elephant-goldfish-model) (EGM) designs with an agent that knows everything, and reviews with agents that know nothing. EGM stops when the spec is approved. This factory uses the plugin for design, and applies the same rule to the rest of the line:

> Whoever creates something keeps the context. Whoever checks it starts with none.

| Role | What it knows | What it may write | Model |
| :- | :- | :- | :- |
| Product manager | your idea, the board | nothing, it drafts cards | Sonnet |
| Designer (elephant) | your whole conversation | the spec and its scenarios | yours |
| Spec reviewers (goldfish, EGM) | the spec | nothing | yours |
| Architect | the spec, or the history of a failed card | nothing, it plans subtasks | Opus |
| Test engineer | one subtask and the spec | tests | set per subtask |
| Developer | one subtask, the spec and the failing tests | source | set per subtask |
| Code reviewer (goldfish) | the spec and the diff | nothing | Opus |
| Security reviewer (goldfish) | the spec and the diff | nothing | Opus |
| QA verifier (goldfish) | the spec and the running code | nothing | Sonnet |
| Release manager | the commits since the last tag | version and changelog | Sonnet |
| Merge approver (goldfish, off by default) | the spec and the diff | nothing, it can approve low-risk PRs | Opus |

Every role is a subagent with its own context, tools and permissions, and a new one starts for every task. The conductor that starts them is a small session of its own that cannot write code. The designer is the one exception: it has to talk with you, and a subagent cannot.

A role exists only if it needs a different context or a different permission.

## What makes it more than prompts

| Promise | What enforces it |
| :- | :- |
| The developer cannot bend a test | A hook blocks the edit. A second hook compares everything the agent changed, also through the shell. The Green gate compares again. |
| Tests came first and test something | CI puts the old source under the new tests. They must fail. |
| Tests are strong | Mutation testing breaks the changed code. The tests must notice. |
| A review really happened | The hook writes the verdict from the reviewer's own words, tied to the commit. A new commit cancels it. |
| No card skips a step | `board.mjs` refuses a move without evidence for the current commit. |
| A test fails for the right reason | A broken import, an unknown name or an assertion nobody awaits is sent back before the developer starts. |
| No endless loops | The board counts rounds, the gates count attempts, and both stop. |
| Agents cannot relax the rules | The factory's files are protected, and a PR that touches them needs a label from you. |

## Start

You need Node 22+ (26+ for a project made with `--starter`), git, the [GitHub CLI](https://cli.github.com), and Claude Code 2.1.341 or later. On Linux, also `bubblewrap` and `socat` for the sandbox.

```sh
node bin/factory.mjs init ../my-project --starter   # new TypeScript project
node bin/factory.mjs init ../existing-project       # existing repo, nothing is overwritten
```

In the project, commit, push to GitHub, then:

```sh
gh auth refresh -s project        # lets gh manage the board
node factory/setup.mjs            # shows the plan
node factory/setup.mjs --apply    # creates the board and labels
git add factory/board.json && git commit -m "chore: factory board" && git push
node factory/setup.mjs --apply    # locks main and the tags, and creates the release environment
claude                            # accept the trust prompt, then leave
claude plugin install egm@egm     # the elephant and its goldfish
claude plugin install property-based-testing@trailofbits
claude plugin install sharp-edges@trailofbits
```

## Use

| When | Do |
| :- | :- |
| You have an idea | `claude`, then `/factory-intake <idea>` |
| Design a card | `claude --worktree card-12`, then `/factory-spec 12` |
| Approve it | Read the spec, drag the card to **Ready** (the GitHub mobile app works) |
| Build one card | new session: `claude --agent conductor --worktree card-12`, then `/factory-build 12` |
| A card is stuck | It stops in **Rethink** with a cause and a proposal. You decide. |
| Run the line | `node factory/line.mjs` starts a background session for each Ready card, two at a time |
| See what needs you | `/factory-status` |
| Finish | Review and merge the PR |
| Release | `/factory-release`, merge its PR, approve the candidate |

Small fixes take the `express` route: no design document, you approve the acceptance criteria on the card.

## Subtasks and models

After you approve a spec, the architect cuts it into at most eight subtasks. Each names its files, a brief that stands alone, and the cheapest model that can do it safely. A script checks the plan before work starts:

- **Haiku** gets one file, an exact signature or a file to copy from, and nothing sensitive.
- **Sonnet** is the normal case.
- **Opus** gets anything with a named security risk.

A failed try moves the task one model up. Three failed tries send the card to Rethink. The PR shows how many runs each model did.

Inside a card one agent writes at a time, so that they do not break each other's tests. Speed comes from running several cards at once.

## Rounds

A round is one trip through Red, Green, Review and QA. Every step back starts the next one.

| Route | Rounds | Why |
| :- | :- | :- |
| `full` | 3 | One to build, one to fix what the reviewers found, one for what the fix broke. A fourth would repeat them. |
| `express` | 2 | A small card that fails twice was not small. |

Within a round, each gate allows three attempts. After that the architect, who took no part so far, reads the whole history and names the cause: spec, architecture, size, tests or environment. It proposes a new spec, two to five smaller cards, one experiment, or dropping the card. You approve whatever comes out of it. Change the numbers in `factory/config.json`.

## Guardrails

Three layers, from the first to notice to the last to give way:

1. **The guard** (`factory/policy.mjs`) reads every shell command and MCP call before it runs. On the line it refuses. In a session of your own it asks you. It covers:
   - deleting folders, patterns or many files, and throwing away git work
   - rewriting history, force pushes, tags
   - `sudo`, permissions, services, global installs, git and registry configuration
   - changing live systems: Terraform, Kubernetes, Helm, AWS, Azure, Google Cloud (reading and `plan` are fine)
   - `DROP`, `TRUNCATE`, `GRANT`, `DELETE` without a condition
   - reading credentials, sending data out, running downloaded scripts, publishing
2. **The sandbox** limits what a command can do once it runs: write only in the worktree, reach only the npm registry, no access to your keys. The factory's own files are read-only. Claude Code will not start without it.
3. **The pipeline** stops a PR that deletes tests or many files, drops data, switches off a deletion protection or grants wide privileges, until you add the label `risk-accepted`.

Everything the guard refuses is in `.factory/audit.jsonl`. To allow one exact command, add it to `guard.allow` in `factory/config.json`, for example `"terraform test( -\\S+)*"`.

What it is not: a wall. The guard cannot see what a script does once it runs, `gh`, `git push` and `board.mjs` run outside the sandbox because they need your login, and Anthropic says that its sandbox is not a security boundary. For work you would not trust to a new contractor, run the line in a container or a VM.

If the tests of a project need a local server, set `sandbox.network.allowLocalBinding` to `true` (macOS).

## The pipeline

**`factory-gate`**: typecheck, lint, unit tests with coverage, Cucumber scenarios, TDD proof, risk check, mutation testing, release check.
**`security-gate`**: CodeQL, dependency review, Semgrep, npm audit with signatures, gitleaks, zizmor.
**`release`**: see below.
**`approve`**: see "Let an agent approve low-risk pull requests". Off by default.
**`goldfish-review`**: a Claude review inside GitHub, off until you turn it on. Advisory, never required.

What GitHub offers depends on the repo:

| Repo | Branch rules | CodeQL and dependency review |
| :- | :- | :- |
| Public | yes | yes |
| Private, GitHub Free | **no** | no |
| Private, personal Pro | yes | no |
| Private, organization on Team or Enterprise | yes | with GitHub Code Security (paid) |

Without CodeQL the pipeline says so in a warning, and Semgrep still runs. With Code Security, set the repository variable `CODE_SECURITY=true` and run setup with `--code-security`.

## Alerts: the line calls you

You are the slowest station on the line, so it tells you when it waits for you. You need the GitHub app on your phone, signed in as you, with **Settings → Notifications → Direct mentions** switched on. Its **Working Hours** setting keeps it quiet at night.

| You get an alert when | It takes you to | What you do |
| :- | :- | :- |
| a spec is ready | the card | read it, set Status to Ready |
| a PR is ready, with every check green | the PR | review and merge |
| a card ran out of rounds | the card | decide on the architect's proposal |
| an agent has a question | the card | answer it |
| a release candidate is built | the deployment | look at it, approve |

The first four are sent by the factory. The last one comes from GitHub itself, on repos where the release waits for you.

Try it after setup: `node factory/alerts.mjs test <issue>`.

**Other channels.** The GitHub app is enough for most people. To add more:

- **Email**: nothing to build. In GitHub, open Settings → Notifications and tick **Email** under "Participating, @mentions and custom".
- **Slack**: create an app with an incoming webhook for the channel. Secret: `SLACK_WEBHOOK_URL`.
- **Telegram**: talk to `@BotFather`, send `/newbot`, and keep the token. Send your bot any message, then open `https://api.telegram.org/bot<token>/getUpdates` and read `chat.id`. Secrets: `TELEGRAM_BOT_TOKEN`, `TELEGRAM_CHAT_ID`.
- **WhatsApp**: needs a Meta developer app with the WhatsApp product and its own sender number. Create a template named `factory_alert`, category **Utility**, and wait for Meta to approve it: `Agent factory: {{1}} Open it here: {{2}} This is an automatic message.` Meta charges for each message. Secrets: `WHATSAPP_TOKEN` (a permanent token of a system user), `WHATSAPP_PHONE_NUMBER_ID`, `WHATSAPP_TO` (your number with country code, digits only). If the template is not in English, set the variable `WHATSAPP_LANGUAGE`, for example `pt_BR`.

Put the secrets in the environment **alerts** (repository Settings → Environments), not in the repository secrets: any branch can use those. Then set the repository variable `ALERT_CHANNELS`, for example to `telegram` or `slack,telegram`, and run the test again. These channels get one line, with the title of the card or PR, and a link. The rest stays in GitHub. If one of them fails, the run of the `alert` workflow says why, and the GitHub mention still arrives.

**Reminders.** If something waits, you are reminded after 4, 24 and 72 hours, in one message for all cards. You are also told when a card has not moved for 3 hours, because its session may have stopped. When you merge one PR, the others that wait are updated with the new `main`, so that they are green when you open them. All of this happens each time `line.mjs` runs, so let your computer run it every ten minutes (`crontab -e`):

```
*/10 * * * * cd ~/projects/my-project && /bin/zsh -lc 'node factory/line.mjs' >> .factory/line.log 2>&1
```

This also starts Ready cards by itself. Add `--no-start` to get the reminders and start cards by hand. It works while the computer is awake. The alerts themselves do not depend on it.

**Why a workflow sends them.** GitHub does not notify you about things done with your own login, and your agents may use it. So the message is posted by the GitHub Actions bot, and it mentions you. The repository variable `ALERT_USER` says who.

**Keep it flowing.** When three PRs wait for you, the line finishes what it has started and takes no new cards until you merge one. Raise `line.maxWaitingForYou` in `factory/config.json` only if you really review faster than that.

## Let an agent approve low-risk pull requests

What good practice asks for is that nobody approves their own work. It does not ask you to click on every typo. So a second agent, with its own identity, can approve small changes. Three votes decide, and each of them can only say "ask the human":

1. **Rules** (`factory/merge.mjs`). Low risk means all of this: a fix, docs, test, performance or chore change; at most 6 files and 120 lines outside tests; only in `src`, `tests`, `features` or `docs`; no deletes; no change to what an old test expects; nothing that touches logins, permissions, secrets, the network, files, processes or SQL.
2. **The approver agent** reads the diff without knowing who wrote it or why. It can hold back what the rules let through. It cannot wave through what they refused.
3. **GitHub** (`CODEOWNERS`) still requires you for every file outside those folders, even if the first two were fooled.

After that, GitHub waits for all the normal checks before it merges. More brakes: one in five goes to you as a sample, at most five a day, nothing while `main` is red, and the label `human-review` stops it at any time. A release is always yours, so nothing reaches users without you, unless you deploy straight from `main`. If you do, leave this off.

Every PR gets a comment that says who decides, and why. That is useful even while it approves nothing.

**Switch it on in two steps**

1. Set the repository variable `AUTO_APPROVE` to `shadow`, and add the secret `CLAUDE_CODE_OAUTH_TOKEN`. It now says what it would approve, and you decide as before. After a few weeks run `node factory/merge.mjs stats`. It shows how often you disagreed.
2. When there are 20 or more and you agreed with all of them, set it to `on`. For that you need:
   - the agents' own identity (next section), and `node factory/setup.mjs --apply --approvals 1`
   - a second GitHub App for the approver, with contents, pull requests and issues (write) and actions (read), and no access to workflows or administration. Put its client ID in the variable `APPROVER_CLIENT_ID`, and its key in the secret `APPROVER_PRIVATE_KEY` of the environment `approver`. Not in the repository secrets: there, any branch could use it.
   - the login of the first App in the variable `BUILDER_BOT`, for example `my-builder[bot]`

To take features too, add `feat` to `merge.types` in `factory/config.json`, after another round in shadow mode.

**When not to use it.** An approver of the same model family can miss what the author missed. And some frameworks ask for a second person: SLSA Source Level 4 counts only humans as reviewers. For client or regulated work, check their policy first.

## Releases: prepare first, tag last

1. `/factory-release` works out the version from the commits, writes the changelog, reviews everything since the last tag as one change, and opens a PR.
2. You merge it. The pipeline tests everything again with mutation testing on all of the source, builds the package, a list of its parts (SBOM) and checksums, and installs it in an empty folder.
3. It waits. You download the candidate, look at it, and approve. (Public repos, or private ones with Enterprise. Elsewhere, merging the PR is the approval.)
4. Only then does it sign the files, publish to npm if you switched that on, and publish the GitHub release. That last step creates the tag. Nobody can move or delete it afterwards.

Run the `release` workflow by hand for a rehearsal: it does everything except publish. For npm, set up trusted publishing for `release.yml` and the variable `NPM_PUBLISH=true`. No token is stored.

## Skills

Included, pinned to a commit:

| Skill | Used by | For |
| :- | :- | :- |
| [EGM](https://github.com/google/elephant-goldfish-model) (Google) | you and the designer | writing and reviewing the spec |
| [property-based-testing](https://github.com/trailofbits/skills) (Trail of Bits) | test engineer | rules that hold for every input, not only for examples |
| [sharp-edges](https://github.com/trailofbits/skills) (Trail of Bits) | security reviewer | APIs and settings that are easy to misuse |

Worth adding when you need them:

- **[terraform](https://github.com/hashicorp/agent-skills)** (HashiCorp): tests, style and policy, for infrastructure repos.
- **supply-chain-risk-auditor** (Trail of Bits): before a large release, or when a card adds dependencies.
- **agentic-actions-auditor** (Trail of Bits): when you change the workflows that run Claude.

Leave out [superpowers](https://github.com/obra/superpowers) as a whole. It is good, but it brings its own workflow into every session, and that competes with this one.

A skill is text that your agents obey. Read it before you add it, and pin it to a commit.

## Give the agents their own identity

By default agents use your `gh` login. GitHub then cannot tell you from them, so your two approvals rest on hooks that match command text. That stops mistakes. It does not stop a determined or hijacked agent.

To make the approvals real, give the agents a non-human identity: a machine user or a GitHub App with access to contents, pull requests, issues and organization projects, and no admin rights. Start Claude Code with its token in `GH_TOKEN`, then run `node factory/setup.mjs --apply --approvals 1`. Now GitHub itself refuses a merge that nobody else approved, and setup writes a `CODEOWNERS` file that requires you for everything outside the low-risk folders. (Setup defaults to 0 approvals because GitHub does not let you approve a PR that your own login opened.)

An organization works better than a personal account here: fine-grained tokens and Apps cannot reach a personal account's projects.

## Change it

- **Another language**: change `commands` and `paths` in `factory/config.json`, the same commands in `ci.yml`, and the CodeQL languages.
- **Rounds, attempts, subtask limits, slots, required spec sections**: `factory/config.json`.
- **Models per role**: `model` in `.claude/agents/*.md`.
- **What counts as low risk**: `merge` in `factory/config.json`. Run setup again afterwards with `--rewrite-codeowners`, so that `CODEOWNERS` follows.
- **Turn the guard off for a session of your own**: `FACTORY_GUARD=off claude`.
- **EGM version**: pinned to the commit of v0.2.0 in `.claude/settings.json`.

## Tests

`npm test` runs the factory's own tests. They use real git repos and a stand-in for the GitHub CLI.
