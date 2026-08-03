# AGENTS.md

Project harness for a small, testable Coding Agent implementation.

## Startup Workflow

Before writing code:

1. **Confirm working directory** with `pwd`
2. **Read this file** completely
3. **Read `README.md`** for the current architecture and scope
4. **Run `./init.sh`** to verify environment is healthy
5. **Read `feature_list.json`** to see current feature state
6. **Review recent commits** with `git log --oneline -5`

If baseline verification is failing, repair that first before adding new scope.

## Working Rules

- **One feature at a time**: In this repository, each feature is an Action; pick exactly one unfinished Action from `feature_list.json`
- **Coordinated work**: Before delegating or running parallel PlanSteps, follow [`docs/agent-collaboration-standard.md`](docs/agent-collaboration-standard.md)
- **Verification required**: Don't claim done without running verification commands
- **Update artifacts**: Before ending session, update `progress.md` and `feature_list.json`
- **Stay in scope**: Don't modify files unrelated to the current feature
- **Leave clean state**: Next session must be able to run `./init.sh` immediately
- **Keep the core explicit**: Do not add an Agent framework that hides the model/tool loop
- **Keep tests deterministic**: Unit tests use `FakeModel`; live model calls belong in integration tests
- **Protect secrets**: API keys come from environment variables and must never enter traces or Git

## Required Artifacts

- `feature_list.json` — Feature state tracker (source of truth)
- `progress.md` — Session continuity log
- `init.sh` — Standard startup and verification path
- `session-handoff.md` — Restart instructions and the next review boundary

## Definition of Done

A feature is done only when ALL of the following are true:

- [ ] Target behavior is implemented
- [ ] Required verification actually ran (tests / lint / type-check)
- [ ] Evidence recorded in `feature_list.json` or `progress.md`
- [ ] Repository remains restartable from standard startup path

## End of Session

Before ending a session:

1. Update `progress.md` with current state
2. Update `feature_list.json` with new feature status
3. Record any unresolved risks or blockers
4. Leave changes reviewable at the current Action boundary
5. Commit only when the user asks or approves the reviewed Action
6. Leave repo clean enough for next session to run `./init.sh` immediately

## Verification Commands

```bash
# Full verification (recommended)
./init.sh
```

Required checks:
- `npm run check`
- `npm test`
- `npm run demo`

## Escalation

If you encounter:
- **Architecture decisions**: Consult project architecture docs if present, otherwise ask user
- **Unclear requirements**: Check product/requirements docs if present, otherwise ask user
- **Repeated test failures**: Update progress, flag for human review
- **Scope ambiguity**: Re-read `feature_list.json` for definition of done
- **Unknown live API provider**: Keep the provider-neutral adapter boundary; do not guess credentials or endpoints
- **Multi-agent ownership conflict**: Stop writes and resolve ownership through the collaboration standard before continuing
