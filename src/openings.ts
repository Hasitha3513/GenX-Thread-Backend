import type { Pool, PoolClient } from 'pg'
import { z } from 'zod'
import { isDeepStrictEqual } from 'node:util'
import { branchReconciliation } from './cutover.ts'

export const openingMigration = {
  version: 16,
  up: `
CREATE TABLE genx.erp_cutovers(
 company text NOT NULL,digest text NOT NULL,stage text NOT NULL CHECK(stage IN ('post','live')),
 plan jsonb NOT NULL,approval text NOT NULL,operator_name text NOT NULL DEFAULT session_user,
 recorded_at timestamptz NOT NULL DEFAULT now(),PRIMARY KEY(company,stage),
 FOREIGN KEY(company,digest) REFERENCES genx.workspace_imports);
CREATE TABLE genx.opening_payroll(
 company text NOT NULL,branch text NOT NULL,employee uuid NOT NULL,period text NOT NULL,
 opening uuid NOT NULL REFERENCES genx.workspace_openings,PRIMARY KEY(company,branch,employee,period),
 FOREIGN KEY(company,branch,employee) REFERENCES genx.employees);
CREATE TRIGGER protect_native BEFORE UPDATE OR DELETE OR TRUNCATE ON genx.erp_cutovers FOR EACH STATEMENT EXECUTE FUNCTION genx.reject_audit_edit();
CREATE TRIGGER protect_salary_openings BEFORE UPDATE OR DELETE OR TRUNCATE ON genx.opening_payroll FOR EACH STATEMENT EXECUTE FUNCTION genx.reject_audit_edit();
CREATE FUNCTION genx.keep_release() RETURNS trigger LANGUAGE plpgsql AS $$
BEGIN
 IF EXISTS(SELECT FROM genx.erp_cutovers WHERE company=OLD.company) THEN RAISE EXCEPTION 'NATIVE_POSTED'; END IF;
 IF TG_OP='DELETE' THEN RETURN OLD; END IF; RETURN NEW;
END $$;
CREATE TRIGGER keep_native BEFORE UPDATE OR DELETE ON genx.workspace_releases FOR EACH ROW WHEN (OLD.enabled) EXECUTE FUNCTION genx.keep_release();`,
  down: `DO $$ BEGIN IF EXISTS(SELECT FROM genx.erp_cutovers) THEN RAISE EXCEPTION 'NATIVE_POSTED'; END IF; END $$;
DROP TRIGGER keep_native ON genx.workspace_releases;
DROP FUNCTION genx.keep_release();
DROP TABLE genx.opening_payroll,genx.erp_cutovers;`,
}
const map = z.record(z.string(), z.string().min(1))
const planSchema = z
  .object({
    company: z.string().min(1),
    digest: z.string().regex(/^[a-f0-9]{64}$/),
    day: z.iso.date(),
    branches: z
      .array(
        z
          .object({
            branch: z.string(),
            actor: z.string().uuid(),
            revision: z.number().int(),
            totals: z.record(z.string(), z.number().int()),
            products: map,
            customers: map,
            suppliers: map,
            employees: map,
            locations: z.record(z.string(), z.enum(['shop', 'depot'])),
          })
          .strict(),
      )
      .min(1),
  })
  .strict()
