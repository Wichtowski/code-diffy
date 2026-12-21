# ADR-0001: Data access goes through repositories

Status: accepted

Services never talk to `db` directly. Every query lives in a repository (`src/*/repository.ts`),
which owns the SQL, uses parameterised queries only, and maps rows to domain types. This keeps
SQL in one place per aggregate and makes services testable with a fake repository.
