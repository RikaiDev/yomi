# pstack: make a repeated mistake impossible

Always on. The texts are in `.agents/reference/pstack/`, copied unchanged
from upstream (see `SOURCE.md` there).

## When the operator corrects you

Fix the mistake, then raise the rule to the highest level that works
(`.agents/reference/pstack/correct.md`):

1. Change the structure so the wrong thing cannot be written.
2. Add a type, or a check that names the file or function to use instead.
3. Add a proof of the behaviour.
4. Write text, only for a judgment call.

A check is shown failing on the real past mistake before it counts. A rule
that already exists with no enforcer and is broken again is raised a level in
the same change. A rule without an enforcer is expected to be broken again:
say `none`, never imply it is checked.

## Which wins

Yomi rules win over these texts wherever they differ.

- `.agents/rules/one-thing-one-owner.md` wins for cross-boundary facts,
  duplicate readers, and alternate entrypoints.
- Tests are kept when they prove a behaviour or a guard's ability to fail;
  do not add scaffolding or fixture files that the request did not need.
- Never use `git worktree` in this repository; deliver in the primary
  checkout.
- Never bypass hooks with `--no-verify`; make the gate pass by fixing the
  work.

## Rule table

`guard:` is a rule id enforced by `scripts/guards/check-one-owner.mjs`
(`npm run guard:one-owner`); `none` means no automated enforcer exists yet.

| Principle | Yomi owner | Enforced by |
|---|---|---|
| [fix root causes](../reference/pstack/principle-fix-root-causes.md) | `AGENTS.md` verification | guard: review of changed owner before merge |
| [encode lessons in structure](../reference/pstack/principle-encode-lessons-in-structure.md) | `.agents/rules/one-thing-one-owner.md` | guard:`one-owner`; guard:`bridge-entrypoint` |
| [prove it works](../reference/pstack/principle-prove-it-works.md) | `AGENTS.md` verification | `bun run test`, `guard:one-owner` |
| installed runtime: brew or npm -g, never a workaround | `.agents/rules/installed-runtime.md` | guard:`installed-runtime`; `scripts/guards/check-one-owner.test.mjs` |
| [type system discipline](../reference/pstack/principle-type-system-discipline.md) | TypeScript strict build | `npm run typecheck` |
| [model the domain](../reference/pstack/principle-model-the-domain.md) | `src/line/core/constants.ts` | guard:`media-kind-map`, guard:`message-helper` |
| [subtract before you add](../reference/pstack/principle-subtract-before-you-add.md) | one-thing-one-owner rule | guard:`one-owner` |
| [test behavior](../reference/pstack/principle-test-behavior-not-implementation.md) | test files beside the owner | `bun run test` |
| [separate shared state](../reference/pstack/principle-separate-before-serializing-shared-state.md) | daemon / capture lock | guard:`data-dir`, guard:`revision-store` |
| [attack the premise](../reference/pstack/principle-attack-the-premise.md) | debug workflow | none |
| [boundary discipline](../reference/pstack/principle-boundary-discipline.md) | module ownership in one-thing-one-owner | none |
| [build the lever](../reference/pstack/principle-build-the-lever.md) | `scripts/release.mjs` (release + Homebrew tap sync) | guard:`release-owner`; `scripts/release.test.mjs` |
| [exhaust the design space](../reference/pstack/principle-exhaust-the-design-space.md) | design review | none |
| [experience first](../reference/pstack/principle-experience-first.md) | desktop / MCP surface | none |
| [explain the number](../reference/pstack/principle-explain-the-number.md) | benchmark evidence in the change | none |
| [foundational thinking](../reference/pstack/principle-foundational-thinking.md) | architecture review | none |
| [guard the context window](../reference/pstack/principle-guard-the-context-window.md) | agent workflow | none |
| [laziness protocol](../reference/pstack/principle-laziness-protocol.md) | agent workflow | none |
| [make operations idempotent](../reference/pstack/principle-make-operations-idempotent.md) | capture / send paths | none |
| [migrate callers then delete](../reference/pstack/principle-migrate-callers-then-delete-legacy-apis.md) | one-thing-one-owner rule | guard:`sync-checkpoint`, guard:`message-box-query` |
| [minimize reader load](../reference/pstack/principle-minimize-reader-load.md) | owner modules | none |
| [never block on the human](../reference/pstack/principle-never-block-on-the-human.md) | agent workflow | none |
| [outcome oriented execution](../reference/pstack/principle-outcome-oriented-execution.md) | agent workflow | none |
| [redesign from first principles](../reference/pstack/principle-redesign-from-first-principles.md) | architecture review | none |
| [sequence verifiable units](../reference/pstack/principle-sequence-verifiable-units.md) | agent workflow | none |