type Branch = z.infer<typeof planSchema>['branches'][number]
function requireMatch(ok: unknown, code: string): asserts ok {
  if (!ok) throw Error(code)
}
async function post(db: PoolClient, company: string, day: string, b: Branch) {
  const scope = [company, b.branch]
  const actor = b.actor
  const { rows } = await db.query(
    "SELECT id,legacy,collection,payload,controls FROM genx.current_workspace WHERE company=$1 AND branch=$2 ORDER BY (collection='products') DESC,collection,legacy",
    scope,
  )
  const mapped = (group: Record<string, string>, key: string) => {
    requireMatch(Object.hasOwn(group, key), 'MISSING_MAPPING')
    return group[key]!
  }
  const amountEntry = async (id: string, debit: string, credit: string, amount: number) => {
    if (amount)
      await db.query(
        `INSERT INTO genx.entries(company,branch,day,actor,source,ref,debit,credit,amount,note)
 VALUES($1,$2,$3,$4,'Opening',$5,$6,$7,$8,'Workspace carry forward')`,
        [...scope, day, actor, id, debit, credit, amount],
      )
  }
  for (const group of [b.products, b.customers, b.employees, b.suppliers]) {
    requireMatch(new Set(Object.values(group)).size === Object.keys(group).length, 'DUPLICATE_MAPPING')
  }
  const batches = new Set(rows.filter((r) => r.collection === 'batches').map((r) => r.payload.sku))
  const serials = rows.filter(
    (r) => r.collection === 'ops' && r.payload.kind === 'unit' && r.payload.status === 'In stock',
  )
  for (const { legacy } of rows.filter((r) => r.collection === 'ops' && r.payload.kind === 'employee')) {
    requireMatch(
      (
        await db.query('SELECT FROM genx.employees WHERE company=$1 AND branch=$2 AND id=$3 FOR SHARE', [
          ...scope,
          mapped(b.employees, legacy),
        ])
      ).rowCount,
      'EMPLOYEE_MAPPING',
    )
  }
  let remaining = 200000
  let cash = 0
  for (const { id, legacy, collection, payload: p, controls: c } of rows) {
    if (p.date) requireMatch(p.date <= day, 'FUTURE_RECORD')
    if (collection === 'products')
      requireMatch(
        (
          await db.query('SELECT FROM genx.tyres WHERE company=$1 AND branch=$2 AND id=$3 FOR SHARE', [
            ...scope,
            mapped(b.products, legacy),
          ])
        ).rowCount,
        'PRODUCT_MAPPING',
      )
    if (collection === 'customers') {
      requireMatch(
        (
          await db.query(
            `SELECT 1 FROM genx.accounts a JOIN genx.memberships m ON a.company=m.company AND a.id=m.account
 WHERE a.company=$1 AND m.branch=$2 AND a.id=$3 AND a.role='Customer' AND a.active AND m.employed FOR SHARE`,
            [...scope, mapped(b.customers, legacy)],
          )
        ).rowCount,
        'CUSTOMER_MAPPING',
      )
    }
    if (collection === 'suppliers')
      requireMatch(
        (
          await db.query(
            'SELECT 1 FROM genx.suppliers WHERE company=$1 AND branch=$2 AND id=$3 AND active FOR SHARE',
            [...scope, mapped(b.suppliers, legacy)],
          )
        ).rowCount,
        'SUPPLIER_MAPPING',
      )
    if (collection === 'batches' || (collection === 'products' && !batches.has(legacy))) {
      const sku = mapped(b.products, collection === 'products' ? legacy : p.sku)
      await db.query(
        'INSERT INTO genx.lots(company,branch,id,sku,code,cost,origin) VALUES($1,$2,$3,$4,$5,$6,$3)',
        [...scope, id, sku, p.code || legacy, p.cost],
      )
      const units = serials.filter((r) => r.payload.batch === legacy && r.payload.sku === p.sku)
      for (const location of ['shop', 'depot']) {
        const count = p[location]
        remaining -= count
        requireMatch(remaining >= 0, 'STOCK_LIMIT')
        const labels = units
          .filter((u) => mapped(b.locations, u.legacy) === location)
          .map((u) => u.payload.serial)
        requireMatch(labels.length <= count, 'SERIAL_COUNT')
        if (!count) continue
        await db.query(
          'INSERT INTO genx.units(company,branch,lot,location,serial) SELECT $1,$2,$3,$4,($5::text[])[i] FROM generate_series(1,$6::int) i',
          [...scope, id, location, labels, count],
        )
        await db.query(
          "INSERT INTO genx.movements(company,branch,lot,actor,action,reference,location,delta) VALUES($1,$2,$3,$4,'Opening',$3::uuid::text,$5,$6)",
          [...scope, id, actor, location, count],
        )
      }
    }
    if (c.receivables) {
      const customer = mapped(b.customers, p.party)
      const document = {
        opening: true,
        order: id,
        lines: [],
        charges: [],
        discount: 0,
        method: 'On account',
        day,
        balance: c.receivables,
        grand: c.receivables,
      }
      const args = [...scope, id, actor, customer, day, document]
      await db.query(
        'INSERT INTO genx.estimates(company,branch,id,actor,party,valid_until,snapshot) VALUES($1,$2,$3,$4,$5,$6,$7)',
        args,
      )
      await db.query(
        "INSERT INTO genx.orders(company,branch,id,estimate,actor,party,detail,status) VALUES($1,$2,$3,$3,$4,$5,$6,'invoiced')",
        [...scope, id, actor, customer, document],
      )
      await db.query(
        'INSERT INTO genx.invoices(company,branch,id,sale,actor,day,document) VALUES($1,$2,$3,$3,$4,$5,$6)',
        [...scope, id, actor, day, document],
      )
      await db.query(
        'INSERT INTO genx.credit_terms(company,branch,party,enabled,ceiling,days) VALUES($1,$2,$3,false,0,1) ON CONFLICT DO NOTHING',
        [...scope, customer],
      )
      await db.query(
        'INSERT INTO genx.credit_exposure(company,branch,party,estimate,amount,outstanding,due) VALUES($1,$2,$3,$4,$5,$5,$6)',
        [...scope, customer, id, c.receivables, p.date],
      )
      await amountEntry(id, 'Receivables', 'Opening equity', c.receivables)
    }
    if (c.payables) {
      await db.query(
        "INSERT INTO genx.purchases(company,branch,id,author,supplier,lines,total,tax,status) VALUES($1,$2,$3,$4,$5,'[]',$6,0,'Received')",
        [...scope, id, actor, mapped(b.suppliers, p.party), c.payables],
      )
      await amountEntry(id, 'Opening equity', 'Trade payables', c.payables)
    }
    if (c.points)
      await db.query(
        "INSERT INTO genx.reward_events(company,branch,party,actor,day,points,kind,note) VALUES($1,$2,$3,$4,$5,$6,'Award',$7)",
        [...scope, mapped(b.customers, p.party), actor, day, c.points, id],
      )
    if (c.debit) {
      requireMatch(
        ![p.debit, p.credit].some((x) => ['Receivables', 'Trade payables', 'Inventory', 'Cash'].includes(x)),
        'DUPLICATE_CONTROL',
      )
      await amountEntry(id, p.debit, p.credit, c.debit)
    }
    cash += c.cashMovement ?? 0
    if (collection === 'ops' && p.kind === 'payroll')
      await db.query('INSERT INTO genx.opening_payroll VALUES($1,$2,$3,$4,$5)', [
        ...scope,
        mapped(b.employees, p.employee),
        p.period,
        id,
      ])
  }
  requireMatch(Number.isSafeInteger(cash) && cash >= 0, 'INVALID_CASH')
  await amountEntry(
    'cash',
    cash > 0 ? 'Cash' : 'Opening equity',
    cash > 0 ? 'Opening equity' : 'Cash',
    Math.abs(cash),
  )
  requireMatch(
    (
      await db.query(
        'SELECT count(*)::int n FROM genx.units WHERE company=$1 AND branch=$2 AND serial IS NOT NULL',
        scope,
      )
    ).rows[0].n === serials.length,
    'SERIAL_MAPPING',
  )
}

