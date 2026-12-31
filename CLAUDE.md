# Nefolio

A cloud wallet to test EUDI issuers and verifiers with. @docs/architecture.md has the structure and the rules for the code.

Before you finish a change, run what CI runs: `pnpm style:check`, `pnpm types:check` and `pnpm test`. After a change to
`docs/`, also build its website, see "Documentation" in docs/architecture.md. After a change to the web app or to what
it gets from the server, also run `pnpm test:browser`, see docs/testing.md.

A merge to `main` deploys the server: CI publishes the images, and <https://nefolio.eudi-wallet.dev> takes them within about an
hour, see docs/docker.md. So say in the pull request when it changes the database, as that needs a backup before the merge. A
merge doesn't release the Android app and the extension, see docs/android.md. Work on a branch and open a pull request.

## Checks by agents

`.claude/agents/` has four agents that review a change. They only report. Before you open a pull request, run those that fit what
changed, at the same time, and fix what they find or say in the pull request why not:

| Agent             | Run it after a change to                                                                                 |
| ----------------- | -------------------------------------------------------------------------------------------------------- |
| `client-parity`   | The web app, the Android app, the extension, `packages/client`, or the routes of the API                 |
| `docs-check`      | What a user, operator or tester can notice: features, settings, limits, commands, texts                  |
| `security-check`  | `packages/core`, `apps/api`, `packages/monitoring`, the extension, or signing in, confirming and storing |
| `usability-check` | A screen, a text on it or a flow                                                                         |

Without more they check what the branch changes. Ask one for "everything" to check the whole repository. Check a finding in the
code before you act on it, and don't fix what was there before in the same pull request, unless it is small.

## Working in parallel

Tasks that change code at the same time each get their own git worktree, in `.claude/worktrees/`. Give subagents that edit
files in parallel `isolation: "worktree"`, and split the work so that they don't change the same files.

- **Setup**: if `node_modules` is missing, run `pnpm setup:worktree`. It installs the dependencies and copies
  `apps/api/.env`. Sessions do this by themselves, subagents have to run it.
- **Ports**: `pnpm dev` picks free ports and prints them. Read them from its output, and don't assume 5173, 3000 or 3100.
  `pnpm test:browser` has its own, and doesn't need `pnpm dev`.
- **Database**: each worktree has its own `apps/api/wallet.db`, which starts empty.
- **Sign-in**: cookies on `localhost` don't depend on the port, so signing in to one worktree signs you out of another in the
  same browser. Use separate browser profiles.
- **Migrations**: only one task at a time runs `db:generate`, as two branches would both create the next number. If it
  happened, take the migrations of `main`, delete your own and generate it again.
- **Dependencies**: change `pnpm-workspace.yaml` and `pnpm-lock.yaml` in one task only. After a conflict in the lockfile, run
  `pnpm install` instead of merging it by hand.
