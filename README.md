# GenX Thread backend

Node 24, TypeScript and PostgreSQL 17. Phase 1 provides HTTP health checks, configuration, request logging, a bounded PostgreSQL pool and migration tooling. The proposed commerce commands are in [Phase 0](contracts/README.md).

## Local setup

Use a PostgreSQL role that owns two fresh databases named genx and genx_test. For a disposable local instance with Docker and a free loopback port, the following commands create both.

```sh
docker run --name genx-local -d -p 127.0.0.1:5432:5432 -e POSTGRES_USER=genx -e POSTGRES_PASSWORD=local_demo -e POSTGRES_DB=genx postgres:17
docker exec genx-local pg_isready -U genx -d genx
docker exec genx-local createdb -U genx genx_test
```

Wait for PostgreSQL to accept connections before running createdb. Copy .env.example to .env for the first local run. Replace example credentials for an existing database. Use a PostgreSQL URL with an explicit host and database name, without query options or fragments. Bind to loopback by default. Use a trusted local database connection for this development setup.

```sh
npm ci
npm run build
npm run migrate -- up
npm start
```

Use npm run dev for watch mode. GET /health/live returns 200 while the HTTP process is running. GET /health/ready returns 200 after the schema is applied and 503 when PostgreSQL or the baseline schema is unavailable. Both support HEAD. Each response includes X-Request-Id. JSON logs include the route label, duration, status and server-generated ID. SIGINT and SIGTERM close the listener and database pool.

## Migrations and tests

Run migrations from the project root. Version 1 creates the genx schema. public.genx_migrations tracks SQL checksums and application time. Add ordered versions to src/migrations.ts. Migrations run under a transaction-scoped advisory lock. Use npm run migrate -- down to undo one version on a disposable development database. The baseline rollback requires an empty genx schema and leaves the ledger for replay.

Run npm test for configuration and HTTP checks. For npm run check export TEST_DATABASE_URL in the shell first, pointing to an isolated genx_test database. The database suite creates and removes its own schema and ledger and checks failed migrations, concurrent replay and rollback. Run one suite per test database. A failed run may require a fresh test database.

```sh
export TEST_DATABASE_URL=postgresql://genx:local_demo@127.0.0.1:5432/genx_test
npm run check
python3 contracts/verify.py
python3 -B -m unittest discover -s contracts
```

The Python checks require PyYAML and jsonschema. CI runs these checks for main pushes and pull requests. The frontend source comparison in contracts/inventory.py requires a separate frontend checkout.
