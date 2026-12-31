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

## Company and branch authentication

Apply migrations through version 2 before starting. For a new company, run `npm run provision < private-company.json` after building. Supply a private document via standard input from outside the checkout. Replace the password placeholder with a unique operator-generated password of 12–256 characters. Provisioning creates all records in a single transaction and rejects duplicate companies. Store credentials separately and remove the temporary input after use.

```json
{
  "company": "HMTP",
  "name": "Sample company",
  "branches": [{"id":"HQ","name":"Head office"},{"id":"B1","name":"Depot"}],
  "accounts": [
    {"username":"staff-one","password":"<replace before use>","role":"Sales","name":"Sales desk","branches":["HQ","B1"]}
  ]
}
```

Use lowercase local usernames. The login form accepts staff-one.HMTP and resolves the suffix case-insensitively. The bare customer login uses STORE_COMPANY (default HMTP). A named customer can use a distinct account with a company suffix. Assign each identity at least one branch. The session selects HQ when available, otherwise the first active permitted ID in ascending order.

| Method and path | Input | Success |
| --- | --- | --- |
| POST /api/v1/auth/login | username, password | 201 token, expiresAt, branch |
| POST /api/v1/auth/google | idToken | 201 token, expiresAt, branch |
| GET /api/v1/me | Bearer token | 200 user with id, name, company, role and branch |
| GET /api/v1/me/branches | Bearer token | 200 items and current branch |
| PUT /api/v1/me/branch | Bearer token and branch | 200 selected branch for this session |
| POST /api/v1/auth/logout | Bearer token | 200 signedOut |

Send JSON for login and branch selection. Use the Authorization header with Bearer and the opaque token for session calls. Keep tokens in memory and use HTTPS for remote access. Sessions expire after eight hours. Logout revokes the current token. Disabling a company, branch or user revokes affected sessions. Removing a branch membership revokes sessions scoped to that membership. Clear private client caches when switching branches or signing out.

Set GOOGLE_CLIENT_ID to the Google web client identifier to enable the optional customer route. The operator must associate googleSub with a Customer account in the configured store using verified provider identity data. For a Google-only customer omit username and password. The live client must send a Google ID token in idToken. The existing frontend demo uses a userinfo access token and needs a separate live sign-in integration.

The server returns code and requestId for errors. Invalid credentials and expired sessions return 401. Unavailable branch choices return 403. Login throttling uses 20 attempts per minute per socket peer per process. Account for the shared peer address behind a reverse proxy. The v2 down migration drops all identity tables and sessions. Use only on disposable data or after a verified backup.