async function verify(db: PoolClient, company: string, b: Branch) {
  const {
    rows: [r],
  } = await db.query(
    `SELECT
 (SELECT coalesce(sum(total),0) FROM genx.balances WHERE company=$1 AND branch=$2) ar,
 (SELECT coalesce(sum(total),0) FROM genx.payables WHERE company=$1 AND branch=$2) ap,
 (SELECT coalesce(sum(points),0) FROM genx.reward_events WHERE company=$1 AND branch=$2) points,
 (SELECT coalesce(sum(cost),0) FROM genx.units JOIN genx.lots ON (units.company,units.branch,units.lot)=(lots.company,lots.branch,lots.id) WHERE units.company=$1 AND units.branch=$2) stock,
 (SELECT coalesce(sum(amount),0) FROM genx.entries WHERE company=$1 AND branch=$2 AND source='Movement' AND debit='Inventory') inventory,
 (SELECT coalesce(sum(amount),0) FROM genx.entries WHERE company=$1 AND branch=$2 AND source='Opening' AND ref NOT IN ('cash') AND debit<>'Receivables' AND credit<>'Trade payables') journals,
 (SELECT coalesce(sum((controls->>'gross')::bigint),0) FROM genx.opening_payroll JOIN genx.workspace_openings ON id=opening WHERE opening_payroll.company=$1 AND opening_payroll.branch=$2) gross`,
    [company, b.branch],
  )
  const t = b.totals
  const {
    rows: [ledger],
  } = await db.query(
    `SELECT
 coalesce(sum(amount) FILTER(WHERE debit='Receivables'),0) ar,
 coalesce(sum(amount) FILTER(WHERE credit='Trade payables'),0) ap,
 coalesce(sum(CASE WHEN debit='Cash' THEN amount WHEN credit='Cash' THEN -amount ELSE 0 END),0) cash
 FROM genx.entries WHERE company=$1 AND branch=$2`,
    [company, b.branch],
  )
  requireMatch(
    Number(ledger.ar) === t.receivables &&
      Number(ledger.ap) === t.payables &&
      Number(ledger.cash) === (t.cashMovement ?? 0),
    'LEDGER_MISMATCH',
  )
  let unbatched = 0
  for (const { payload } of (
    await db.query(
      "SELECT payload FROM genx.current_workspace WHERE company=$1 AND branch=$2 AND collection='products' AND controls<> '{}'::jsonb",
      [company, b.branch],
    )
  ).rows) {
    unbatched += (payload.shop + payload.depot) * payload.cost
  }
  const value = Object.entries(t).reduce((n, [k, v]) => (k.endsWith(':value') ? n + v : n), unbatched)
  const expectedUnits = Object.entries(t).reduce(
    (n, [k, v]) => (k.endsWith(':shop') || k.endsWith(':depot') ? n + v : n),
    0,
  )
  requireMatch(
    (
      await db.query('SELECT count(*)::int n FROM genx.units WHERE company=$1 AND branch=$2', [
        company,
        b.branch,
      ])
    ).rows[0].n === expectedUnits,
    'STOCK_MISMATCH',
  )
  requireMatch(
    Number(r.ar) === t.receivables &&
      Number(r.ap) === t.payables &&
      Number(r.points) === t.points &&
      Number(r.stock) === value &&
      Number(r.inventory) === value &&
      Number(r.journals) === t.debit &&
      Number(r.gross) === t.gross,
    'NATIVE_MISMATCH',
  )
  return r
}

