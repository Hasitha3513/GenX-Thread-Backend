import { z } from 'zod'
import { ensure, type Context } from './stock.ts'
import { lkr } from './pricing.ts'
import type { Policy } from './books.ts'

export const paymentMigration = {
  version: 8,
  up: `
 CREATE TABLE genx.payments(
 company text NOT NULL, branch text NOT NULL,id uuid NOT NULL DEFAULT gen_random_uuid(),
 invoice uuid,purchase uuid,CHECK(num_nonnulls(invoice,purchase)=1),FOREIGN KEY(company,branch,purchase) REFERENCES genx.purchases,actor uuid NOT NULL,day date NOT NULL,amount bigint NOT NULL CHECK(amount>0),
 method text NOT NULL CHECK(method IN ('Cash','Bank transfer','Cheque')), reference text,
 PRIMARY KEY(company,branch,id),FOREIGN KEY(company,branch,invoice) REFERENCES genx.invoices,
 FOREIGN KEY(company,actor) REFERENCES genx.accounts,
 UNIQUE(company,method,reference), CHECK((method='Cash')=(reference IS NULL)),CHECK(reference IS NULL OR length(reference)>=2));
 CREATE INDEX payment_days ON genx.payments(company,branch,day DESC,id);
 CREATE INDEX payments_invoice ON genx.payments(company,branch,invoice);
 CREATE INDEX payments_purchase ON genx.payments(company,branch,purchase);
 CREATE TABLE genx.payment_events(
 company text NOT NULL,branch text NOT NULL,payment uuid NOT NULL,actor uuid NOT NULL,
 day date NOT NULL,version integer NOT NULL,state text NOT NULL,note text NOT NULL,
 created_at timestamptz NOT NULL DEFAULT now(),
 PRIMARY KEY(company,branch,payment,version),FOREIGN KEY(company,branch,payment) REFERENCES genx.payments,
 FOREIGN KEY(company,actor) REFERENCES genx.accounts,
 CHECK(state IN ('Pending','Cleared','Returned','Reversed')));
 CREATE TABLE genx.cash_closings(
 company text NOT NULL,branch text NOT NULL,id uuid NOT NULL DEFAULT gen_random_uuid(),
 actor uuid NOT NULL,day date NOT NULL,amount bigint NOT NULL,
 PRIMARY KEY(company,branch,id), UNIQUE(company,branch,day),
 FOREIGN KEY(company,branch) REFERENCES genx.branches,FOREIGN KEY(company,actor) REFERENCES genx.accounts);
 CREATE INDEX payment_event_days ON genx.payment_events(company,branch,day);
 CREATE VIEW genx.current_payments AS
 SELECT p.*,e.state,e.version,e.day AS changed FROM genx.payments p
 JOIN LATERAL (SELECT state,version,day FROM genx.payment_events WHERE company=p.company AND branch=p.branch AND payment=p.id ORDER BY version DESC LIMIT 1) e ON true;
 CREATE VIEW genx.payables AS
 SELECT b.company,b.branch,b.id AS purchase,b.supplier,b.total,
 coalesce(sum(p.amount) FILTER(WHERE p.state='Cleared'),0)::bigint AS paid,
 coalesce(sum(p.amount) FILTER(WHERE p.state='Pending'),0)::bigint AS pending
 FROM genx.purchases b LEFT JOIN genx.current_payments p ON (b.company,b.branch,b.id)=(p.company,p.branch,p.purchase)
 WHERE b.status='Received' GROUP BY b.company,b.branch,b.id;
 CREATE VIEW genx.balances AS
 SELECT i.company,i.branch,i.id AS invoice,i.sale,i.day,o.party,o.estimate,(i.document->>'balance')::bigint AS total,
 coalesce(sum(p.amount) FILTER(WHERE p.state='Cleared'),0)::bigint AS paid,
 coalesce(sum(p.amount) FILTER(WHERE p.state='Pending'),0)::bigint AS pending
 FROM genx.invoices i JOIN genx.orders o ON (i.company,i.branch,i.sale)=(o.company,o.branch,o.id)
 LEFT JOIN genx.current_payments p ON (i.company,i.branch,i.id)=(p.company,p.branch,p.invoice)
 GROUP BY i.company,i.branch,i.id,o.party,o.estimate;
 CREATE TRIGGER protect_payments BEFORE UPDATE OR DELETE OR TRUNCATE ON genx.payments FOR EACH STATEMENT EXECUTE FUNCTION genx.reject_audit_edit();
 CREATE TRIGGER protect_payment_events BEFORE UPDATE OR DELETE OR TRUNCATE ON genx.payment_events FOR EACH STATEMENT EXECUTE FUNCTION genx.reject_audit_edit();
 CREATE TRIGGER protect_closings BEFORE UPDATE OR DELETE OR TRUNCATE ON genx.cash_closings FOR EACH STATEMENT EXECUTE FUNCTION genx.reject_audit_edit();`,
  down: `DROP VIEW genx.balances,genx.payables,genx.current_payments;
 DROP TABLE genx.payment_events,genx.payments,genx.cash_closings;`,
}
const note = z.string().trim().min(1).max(200)
const amount = lkr.min(1)
const tender = {
  amount,
  expectedAvailable: amount,
  method: z.enum(['Cash', 'Bank transfer', 'Cheque']),
  reference: z
    .string()
    .trim()
    .min(2)
    .max(80)
    .regex(/^[a-z0-9 _./-]+$/i)
    .optional(),
}
export const paymentInputs = {
  payout: z.strictObject({ purchase: z.uuid(), ...tender }),
  receipt: z.strictObject({ invoice: z.uuid(), ...tender }),
  settle: z.strictObject({
    id: z.uuid(),
    version: z.int().positive(),
    decision: z.enum(['Clear', 'Return', 'Reverse']),
    note,
  }),
  closeCash: z.strictObject({ day: z.iso.date(), counted: lkr }),
}
export async function cash(ctx: Context, day: string) {
  const result = await ctx.db.query(
    `SELECT coalesce(sum(CASE WHEN debit='Cash' THEN amount ELSE -amount END),0)::float8 AS expected,
 EXISTS(SELECT 1 FROM genx.cash_closings WHERE company=$1 AND branch=$2 AND day=$3) AS closed
 FROM genx.entries WHERE company=$1 AND branch=$2 AND day=$3 AND (credit='Cash' OR debit='Cash')`,
    [...ctx.scope, day],
  )
  return { day, ...result.rows[0] }
}
export async function paymentReport(ctx: Context, name: string, query: URLSearchParams) {
  const { db, scope, role, actor } = ctx
  if (name === 'cash') {
    const day = query.get('day') ?? ctx.day
    ensure(
      query.size <= 1 &&
        (!query.size || query.has('day')) &&
        z.iso.date().safeParse(day).success &&
        day <= ctx.day,
      'INVALID_DAY',
      400,
    )
    return cash(ctx, day)
  }
  if (name === 'paymentHistory') {
    const id = query.get('id')
    ensure(query.size === 1 && id && z.uuid().safeParse(id).success, 'INVALID_PAYMENT', 400)
    const result = await db.query(
      `SELECT p.id,p.invoice,p.purchase,p.reference,p.amount::float8 AS amount,p.method,
 e.day::text,e.version,e.actor,e.note,e.state,e.created_at
 FROM genx.payments p JOIN genx.payment_events e ON (p.company,p.branch,p.id)=(e.company,e.branch,e.payment)
 WHERE p.company=$1 AND p.branch=$2 AND p.id=$3 ORDER BY e.version`,
      [...scope, id],
    )
    ensure(result.rowCount, 'PAYMENT_NOT_FOUND', 404)
    return { items: result.rows }
  }
  if (name === 'payables') {
    const purchase = query.get('purchase')
    ensure(!query.size || (query.size === 1 && z.uuid().safeParse(purchase).success), 'INVALID_PURCHASE', 400)
    const result = await db.query(
      `SELECT purchase,supplier,total::float8 AS total,paid::float8 AS paid,pending::float8 AS pending,
 (total-paid)::float8 AS balance,(total-paid-pending)::float8 AS available FROM genx.payables
 WHERE company=$1 AND branch=$2 AND ($3::uuid IS NULL OR purchase=$3) ORDER BY purchase LIMIT 501`,
      [...scope, purchase],
    )
    ensure(result.rows.length <= 500, 'NARROW_FILTER', 422)
    return { items: result.rows }
  }
  if (name === 'statement') {
    const date = query.get('day') ?? ctx.day
    ensure(
      !query.size ||
        (query.size === 1 && query.has('day') && z.iso.date().safeParse(date).success && date <= ctx.day),
      'INVALID_DAY',
      400,
    )
    const { rows } = await db.query(
      `SELECT p.method,e.state,count(*)::int AS count,
 coalesce(sum(p.amount) FILTER(WHERE p.invoice IS NOT NULL),0)::text AS receipts,
 coalesce(sum(p.amount) FILTER(WHERE p.purchase IS NOT NULL),0)::text AS payouts
 FROM genx.payment_events e JOIN genx.payments p ON (e.company,e.branch,e.payment)=(p.company,p.branch,p.id)
 WHERE e.company=$1 AND e.branch=$2 AND e.day=$3 GROUP BY p.method,e.state ORDER BY p.method,e.state`,
      [...scope, date],
    )
    return { day: date, items: rows }
  }
  const purchase = query.get('purchase')
  const id = query.get('invoice')
  const party = query.get('party')
  ensure(
    !query.size ||
      (query.size === 1 &&
        z.uuid().safeParse(id ?? party ?? (name === 'payments' && role !== 'Customer' ? purchase : null))
          .success),
    'INVALID_FILTER',
    400,
  )
  if (role === 'Customer' && party) ensure(party === actor, 'OWN_STATEMENT_ONLY', 403)
  const values = [...scope, id, role === 'Customer' ? actor : party]
  if (name === 'payments') {
    const { rows } = await db.query(
      `SELECT p.id,p.invoice,p.purchase,CASE WHEN $5::boolean THEN p.reference END AS reference,p.day::text,p.method,p.amount::float8 AS amount,p.state,p.version,p.changed::text
 FROM genx.current_payments p LEFT JOIN genx.invoices i ON (p.company,p.branch,p.invoice)=(i.company,i.branch,i.id)
 LEFT JOIN genx.orders o ON (o.company,o.branch,o.id)=(i.company,i.branch,i.sale)
 WHERE p.company=$1 AND p.branch=$2 AND ($3::uuid IS NULL OR p.invoice=$3) AND ($4::uuid IS NULL OR o.party=$4)
 AND (p.purchase IS NULL OR $5::boolean) AND ($6::uuid IS NULL OR p.purchase=$6)
 ORDER BY p.day DESC,p.id LIMIT 501`,
      [...values, role !== 'Customer', purchase],
    )
    ensure(rows.length <= 500, 'NARROW_FILTER', 422)
    return { items: rows }
  }
  const { rows } = await db.query(
    `SELECT invoice,sale,day::text,party,credited::float8 AS credited,refundable::float8 AS refunds,total::float8 AS total,paid::float8 AS paid,pending::float8 AS pending,
 (total-paid)::float8 AS balance,(total-paid-pending)::float8 AS available FROM genx.balances
 WHERE company=$1 AND branch=$2 AND ($3::uuid IS NULL OR invoice=$3) AND ($4::uuid IS NULL OR party=$4)
 ORDER BY day DESC,invoice LIMIT 501`,
    values,
  )
  ensure(rows.length <= 500, 'NARROW_FILTER', 422)
  return { items: rows }
}
export async function pay(ctx: Context, name: string, data: unknown, policy: Policy, courier=false) {
  const { db, scope, actor, day } = ctx
  if (name === 'closeCash') {
    const input = paymentInputs.closeCash.parse(data)
    ensure(input.day <= day, 'FUTURE_DAY')
    const record = await cash(ctx, input.day)
    ensure(!record.closed && record.expected === input.counted, 'CHECK_CASH')
    const result = await db.query(
      'INSERT INTO genx.cash_closings(company,branch,actor,day,amount) VALUES($1,$2,$3,$4,$5) RETURNING id',
      [...scope, actor, input.day, input.counted],
    )
    return { id: result.rows[0].id, ...record, closed: true }
  }
  ensure(!policy.through || day > policy.through, 'PERIOD_CLOSED')
  const input = paymentInputs[name as 'receipt' | 'settle' | 'payout'].parse(data)
  let supplier = false
  let id: string,
    invoice: string,
    method: string,
    amount: number,
    state: string,
    note: string,
    version: number
  if ('method' in input) {
    supplier = 'purchase' in input
    invoice = 'purchase' in input ? input.purchase : input.invoice
    amount = input.amount
    method = input.method
    ensure(courier||ctx.role !== 'Sales' || method === 'Cash', 'ACCOUNTS_REQUIRED', 403)
    ensure(!supplier || ctx.role === 'Manager' || ctx.role === 'Accounts', 'ACCOUNTS_REQUIRED', 403)
    ensure(courier?policy.tenders.online.includes('Pay on delivery'):policy.tenders.receipts.includes(input.method), 'TENDER_DISABLED')
    const ref = input.reference?.toUpperCase().replace(/\s+/g, '')
    ensure(
      method === 'Cash' ? ref === undefined : !!ref && ref.length >= 2 && /[A-Z0-9]/.test(ref),
      'CHECK_REFERENCE',
      422,
    )
    // Only the two schema-validated document types determine SQL identifiers.
    const source = supplier ? 'purchases' : 'invoices'
    const field = supplier ? 'purchase' : 'invoice'
    const inserted = await db.query(
      `INSERT INTO genx.payments(company,branch,actor,${field},day,method,amount,reference)
 SELECT company,branch,$4,id,$5,$6,$7,$8 FROM genx.${source} WHERE company=$1 AND branch=$2 AND id=$3 ${supplier ? "AND status='Received'" : ''}
 ON CONFLICT DO NOTHING RETURNING id`,
      [...scope, invoice, actor, day, method, amount, ref],
    )
    ensure(inserted.rowCount, 'UNKNOWN_INVOICE_OR_DUPLICATE_REFERENCE')
    id = inserted.rows[0].id
    state = method === 'Cheque' ? 'Pending' : 'Cleared'
    note = method
    version = 1
  } else {
    const { rows } = await db.query(
      'SELECT *,amount::float8 AS value FROM genx.current_payments WHERE company=$1 AND branch=$2 AND id=$3',
      [...scope, input.id],
    )
    const p = rows[0]
    ensure(p, 'PAYMENT_NOT_FOUND', 404)
    ensure(p.version === input.version, 'STALE_PAYMENT')
    const cod=await db.query('SELECT 1 FROM genx.deliveries WHERE company=$1 AND branch=$2 AND receipt=$3',[...scope,input.id])
    ensure(!cod.rowCount,'DELIVERY_RECEIPT_LOCKED')
    ensure(p.actor !== actor, 'INDEPENDENT_REVIEW_REQUIRED', 403)
    ensure(
      input.decision === 'Reverse' ? p.state === 'Cleared' : p.state === 'Pending',
      'INVALID_PAYMENT_STATE',
    )
    id = input.id
    supplier = !!p.purchase
    invoice = p.purchase ?? p.invoice
    method = p.method
    amount = p.value
    state = input.decision === 'Clear' ? 'Cleared' : input.decision === 'Return' ? 'Returned' : 'Reversed'
    note = input.note
    version = p.version + 1
  }
  if (!courier && method === 'Cash') {
    const drawer = await cash(ctx, day)
    ensure(!drawer.closed, 'CASH_CLOSED')
    const outgoing = supplier === (state === 'Cleared')
    ensure(!outgoing || drawer.expected >= amount, 'INSUFFICIENT_CASH')
  }
  const { rows } = await db.query(
    `SELECT ${supplier ? 'purchase' : 'estimate'},(total-paid)::float8 AS balance,(total-paid-pending)::float8 AS free FROM genx.${supplier ? 'payables' : 'balances'}
 WHERE company=$1 AND branch=$2 AND ${supplier ? 'purchase' : 'invoice'}=$3`,
    [...scope, invoice],
  )
  const row = rows[0]
  ensure(row, 'DOCUMENT_NOT_FOUND', 404)
  if ('method' in input) ensure(input.expectedAvailable === row.free && amount <= row.free, 'BALANCE_CHANGED')
  await db.query(
    `INSERT INTO genx.payment_events(company,branch,payment,actor,day,version,state,note)
 VALUES($1,$2,$3,$4,$5,$6,$7,$8)`,
    [...scope, id, actor, day, version, state, note],
  )
  // Pending payments reserve capacity only. Clearance and reversal affect both books and credit.
  const delta = state === 'Cleared' ? amount : state === 'Reversed' ? -amount : 0
  if (!supplier && delta<0) {
    const applied=await db.query('SELECT paid::float8 AS paid,refundable::float8 AS refunds FROM genx.balances WHERE company=$1 AND branch=$2 AND invoice=$3',[...scope,invoice])
    ensure(applied.rows[0].paid>=applied.rows[0].refunds,'RETURN_ALREADY_APPLIED')
  }
  if (delta) {
    const asset = courier?'Agent cash':method === 'Cash' ? 'Cash' : 'Bank'
    const control = supplier ? 'Trade payables' : 'Receivables'
    const inbound = delta > 0 !== supplier
    const debit = inbound ? asset : control
    const credit = inbound ? control : asset
    await db.query(
      `INSERT INTO genx.entries(company,branch,day,actor,source,ref,debit,credit,amount,note)
 VALUES($1,$2,$3,$4,'Payment',$5,$6,$7,$8,$9)`,
      [...scope, day, actor, id, debit, credit, amount, note],
    )
    if (!supplier)
      await db.query(
        `UPDATE genx.credit_exposure SET outstanding=outstanding-$4 WHERE company=$1 AND branch=$2 AND estimate=$3 AND NOT released`,
        [...scope, row.estimate, delta],
      )
  }
  return {
    id,
    ...(supplier ? { purchase: invoice } : { invoice }),
    method,
    amount,
    day,
    state,
    version,
    balance: row.balance - delta,
    available:
      row.free + (state === 'Returned' || state === 'Reversed' ? amount : version === 1 ? -amount : 0),
  }
}
