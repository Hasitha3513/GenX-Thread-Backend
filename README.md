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

Apply migrations through version 3 before starting. For a new company, run `npm run provision < private-company.json` after building. Supply a private document via standard input from outside the checkout. Replace the password placeholder with a unique operator-generated password of 12–256 characters. Provisioning creates all records in a single transaction and rejects duplicate companies. Store credentials separately and remove the temporary input after use.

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

## Permissions, approvals and audit

Apply migration 3 with npm run migrate -- up. This migration adds branch controls, access policies, review records and the audit log. Its down operation removes that history and the policy fields. Use a fresh test database for the integration suite.

All paths below take the current bearer session under /api/v1. The server resolves company, branch and actor from the session. The profile, branch selector and logout remain accessible for session management outside shifts. Each access, approval and audit call reads current branch permissions inside its transaction.

| Method and path | Access and result |
| --- | --- |
| GET /me/access | Current role, effective actions, branch timezone and applicable spending limits |
| GET /access/members | Manager with manageAccess. Current branch staff and policy versions |
| PUT /access/policy | Manager with manageAccess. Replace another member's policy with a matching version |
| PUT /access/limits | Manager with setLimits. Replace the branch limits with a matching version |
| GET /approvals | Latest 100 visible requests, pending first, with canReview |
| POST /approvals/request | Create a pending request with a unique reference per branch and reason |
| POST /approvals/review | Record one independent decision on a pending request |
| GET /audit?before=123 | Manager with audit. Latest 50 events in descending sequence. Pass the last seq to continue |

### Branch policy

Use the account UUID and version returned by the members endpoint. Supply the complete policy for each replacement. Days run from Monday (1) through Sunday (7). Dates are inclusive. Shift end is exclusive. An overnight shift uses the starting weekday. The branch timezone defaults to Asia/Colombo. Clear both times for all hours. A stale version returns 409.

```json
{
  "account": "9b3ae400-a4c8-477e-9048-7fc20671e144",
  "version": 1,
  "readOnly": false,
  "denied": ["Discount"],
  "days": [1,2,3,4,5],
  "from": null,
  "until": null,
  "start": "08:00",
  "end": "17:00",
  "site": null,
  "department": null
}
```

Role grants are an upper bound. Denials remove actions. Read-only mode retains audit viewing for eligible managers. Policy updates cannot change roles, employment or assigned sites. Optional site and department pins must match the stored assignment. Omitting them clears the pins. Existing memberships default to employed. Operators maintain employed, assigned_site and assigned_department until the HR integration supplies them. A changed pinned assignment or ended employment denies access to this module immediately.

### Review decisions

Use whole LKR values. A limits update takes e.g. `{"version":1,"expense":100000,"purchase":200000,"departments":{"Rent":50000}}`. A department override replaces the expense ceiling for that category. A purchase limit of zero disables the purchase threshold. Accounts can submit Expense and Inventory can submit Purchase above their respective thresholds. The API returns 422 REVIEW_NOT_REQUIRED at or below the threshold. Managers can submit voluntary exceptions. Sales can submit Discount or Margin requests.

Example request and decision bodies follow. Use the returned request UUID for the decision.

```json
{"reference":"EXP-42","reason":"Expense","amount":53000,"department":"Rent","note":"Rent adjustment"}
```

```json
{"id":"04c50a7a-056a-45be-8a5d-854333907a02","decision":"Approved","note":"Checked against rental agreement"}
```

Managers can review another operator's pending requests. Accounts can review Manager-originated Discount and Margin requests. Self-review is denied. A competing decision returns 409. The request snapshot and decision are review records only. Later commerce modules must load authoritative document values, recheck stock, margin, price and policy, and bind posting to the reviewed revision in one transaction.

Policy changes, limit changes, submissions, decisions and permission denials write branch-scoped audit events. Database triggers reject editing, deleting or truncating the audit table. Use a separate migration owner and restrict runtime database privileges before deployment.