export async function openings(pool: Pool, action: string, input: unknown, approval = '') {
  const plan = planSchema.parse(input)
  const { company, digest, branches, day } = plan
  requireMatch(['preview', 'post', 'verify', 'live'].includes(action), 'INVALID_STAGE')
  if (action === 'post' || action === 'live') requireMatch(approval.trim().length >= 6, 'APPROVAL_REQUIRED')
  const db = await pool.connect()
  try {
    await db.query('BEGIN')
    requireMatch(
      (await db.query('SELECT FROM genx.companies WHERE code=$1 AND active FOR UPDATE', [company])).rowCount,
      'COMPANY',
    )
    requireMatch(
      (
        await db.query(
          'SELECT FROM genx.workspace_releases WHERE company=$1 AND digest=$2 AND enabled FOR UPDATE',
          [company, digest],
        )
      ).rowCount,
      'RELEASE',
    )
    const history = (
      await db.query('SELECT stage,plan,approval FROM genx.erp_cutovers WHERE company=$1', [company])
    ).rows
    if (history.length) {
      requireMatch(
        history.every((h) => isDeepStrictEqual(plan, h.plan)),
        'PLAN_CHANGED',
      )
      if (history.some((h) => h.stage === action || h.stage === 'live')) {
        await db.query('ROLLBACK')
        return { replay: true, live: history.length === 2 }
      }
      requireMatch(action !== 'preview' && approval !== history[0].approval, 'SEPARATE_APPROVAL')
    } else requireMatch(action === 'post' || action === 'preview', 'POST_REQUIRED')
    const ids = (
      await db.query('SELECT id FROM genx.branches WHERE company=$1 AND active ORDER BY id FOR SHARE', [
        company,
      ])
    ).rows.map((r) => r.id)
    requireMatch(isDeepStrictEqual(ids.sort(), branches.map((b) => b.branch).sort()), 'BRANCH_SET')
    const results = []
    for (const b of branches) {
      const scope: [string, string] = [company, b.branch]
      const source = await branchReconciliation(db, scope)
      requireMatch(
        source.reconciled && source.revision === b.revision && isDeepStrictEqual(source.balances, b.totals),
        'CONTROL_MISMATCH',
      )
      requireMatch(
        (
          await db.query(
            `SELECT FROM genx.accounts a JOIN genx.memberships m ON a.company=m.company AND a.id=m.account
 JOIN genx.branches b ON m.company=b.company AND m.branch=b.id
 WHERE a.company=$1 AND b.id=$2 AND a.id=$3 AND a.active AND a.role='Manager' AND m.employed AND NOT m.read_only AND cardinality(m.denied)=0
 AND $4::date=(now() AT TIME ZONE b.timezone)::date AND NOT EXISTS(SELECT FROM genx.book_settings WHERE company=$1 AND branch=$2 AND closed_through>=$4) FOR SHARE`,
            [...scope, b.actor, day],
          )
        ).rowCount,
        'BRANCH_NOT_READY',
      )
      if (!history.length) {
        for (const table of [
          'entries',
          'lots',
          'orders',
          'purchases',
          'reward_events',
          'salary_runs',
          'movements',
          'estimates',
        ]) {
          requireMatch(
            !(await db.query('SELECT FROM genx.' + table + ' WHERE company=$1 AND branch=$2 LIMIT 1', scope))
              .rowCount,
            'TARGET_NOT_EMPTY',
          )
        }
        await post(db, company, day, b)
      }
      results.push({ branch: b.branch, controls: await verify(db, company, b) })
    }
    const persist = action === 'post' || action === 'live'
    if (persist)
      await db.query(
        'INSERT INTO genx.erp_cutovers(company,digest,stage,plan,approval) VALUES($1,$2,$3,$4,$5)',
        [company, digest, action, plan, approval],
      )
    await db.query(persist ? 'COMMIT' : 'ROLLBACK')
    return { action, digest, results }
  } catch (e) {
    await db.query('ROLLBACK')
    throw e
  } finally {
    db.release()
  }
}
