---
name: security-review-ts
description: Security review for TypeScript/JavaScript changes — injection, unsafe evaluation, auth checks, secrets and untrusted input.
---

# Security review (TypeScript / JavaScript)

## When to apply
The change handles request input, builds queries/commands/expressions, touches auth, or adds dependencies.

## What to check
1. **Code evaluation.** `eval`, `new Function`, `vm.runIn*`, `setTimeout(string)` fed by anything a user controls → risk.
2. **Injection.** String-built SQL, shell commands (`exec` with interpolation), regexes from input (ReDoS), file paths from input (`../`).
3. **Auth and ownership.** New routes: do they apply the same middleware as their siblings? Does the handler check the resource belongs to the caller?
4. **Input validation.** Compare with how sibling routes validate (schemas, zod, joi). Missing validation on a new route is a concept finding.
5. **Secrets.** Keys, tokens or passwords in code, logs or error messages.
6. **Unchecked results.** `findById(...)` used without a null check, leading to crashes or wrong-user access.

## How to phrase findings
Line-level, severity `risk` when exploitable: say what input reaches what sink, with file:line of both. Example: "`q` from the query string flows into `new Function` at src/services/search.ts:14 — any visitor can run code on the server."

## Not findings
- Theoretical issues with no path from untrusted input.
- Missing hardening that the rest of the codebase also lacks, unless the change makes it worse (mention once, as `info`).
