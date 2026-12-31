export const accessMigration = {
  version: 3,
  up: `
    ALTER TABLE genx.branches
      ADD COLUMN expense_limit bigint NOT NULL DEFAULT 100000 CHECK (expense_limit >= 0),
      ADD COLUMN purchase_limit bigint NOT NULL DEFAULT 0 CHECK (purchase_limit >= 0),
      ADD COLUMN department_limits jsonb NOT NULL DEFAULT '{}',
      ADD COLUMN timezone text NOT NULL DEFAULT 'Asia/Colombo',
      ADD COLUMN policy_version integer NOT NULL DEFAULT 1;
    ALTER TABLE genx.memberships
      ADD COLUMN employed boolean NOT NULL DEFAULT true,
      ADD COLUMN assigned_site text,
      ADD COLUMN assigned_department text,
      ADD COLUMN site text,
      ADD COLUMN department text,
      ADD COLUMN read_only boolean NOT NULL DEFAULT false,
      ADD COLUMN denied text[] NOT NULL DEFAULT '{}',
      ADD COLUMN days int[] NOT NULL DEFAULT '{1,2,3,4,5,6,7}',
      ADD COLUMN valid_from date,
      ADD COLUMN valid_until date,
      ADD COLUMN shift_start time,
      ADD COLUMN shift_end time,
      ADD COLUMN policy_version integer NOT NULL DEFAULT 1,
      ADD CONSTRAINT valid_dates CHECK (valid_from <= valid_until),
      ADD CONSTRAINT valid_shift CHECK ((shift_start IS NULL AND shift_end IS NULL) OR
        (shift_start IS NOT NULL AND shift_end IS NOT NULL AND shift_start <> shift_end)),
      ADD CONSTRAINT valid_days CHECK (cardinality(days)>0 AND days <@ ARRAY[1,2,3,4,5,6,7]);
    CREATE TABLE genx.approvals (
      company text NOT NULL,
      branch text NOT NULL,
      id uuid NOT NULL DEFAULT gen_random_uuid(),
      requester uuid NOT NULL,
      requester_role text NOT NULL,
      reference text NOT NULL,
      reason text NOT NULL CHECK (reason IN ('Expense','Purchase','Margin','Discount')),
      amount bigint NOT NULL CHECK (amount>0),
      department text,
      note text NOT NULL,
      status text NOT NULL DEFAULT 'Pending' CHECK (status IN ('Pending','Approved','Rejected')),
      created_at timestamptz NOT NULL DEFAULT now(),
      reviewer uuid,
      reviewed_at timestamptz,
      decision_note text,
      PRIMARY KEY (company, branch, id),
      UNIQUE (company,branch,reason,reference),
      FOREIGN KEY (company,branch) REFERENCES genx.branches,
      FOREIGN KEY (company,requester) REFERENCES genx.accounts,
      FOREIGN KEY (company,reviewer) REFERENCES genx.accounts,
      CHECK (requester <> reviewer),
      CHECK ((status='Pending') = (reviewer IS NULL))
    );
    CREATE TABLE genx.audit (
      seq bigint GENERATED ALWAYS AS IDENTITY PRIMARY KEY,
      company text NOT NULL,
      branch text NOT NULL,
      actor uuid NOT NULL,
      action text NOT NULL,
      target text NOT NULL,
      recorded_at timestamptz NOT NULL DEFAULT clock_timestamp(),
      details jsonb NOT NULL DEFAULT '{}',
      FOREIGN KEY (company,branch) REFERENCES genx.branches,
      FOREIGN KEY (company,actor) REFERENCES genx.accounts
    );
    CREATE INDEX audit_scope ON genx.audit(company,branch,seq DESC);
    CREATE FUNCTION genx.reject_audit_edit() RETURNS trigger LANGUAGE plpgsql AS $$
      BEGIN RAISE EXCEPTION 'Audit records are append only'; END $$;
    CREATE TRIGGER protect_history BEFORE UPDATE OR DELETE OR TRUNCATE ON genx.audit
      FOR EACH STATEMENT EXECUTE FUNCTION genx.reject_audit_edit();
  `,
  down: `
    DROP TABLE genx.audit, genx.approvals;
    DROP FUNCTION genx.reject_audit_edit();
    ALTER TABLE genx.memberships DROP COLUMN employed, DROP COLUMN assigned_site, DROP COLUMN assigned_department,
      DROP COLUMN site, DROP COLUMN department, DROP COLUMN read_only, DROP COLUMN denied, DROP COLUMN days,
      DROP COLUMN valid_from, DROP COLUMN valid_until, DROP COLUMN shift_start, DROP COLUMN shift_end,
      DROP COLUMN policy_version;
    ALTER TABLE genx.branches DROP COLUMN expense_limit, DROP COLUMN purchase_limit,
      DROP COLUMN department_limits, DROP COLUMN timezone, DROP COLUMN policy_version;
  `,
}
