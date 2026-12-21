# Orders service

A small service behind the shop's order pages. Handlers in `src/orders/routes.ts` call
`OrderService`, which calls `OrderRepository`. All data access goes through repositories
(see `docs/adr/0001-repositories.md`).
