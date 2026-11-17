---
name: review-test-quality
description: Review whether tests in the change cover the new behaviour, follow the repo's testing conventions and would catch regressions.
---

# Reviewing test quality

## When to apply
The change adds behaviour, fixes a bug, or adds/changes test files.

## What to check
1. **Coverage of the new behaviour.** For each new branch or rule in the diff, is there a test that would fail if it broke? Name the untested branch with file:line.
2. **Bug fixes without a regression test.**
3. **Conventions.** Find how sibling tests are written (location, helpers, fixtures). New tests that ignore an existing helper or mock the unit under test are worth a question.
4. **Assertions on mocks instead of behaviour**, snapshot-only tests of logic, tests with no assertions.
5. **Flakiness.** Real time, randomness, network or order dependence.

## How to phrase findings
- "The new discount cap (src/services/discounts.ts:30) has no test; the existing pattern is in test/services/orders.test.ts. Should one be added?"

## Not findings
- Asking for tests of trivial getters or code the change did not touch.
- Clean refactors whose existing tests still cover the behaviour.
