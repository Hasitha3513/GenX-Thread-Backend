export const catalogueMigration = {
  version: 4,
  up: `
    CREATE TABLE genx.tyre_groups (
      company text NOT NULL, branch text NOT NULL, id text NOT NULL,
      name text NOT NULL, parent text, visible boolean NOT NULL,
      builtin boolean NOT NULL DEFAULT false,
      version integer NOT NULL DEFAULT 1,
      PRIMARY KEY (company,branch,id),
      FOREIGN KEY (company,branch) REFERENCES genx.branches,
      FOREIGN KEY (company,branch,parent) REFERENCES genx.tyre_groups
    );
    CREATE UNIQUE INDEX tyre_group_siblings ON genx.tyre_groups(company,branch,coalesce(parent,''),lower(name));
    CREATE TABLE genx.tyres (
      company text NOT NULL, branch text NOT NULL, id text NOT NULL,
      group_id text NOT NULL, slug text NOT NULL, vehicle text NOT NULL,
      profile jsonb NOT NULL, published boolean NOT NULL DEFAULT false,
      sort_key bigint GENERATED ALWAYS AS IDENTITY,
      version integer NOT NULL DEFAULT 1,
      PRIMARY KEY (company,branch,id),
      FOREIGN KEY (company,branch,group_id) REFERENCES genx.tyre_groups
    );
    CREATE INDEX tyre_models ON genx.tyres(company,branch,slug);
    CREATE INDEX tyre_vehicles ON genx.tyres(company,branch,vehicle);
    CREATE TABLE genx.fitments (
      company text NOT NULL, branch text NOT NULL, sku text NOT NULL,
      id uuid NOT NULL DEFAULT gen_random_uuid(),
      match jsonb NOT NULL, verified_by uuid NOT NULL,
      withdrawn_at timestamptz,
      PRIMARY KEY (company,branch,id),
      FOREIGN KEY (company,branch,sku) REFERENCES genx.tyres,
      FOREIGN KEY (company,verified_by) REFERENCES genx.accounts
    );
    CREATE INDEX fitment_sku ON genx.fitments(company,branch,sku) WHERE withdrawn_at IS NULL;
    CREATE TABLE genx.seasons (
      company text NOT NULL, branch text NOT NULL, day date NOT NULL,
      events jsonb NOT NULL,
      PRIMARY KEY (company,branch,day),
      FOREIGN KEY (company,branch) REFERENCES genx.branches
    );
  `,
  down: 'DROP TABLE genx.seasons, genx.fitments, genx.tyres, genx.tyre_groups',
}
