export const inventoryMigration = {
  version: 5,
  up: `
    CREATE TABLE genx.suppliers (
      company text NOT NULL, branch text NOT NULL, id uuid NOT NULL DEFAULT gen_random_uuid(),
      name text NOT NULL, phone text NOT NULL, email text NOT NULL, address text NOT NULL,
      active boolean NOT NULL DEFAULT true, version integer NOT NULL DEFAULT 1,
      PRIMARY KEY(company,branch,id), FOREIGN KEY(company,branch) REFERENCES genx.branches
    );
    CREATE UNIQUE INDEX supplier_names ON genx.suppliers(company,branch,lower(name));
    CREATE TABLE genx.purchases (
      company text NOT NULL, branch text NOT NULL, id uuid NOT NULL DEFAULT gen_random_uuid(),
      supplier uuid NOT NULL, author uuid NOT NULL, lines jsonb NOT NULL, original jsonb, close_note text,
      total bigint NOT NULL CHECK(total > 0), tax bigint NOT NULL CHECK(tax >= 0),
      status text NOT NULL CHECK(status IN ('Draft','Ordered','Partial','Received','Cancelled')),
      version integer NOT NULL DEFAULT 1, created_at timestamptz NOT NULL DEFAULT now(),
      PRIMARY KEY(company,branch,id),
      FOREIGN KEY(company,branch,supplier) REFERENCES genx.suppliers,
      FOREIGN KEY(company,author) REFERENCES genx.accounts
    );
    ALTER TABLE genx.purchases ADD UNIQUE (company,branch,id,supplier);
    CREATE TABLE genx.bids (
      company text NOT NULL, branch text NOT NULL, id uuid NOT NULL DEFAULT gen_random_uuid(),
      supplier uuid NOT NULL, sku text NOT NULL, qty integer NOT NULL, price bigint NOT NULL,
      freight bigint NOT NULL, minimum integer NOT NULL, terms integer NOT NULL,
      arrival date NOT NULL, expiry date NOT NULL, purchase uuid, reason text,
      PRIMARY KEY(company,branch,id),
      FOREIGN KEY(company,branch,supplier) REFERENCES genx.suppliers,
      FOREIGN KEY(company,branch,sku) REFERENCES genx.tyres,
      FOREIGN KEY(company,branch,purchase,supplier) REFERENCES genx.purchases(company,branch,id,supplier),
      CHECK(qty>=minimum AND minimum>0 AND price>0 AND freight>=0 AND terms>=0)
    );
    CREATE INDEX supplier_offers ON genx.bids(company,branch,sku,qty,expiry);
    CREATE TABLE genx.receipts (
      company text NOT NULL, branch text NOT NULL, id uuid NOT NULL DEFAULT gen_random_uuid(),
      purchase uuid NOT NULL, actor uuid NOT NULL, lines jsonb NOT NULL,
      net bigint NOT NULL, input_tax bigint NOT NULL, extras bigint NOT NULL,
      created_at timestamptz NOT NULL DEFAULT now(),
      PRIMARY KEY(company,branch,id), FOREIGN KEY(company,branch,purchase) REFERENCES genx.purchases,
      FOREIGN KEY(company,actor) REFERENCES genx.accounts,
      CHECK(net>0 AND input_tax>=0 AND extras>=0)
    );
    CREATE TABLE genx.lots (
      company text NOT NULL, branch text NOT NULL, id uuid NOT NULL DEFAULT gen_random_uuid(),
      sku text NOT NULL, code text NOT NULL, cost bigint NOT NULL CHECK(cost>=0),
      receipt uuid, origin uuid NOT NULL, dot text, bin text NOT NULL DEFAULT '',
      held boolean NOT NULL DEFAULT false, version integer NOT NULL DEFAULT 1,
      posted bigint GENERATED ALWAYS AS IDENTITY,
      PRIMARY KEY(company,branch,id),
      FOREIGN KEY(company,branch,sku) REFERENCES genx.tyres,
      FOREIGN KEY(company,branch,receipt) REFERENCES genx.receipts
    );
    CREATE UNIQUE INDEX lot_codes ON genx.lots(company,branch,sku,lower(code));
    CREATE INDEX lot_fifo ON genx.lots(company,branch,sku,posted);
    CREATE TABLE genx.counts (
      company text NOT NULL,branch text NOT NULL,id uuid NOT NULL DEFAULT gen_random_uuid(),
      lot uuid NOT NULL, location text NOT NULL CHECK(location IN ('shop','depot')),
      expected integer NOT NULL, counted integer NOT NULL, version integer NOT NULL, reason text NOT NULL,
      status text NOT NULL CHECK(status IN ('Matched','Pending','Approved','Rejected')),
      operator uuid NOT NULL,reviewer uuid,decision_note text, created_at timestamptz NOT NULL DEFAULT now(),
      PRIMARY KEY(company,branch,id), FOREIGN KEY(company,branch,lot) REFERENCES genx.lots,
      FOREIGN KEY(company,operator) REFERENCES genx.accounts, FOREIGN KEY(company,reviewer) REFERENCES genx.accounts,
      CHECK(reviewer<>operator AND counted>=0 AND expected>=0)
    );
    CREATE UNIQUE INDEX pending_count ON genx.counts(company,branch,lot,location) WHERE status='Pending';
    CREATE TABLE genx.transfers (
      company text NOT NULL, source text NOT NULL, destination text NOT NULL,
      id uuid NOT NULL DEFAULT gen_random_uuid(), lot uuid NOT NULL, sku text NOT NULL,
      qty integer NOT NULL CHECK(qty>0), received integer NOT NULL DEFAULT 0 CHECK(received BETWEEN 0 AND qty),
      version integer NOT NULL DEFAULT 1, created_at timestamptz NOT NULL DEFAULT now(),
      PRIMARY KEY(company,id), FOREIGN KEY(company,source,lot) REFERENCES genx.lots,
      FOREIGN KEY(company,destination,sku) REFERENCES genx.tyres,
      CHECK(source<>destination)
    );
    CREATE TABLE genx.units (
      id bigint GENERATED ALWAYS AS IDENTITY PRIMARY KEY,
      company text NOT NULL, branch text NOT NULL, lot uuid NOT NULL,
      serial text, location text NOT NULL CHECK(location IN ('shop','depot','transit','removed')),
      transfer uuid, reservation uuid, expires_at timestamptz,
      UNIQUE(company,serial),
      FOREIGN KEY(company,branch,lot) REFERENCES genx.lots,
      FOREIGN KEY(company,transfer) REFERENCES genx.transfers,
      CHECK((location='transit')=(transfer IS NOT NULL)),
      CHECK((reservation IS NULL)=(expires_at IS NULL)),
      CHECK(reservation IS NULL OR location IN ('shop','depot'))
    );
    CREATE INDEX lot_units ON genx.units(company,branch,lot,location,id);
    CREATE INDEX transit_units ON genx.units(company,transfer) WHERE transfer IS NOT NULL;
    CREATE INDEX reserved_units ON genx.units(company,branch,reservation) WHERE reservation IS NOT NULL;
    CREATE TABLE genx.movements (
      seq bigint GENERATED ALWAYS AS IDENTITY PRIMARY KEY,
      company text NOT NULL, branch text NOT NULL, lot uuid NOT NULL, actor uuid NOT NULL,
      action text NOT NULL, reference text NOT NULL, location text NOT NULL, delta integer NOT NULL,
      reason text NOT NULL DEFAULT '', created_at timestamptz NOT NULL DEFAULT now(),
      FOREIGN KEY(company,branch,lot) REFERENCES genx.lots,
      FOREIGN KEY(company,actor) REFERENCES genx.accounts
    );
    CREATE INDEX movement_log ON genx.movements(company,branch,seq DESC);
    CREATE TRIGGER protect_movements BEFORE UPDATE OR DELETE OR TRUNCATE ON genx.movements
      FOR EACH STATEMENT EXECUTE FUNCTION genx.reject_audit_edit();
    CREATE TABLE genx.inventory_commands (
      company text NOT NULL, branch text NOT NULL, actor uuid NOT NULL, key text NOT NULL,
      command jsonb NOT NULL, result jsonb NOT NULL,
      PRIMARY KEY(company,branch,actor,key),
      FOREIGN KEY(company,branch) REFERENCES genx.branches,
      FOREIGN KEY(company,actor) REFERENCES genx.accounts
    );
    CREATE TABLE genx.supplier_bills (
      company text NOT NULL, branch text NOT NULL, purchase uuid NOT NULL,
      supplier uuid NOT NULL, bill text NOT NULL, sku text NOT NULL, qty integer NOT NULL CHECK(qty>0),
      price bigint NOT NULL CHECK(price>0), matched integer NOT NULL CHECK(matched BETWEEN 0 AND qty),
      PRIMARY KEY(company,branch,purchase,bill,sku),
      UNIQUE (company,branch,supplier,bill,sku),
      FOREIGN KEY(company,branch,purchase,supplier) REFERENCES genx.purchases(company,branch,id,supplier),
      FOREIGN KEY(company,branch,purchase) REFERENCES genx.purchases
    );
    CREATE VIEW genx.stock_levels AS
      SELECT l.company,l.branch,l.sku,
        count(*) FILTER (WHERE u.location IN ('shop','depot'))::int AS on_hand,
        count(*) FILTER (WHERE u.location IN ('shop','depot') AND NOT l.held
          AND (u.expires_at IS NULL OR u.expires_at<=now()))::int AS free
      FROM genx.lots l LEFT JOIN genx.units u ON u.company=l.company AND u.branch=l.branch AND u.lot=l.id
      GROUP BY l.company,l.branch,l.sku;
  `,
  down: `DROP VIEW genx.stock_levels;
    DROP TABLE genx.supplier_bills, genx.inventory_commands, genx.movements, genx.units, genx.transfers,
      genx.counts, genx.lots, genx.receipts, genx.bids, genx.purchases, genx.suppliers`,
}
