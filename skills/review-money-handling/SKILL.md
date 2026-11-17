---
name: review-money-handling
description: Review code that computes, stores or formats money, prices, totals, taxes, discounts or points.
---

# Reviewing money handling

## When to apply
The change touches prices, totals, taxes, discounts, currencies, loyalty points or anything summed and shown to users.

## What to check
1. **Representation.** Find the project's rule (ADR, `lib/money`, type names). If money is integer minor units (cents), flag floats, `parseFloat`, `toFixed` maths, or division without explicit rounding.
2. **Rounding.** Where does rounding happen, and is it the same place as the rest of the code? Taxes and discounts applied in a different order give different totals.
3. **Currency.** Hard-coded currency codes or symbols when config or a helper provides them. Check for an existing formatter before accepting a new one.
4. **Duplicated helpers.** A new `formatPrice`/`toCents` next to an existing one is a concept finding; cite the existing helper.
5. **Overflow and negatives.** Discounts larger than the price, negative quantities, point balances below zero.

## How to phrase findings
- "Totals here use floating-point euros, but ADR-0002 (docs/adr/0002-money-as-integer-cents.md:5) says integer cents. Is this intentional?"
- "`formatPrice` duplicates `formatMoney` in src/lib/money.ts:3 and hard-codes EUR while `config.currency` exists."

## Not findings
- Display formatting choices that match the existing formatter.
