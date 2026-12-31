// Store whole-LKR pairs. A row always represents both sides of one posting.
export const financeMigration = {
  version: 6,
  up: `
    CREATE TABLE genx.book_settings (
      company text NOT NULL, branch text NOT NULL, revision integer NOT NULL DEFAULT 0,
      closed_through date, year_end date, margin_bps integer NOT NULL DEFAULT 0,
      tenders jsonb, rules jsonb NOT NULL DEFAULT '[]', version integer NOT NULL DEFAULT 0,
      PRIMARY KEY(company,branch), FOREIGN KEY(company,branch) REFERENCES genx.branches,
      CHECK(year_end IS NULL OR (closed_through IS NOT NULL AND year_end<=closed_through))
    );
    CREATE TABLE genx.price_rules (
      company text NOT NULL, branch text NOT NULL, id uuid NOT NULL DEFAULT gen_random_uuid(),
      kind text NOT NULL CHECK(kind IN ('Dealer','Contract','Offer')), party uuid, sku text,
      starts date NOT NULL, ends date NOT NULL, price integer, discount_bps integer,
      active boolean NOT NULL DEFAULT true, version integer NOT NULL DEFAULT 1,
      PRIMARY KEY(company,branch,id),
      FOREIGN KEY(company,party,branch) REFERENCES genx.memberships,
      FOREIGN KEY(company,branch,sku) REFERENCES genx.tyres,
      CHECK(starts<=ends AND ((kind='Dealer' AND sku IS NULL AND discount_bps BETWEEN 1 AND 10000 AND price IS NULL)
        OR (kind<>'Dealer' AND sku IS NOT NULL AND price>0 AND discount_bps IS NULL))),
      CHECK((kind='Offer')=(party IS NULL))
    );
    CREATE TABLE genx.credit_terms (
      company text NOT NULL, branch text NOT NULL, party uuid NOT NULL,
      enabled boolean NOT NULL, ceiling bigint NOT NULL CHECK(ceiling>=0),
      days integer NOT NULL CHECK(days BETWEEN 1 AND 365), version integer NOT NULL DEFAULT 1,
      PRIMARY KEY(company,branch,party), FOREIGN KEY(company,party,branch) REFERENCES genx.memberships
    );
    CREATE TABLE genx.estimates (
      company text NOT NULL, branch text NOT NULL, id uuid NOT NULL DEFAULT gen_random_uuid(),
      actor uuid NOT NULL, party uuid, valid_until date NOT NULL, snapshot jsonb NOT NULL,
      approval uuid, created_at timestamptz NOT NULL DEFAULT now(),
      PRIMARY KEY(company,branch,id), FOREIGN KEY(company,branch) REFERENCES genx.branches,
      FOREIGN KEY(company,party) REFERENCES genx.accounts,
      FOREIGN KEY(company,actor) REFERENCES genx.accounts,
      FOREIGN KEY(company,branch,approval) REFERENCES genx.approvals
    );
    CREATE TRIGGER lock_estimates BEFORE UPDATE OR DELETE OR TRUNCATE ON genx.estimates
      FOR EACH STATEMENT EXECUTE FUNCTION genx.reject_audit_edit();
    CREATE TABLE genx.credit_exposure (
      company text NOT NULL, branch text NOT NULL, party uuid NOT NULL, estimate uuid NOT NULL,
      amount bigint NOT NULL CHECK(amount>0), outstanding bigint NOT NULL CHECK(outstanding BETWEEN 0 AND amount),
      due date NOT NULL, released boolean NOT NULL DEFAULT false,
      PRIMARY KEY(company,branch,estimate),
      FOREIGN KEY(company,branch,party) REFERENCES genx.credit_terms,
      FOREIGN KEY(company,branch,estimate) REFERENCES genx.estimates
    );
    CREATE INDEX unpaid_credit ON genx.credit_exposure(company,branch,party,due) WHERE NOT released;
    CREATE TABLE genx.journals (
      company text NOT NULL, branch text NOT NULL, id uuid NOT NULL DEFAULT gen_random_uuid(),
      author uuid NOT NULL, day date NOT NULL, debit text NOT NULL, credit text NOT NULL,
      amount bigint NOT NULL CHECK(amount>0), note text NOT NULL, opening boolean NOT NULL DEFAULT false, status text NOT NULL DEFAULT 'Pending',
      reviewer uuid, reviewed_at timestamptz, decision_note text,
      PRIMARY KEY(company,branch,id), FOREIGN KEY(company,branch) REFERENCES genx.branches,
      FOREIGN KEY(company,author) REFERENCES genx.accounts, FOREIGN KEY(company,reviewer) REFERENCES genx.accounts,
      CHECK(debit<>credit AND reviewer<>author AND status IN ('Pending','Posted','Rejected')),
      CHECK((status='Pending')=(reviewer IS NULL))
    );
    CREATE TABLE genx.entries (
      seq bigint GENERATED ALWAYS AS IDENTITY PRIMARY KEY,
      company text NOT NULL, branch text NOT NULL, day date NOT NULL, actor uuid NOT NULL,
      source text NOT NULL, ref text NOT NULL, debit text NOT NULL, credit text NOT NULL,
      amount bigint NOT NULL CHECK(amount>0), note text NOT NULL, created_at timestamptz NOT NULL DEFAULT now(),
      FOREIGN KEY(company,branch) REFERENCES genx.branches, FOREIGN KEY(company,actor) REFERENCES genx.accounts,
      CHECK(debit<>credit), UNIQUE(company,branch,source,ref,debit,credit)
    );
    CREATE INDEX ledger_days ON genx.entries(company,branch,day,seq);
    CREATE TRIGGER protect_entries BEFORE UPDATE OR DELETE OR TRUNCATE ON genx.entries
      FOR EACH STATEMENT EXECUTE FUNCTION genx.reject_audit_edit();
    CREATE TABLE genx.finance_commands (
      company text NOT NULL,branch text NOT NULL,actor uuid NOT NULL,key text NOT NULL,
      command jsonb NOT NULL,response jsonb NOT NULL,
      PRIMARY KEY(company,branch,actor,key), FOREIGN KEY(company,branch) REFERENCES genx.branches,
      FOREIGN KEY(company,actor) REFERENCES genx.accounts
    );
    ALTER TABLE genx.purchases ADD COLUMN fiscal jsonb;
    CREATE TABLE genx.tax_register (
      company text NOT NULL,branch text NOT NULL,purchase uuid NOT NULL,day date NOT NULL,
      charges jsonb NOT NULL,PRIMARY KEY(company,branch,purchase),
      FOREIGN KEY(company,branch,purchase) REFERENCES genx.purchases
    );
    CREATE TRIGGER protect_register BEFORE UPDATE OR DELETE OR TRUNCATE ON genx.tax_register
      FOR EACH STATEMENT EXECUTE FUNCTION genx.reject_audit_edit();
    CREATE FUNCTION genx.post_movement(m genx.movements) RETURNS void LANGUAGE plpgsql AS $$
    DECLARE counter text; value bigint; business_day date;
    BEGIN
      IF m.action IN ('Receipt','move') OR m.delta=0 THEN RETURN; END IF;
      SELECT abs(m.delta)*l.cost, (m.created_at AT TIME ZONE b.timezone)::date INTO STRICT value,business_day
        FROM genx.lots l JOIN genx.branches b ON b.company=l.company AND b.id=l.branch
        WHERE l.company=m.company AND l.branch=m.branch AND l.id=m.lot;
      IF value=0 THEN RETURN; END IF;
      counter:=CASE WHEN m.action IN ('Dispatch','Transfer in') THEN 'Transfer clearing'
                    WHEN m.delta>0 THEN 'Stock clearing' ELSE 'Stock write-offs' END;
      INSERT INTO genx.entries(company,branch,day,actor,source,ref,debit,credit,amount,note)
        VALUES (m.company,m.branch,business_day,m.actor,'Movement',m.seq::text,
          CASE WHEN m.delta>0 THEN 'Inventory' ELSE counter END,
          CASE WHEN m.delta>0 THEN counter ELSE 'Inventory' END,value,m.action||' '||m.reference);
    END $$;
    CREATE FUNCTION genx.on_movement() RETURNS trigger LANGUAGE plpgsql AS $$
    BEGIN PERFORM genx.post_movement(NEW); RETURN NEW; END $$;
    CREATE TRIGGER movement_posting AFTER INSERT ON genx.movements
      FOR EACH ROW EXECUTE FUNCTION genx.on_movement();
    SELECT genx.post_movement(m) FROM genx.movements m ORDER BY m.seq;
    CREATE FUNCTION genx.post_receipt(r genx.receipts) RETURNS void LANGUAGE plpgsql AS $$
    DECLARE business_day date;
    BEGIN
      SELECT (r.created_at AT TIME ZONE timezone)::date INTO STRICT business_day
        FROM genx.branches WHERE company=r.company AND id=r.branch;
      INSERT INTO genx.entries(company,branch,day,actor,source,ref,debit,credit,amount,note)
        VALUES(r.company,r.branch,business_day,r.actor,'Receipt',r.id::text,
          'Inventory','Goods received clearing',r.net,r.purchase::text);
      IF r.extras>0 THEN
        INSERT INTO genx.entries(company,branch,day,actor,source,ref,debit,credit,amount,note)
          VALUES(r.company,r.branch,business_day,r.actor,'Landed',r.id::text,
            'Inventory','Accrued freight',r.extras,r.purchase::text);
      END IF;
    END $$;
    CREATE FUNCTION genx.on_receipt() RETURNS trigger LANGUAGE plpgsql AS $$
    BEGIN PERFORM genx.post_receipt(NEW); RETURN NEW; END $$;
    CREATE TRIGGER receipt_posting AFTER INSERT ON genx.receipts
      FOR EACH ROW EXECUTE FUNCTION genx.on_receipt();
    SELECT genx.post_receipt(r) FROM genx.receipts r ORDER BY r.created_at;
    CREATE FUNCTION genx.post_purchase(p genx.purchases, business_day date, operator uuid) RETURNS void LANGUAGE plpgsql AS $$
    BEGIN
      INSERT INTO genx.entries(company,branch,day,actor,source,ref,debit,credit,amount,note) VALUES
        (p.company,p.branch,business_day,operator,'Purchase',p.id::text,'Goods received clearing','Trade payables',
          p.total-p.tax,p.supplier::text);
      IF p.tax>0 THEN
        INSERT INTO genx.entries(company,branch,day,actor,source,ref,debit,credit,amount,note)
          VALUES(p.company,p.branch,business_day,operator,'Purchase',p.id::text,
            'Input tax','Trade payables',p.tax,p.supplier::text);
      END IF;
      INSERT INTO genx.tax_register(company,branch,purchase,day,charges)
        VALUES(p.company,p.branch,p.id,business_day,coalesce(p.fiscal->'charges',
          jsonb_build_array(jsonb_build_object('name','Prior PO input','kind','Purchase','amount',p.tax))));
    END $$;
    SELECT genx.post_purchase(p,(last.created_at AT TIME ZONE b.timezone)::date,last.actor)
      FROM genx.purchases p JOIN genx.branches b ON b.company=p.company AND b.id=p.branch
      CROSS JOIN LATERAL (SELECT created_at,actor FROM genx.receipts r WHERE r.company=p.company
        AND r.branch=p.branch AND r.purchase=p.id ORDER BY created_at DESC LIMIT 1) last
      WHERE p.status='Received';
  `,
  down: `
    DROP TRIGGER receipt_posting ON genx.receipts;
    DROP TRIGGER movement_posting ON genx.movements;
    DROP FUNCTION genx.on_receipt(), genx.on_movement(),genx.post_movement(genx.movements),
      genx.post_receipt(genx.receipts),genx.post_purchase(genx.purchases,date,uuid);
    ALTER TABLE genx.purchases DROP COLUMN fiscal;
    DROP TABLE genx.finance_commands, genx.tax_register, genx.entries, genx.journals,
      genx.credit_exposure, genx.estimates, genx.credit_terms, genx.price_rules, genx.book_settings;
  `,
}
