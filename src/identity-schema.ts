export const identityMigration = {
  version: 2,
  up: `
    CREATE TABLE genx.companies (
      code text PRIMARY KEY CHECK (code ~ '^[A-Z][A-Z0-9_-]{1,31}$'),
      name text NOT NULL CHECK (btrim(name) <> ''),
      active boolean NOT NULL DEFAULT true
    );
    CREATE TABLE genx.branches (
      company text NOT NULL REFERENCES genx.companies,
      id text NOT NULL CHECK (id ~ '^[A-Za-z0-9_-]{1,100}$'),
      name text NOT NULL CHECK (btrim(name) <> ''),
      active boolean NOT NULL DEFAULT true,
      PRIMARY KEY (company, id)
    );
    CREATE TABLE genx.accounts (
      company text NOT NULL REFERENCES genx.companies,
      id uuid NOT NULL DEFAULT gen_random_uuid(),
      name text NOT NULL CHECK (btrim(name) <> ''),
      role text NOT NULL CHECK (role IN ('Manager','Accounts','Inventory','Sales','HR','Employee','Agent','Customer')),
      username text,
      password_hash text,
      google_sub text,
      active boolean NOT NULL DEFAULT true,
      PRIMARY KEY (company, id),
      UNIQUE (company, username),
      UNIQUE (company, google_sub),
      CHECK ((username IS NOT NULL AND password_hash IS NOT NULL) OR google_sub IS NOT NULL),
      CHECK (google_sub IS NULL OR (role = 'Customer' AND btrim(google_sub) <> '')),
      CHECK ((username IS NULL) = (password_hash IS NULL))
    );
    CREATE TABLE genx.memberships (
      company text NOT NULL,
      account uuid NOT NULL,
      branch text NOT NULL,
      PRIMARY KEY (company, account, branch),
      FOREIGN KEY (company, account) REFERENCES genx.accounts ON DELETE CASCADE,
      FOREIGN KEY (company, branch) REFERENCES genx.branches ON DELETE CASCADE
    );
    CREATE TABLE genx.sessions (
      digest bytea PRIMARY KEY,
      company text NOT NULL,
      account uuid NOT NULL,
      branch text NOT NULL,
      expires_at timestamptz NOT NULL DEFAULT now() + interval '8 hours',
      FOREIGN KEY (company, account, branch) REFERENCES genx.memberships ON DELETE CASCADE
    );
    CREATE INDEX session_expiry ON genx.sessions(expires_at);
    CREATE INDEX session_account ON genx.sessions(company, account);
    CREATE FUNCTION genx.revoke_sessions() RETURNS trigger LANGUAGE plpgsql AS $$
    BEGIN
      IF TG_TABLE_NAME = 'accounts' THEN
        DELETE FROM genx.sessions WHERE company = OLD.company AND account = OLD.id;
      ELSIF TG_TABLE_NAME = 'branches' THEN
        DELETE FROM genx.sessions WHERE company = OLD.company AND branch = OLD.id;
      ELSE
        DELETE FROM genx.sessions WHERE company = OLD.code;
      END IF;
      RETURN NEW;
    END $$;
    CREATE TRIGGER account_change AFTER UPDATE OF active, password_hash, role, username, google_sub
      ON genx.accounts FOR EACH ROW EXECUTE FUNCTION genx.revoke_sessions();
    CREATE TRIGGER branch_change AFTER UPDATE OF active
      ON genx.branches FOR EACH ROW EXECUTE FUNCTION genx.revoke_sessions();
    CREATE TRIGGER company_change AFTER UPDATE OF active
      ON genx.companies FOR EACH ROW EXECUTE FUNCTION genx.revoke_sessions();
  `,
  down: `
    DROP TABLE genx.sessions, genx.memberships, genx.accounts, genx.branches, genx.companies;
    DROP FUNCTION genx.revoke_sessions();
  `,
}
