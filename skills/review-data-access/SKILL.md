---
name: review-data-access
description: Review how changed code reads and writes data — layering, repositories, transactions, concurrency and N+1 access.
---

# Reviewing data access

## When to apply
The change reads or writes persistent state: database calls, repositories, in-memory stores, caches, queues.

## What to check
1. **Layering.** Find how existing code reaches storage (`grep` for the repository/DAO pattern, read an ADR if there is one). Flag new code that talks to storage directly when the rest of the codebase goes through a repository or service layer. Cite the convention (file:line of a sibling that does it right).
2. **Duplication of lookups.** Does a new repository or query duplicate an existing one? Search for the entity name in `repositories/` or equivalent before claiming.
3. **Read-modify-write.** A value read, changed in memory, then saved, without a lock/transaction/atomic update, races under concurrency. Check whether the codebase has a helper for this (`withLock`, `transaction`, `UPDATE … SET x = x + 1`) and point to it.
4. **Missing awaits / unhandled results** on async storage calls.
5. **N+1 access**: queries inside loops over results.
6. **Nullability**: lookups that can return nothing, used without a check.

## How to phrase findings
- Concept-level: a question citing the convention. "The other services go through `OrderRepository` (src/services/orders.ts:12). Is reading `db.orders` directly here intentional?"
- Line-level: state the failure. "`repo.save()` is not awaited, so errors are lost and the response may be sent before the write completes."

## Not findings
- Style of query building, naming, or ORM preference when the code follows the existing pattern.
- Hypothetical scale problems without evidence of a loop or hot path.
