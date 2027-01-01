import { planShape, settings, wallet, history, grantPoints } from './loyalty.ts'
import { availableCredit } from './quotes.ts'
import { z } from 'zod'
import { ensure, type Context } from './stock.ts'

export const accountMigration = {
  version: 11,
  up: `
 CREATE TABLE genx.customer_profiles(
 company text NOT NULL,branch text NOT NULL,party uuid NOT NULL,contact text NOT NULL,phone text NOT NULL,address text NOT NULL,
 consent boolean NOT NULL,version integer NOT NULL DEFAULT 1,
 PRIMARY KEY(company,branch,party),FOREIGN KEY(company,party,branch) REFERENCES genx.memberships);
 CREATE TABLE genx.customer_settings(
 company text NOT NULL,branch text NOT NULL,version integer NOT NULL DEFAULT 1,plan jsonb NOT NULL,statements jsonb NOT NULL,
 PRIMARY KEY(company,branch),FOREIGN KEY(company,branch) REFERENCES genx.branches);
 CREATE TABLE genx.customer_requests(
 company text NOT NULL,branch text NOT NULL,id uuid NOT NULL DEFAULT gen_random_uuid(),party uuid NOT NULL,sale uuid NOT NULL,
 kind text NOT NULL,message text NOT NULL,requested date NOT NULL,reply text,resolved date,reviewer uuid,
 PRIMARY KEY(company,branch,id),FOREIGN KEY(company,party,branch) REFERENCES genx.memberships,
 FOREIGN KEY(company,branch,sale) REFERENCES genx.orders,FOREIGN KEY(company,reviewer) REFERENCES genx.accounts);
 CREATE UNIQUE INDEX pending_request ON genx.customer_requests(company,branch,sale,kind) WHERE resolved IS NULL;
 CREATE TABLE genx.member_sales(
 company text NOT NULL,branch text NOT NULL,sale uuid NOT NULL,party uuid NOT NULL,rule jsonb NOT NULL,redeemed bigint NOT NULL CHECK(redeemed>=0),
 PRIMARY KEY(company,branch,sale),FOREIGN KEY(company,branch,sale) REFERENCES genx.orders,
 FOREIGN KEY(company,party,branch) REFERENCES genx.memberships);
 CREATE TABLE genx.reward_events(
 company text NOT NULL,branch text NOT NULL,seq bigint GENERATED ALWAYS AS IDENTITY PRIMARY KEY,
 party uuid NOT NULL,actor uuid NOT NULL,sale uuid,day date NOT NULL,points bigint NOT NULL CHECK(points<>0),
 kind text NOT NULL CHECK(kind IN ('Award','Redeemed','Restored','Earned','Adjustment')),note text NOT NULL,expires date,reminder date,
 FOREIGN KEY(company,party,branch) REFERENCES genx.memberships,FOREIGN KEY(company,actor) REFERENCES genx.accounts,
 FOREIGN KEY(company,branch,sale) REFERENCES genx.member_sales,CHECK((sale IS NULL)=(kind='Award')),
 CHECK(expires IS NULL OR (expires>=day AND reminder BETWEEN day AND expires AND kind='Award')));
 CREATE INDEX reward_history ON genx.reward_events(company,branch,party,seq);
 CREATE INDEX reward_sale ON genx.reward_events(company,branch,sale);
 CREATE TRIGGER protect_points BEFORE UPDATE OR DELETE OR TRUNCATE ON genx.reward_events FOR EACH STATEMENT EXECUTE FUNCTION genx.reject_audit_edit();
 CREATE TRIGGER protect_member_sales BEFORE UPDATE OR DELETE OR TRUNCATE ON genx.member_sales FOR EACH STATEMENT EXECUTE FUNCTION genx.reject_audit_edit();`,
  down: `DROP TABLE genx.reward_events,genx.member_sales,genx.customer_requests,genx.customer_settings,genx.customer_profiles;`,
}

const message = z.string().trim().min(1).max(300)
const limit = z.int().min(1).max(1000000000)
const revision = z.int().min(0).max(2147483646)
export const memberInputs = {
  saveProfile: z.strictObject({
    version: revision,
    contact: message,
    phone: z
      .string()
      .trim()
      .regex(/^[+]?[0-9 ()-]{7,25}$/)
      .refine((s) => s.replace(/\D/g, '').length >= 7),
    address: z.string().trim().max(300),
    consent: z.boolean(),
  }),
  contactShop: z.strictObject({
    order: z.uuid(),
    kind: z.enum(['Delivery', 'Return', 'Warranty', 'Billing', 'Other']),
    message,
  }),
  replyRequest: z.strictObject({ id: z.uuid(), version: z.literal(1), reply: message }),
  rewardPlan: z.strictObject({
    version: revision,
    plan: planShape,
    statements: z.strictObject({
      customer: z.boolean(),
      sales: z.boolean(),
      accounts: z.boolean(),
      days: z.union([z.literal(0), z.literal(7), z.literal(30), z.literal(90), z.literal(365)]),
    }),
  }),
  awardPoints: z.strictObject({
    party: z.uuid(),
    points: limit,
    note: message,
    expires: z.iso.date().optional(),
    reminder: z.iso.date().optional(),
  }),
}
async function member(ctx: Context, id: string) {
  const { rows } = await ctx.db.query(
    `SELECT name FROM genx.accounts a JOIN genx.memberships m ON m.company=a.company AND m.account=a.id
 WHERE a.company=$1 AND m.branch=$2 AND a.id=$3 AND a.active AND a.role='Customer' AND m.employed`,
    [...ctx.scope, id],
  )
  ensure(rows[0], 'UNKNOWN_CUSTOMER', 404)
  return rows[0].name
}
const cursor = z.uuid()
async function statement(ctx: Context, party: string, query: URLSearchParams) {
  const { statements } = await settings(ctx)
  const access =
    ctx.role === 'Manager' ||
    (ctx.role === 'Customer' && statements.customer) ||
    (ctx.role === 'Sales' && statements.sales) ||
    (ctx.role === 'Accounts' && statements.accounts)
  ensure(access, 'STATEMENT_DISABLED', 403)
  const to = query.get('to') ?? ctx.day
  ensure(z.iso.date().safeParse(to).success && to >= '0002-01-01', 'INVALID_DATE', 400)
  const from =
    query.get('from') ??
    (statements.days
      ? new Date(Date.parse(to) - 86400000 * (statements.days - 1)).toISOString().slice(0, 10)
      : '0001-01-01')
  ensure(
    z.iso.date().safeParse(from).success && z.iso.date().safeParse(to).success && from <= to && to <= ctx.day,
    'INVALID_RANGE',
    400,
  )
  const { rows } = await ctx.db.query(
    `WITH docs AS (
 SELECT i.id,i.day,(i.document->>'balance')::bigint AS amount
 FROM genx.invoices i JOIN genx.orders o ON (i.company,i.branch,i.sale)=(o.company,o.branch,o.id)
 WHERE i.company=$1 AND i.branch=$2 AND o.party=$3
 ), activity AS (
 SELECT id,day,'Invoice' AS kind,id AS invoice,amount AS delta FROM docs
 UNION ALL SELECT p.id,e.day,CASE WHEN e.state='Cleared' THEN 'Receipt' ELSE 'Reversal' END,p.invoice,
 CASE WHEN e.state='Cleared' THEN -p.amount ELSE p.amount END
 FROM genx.payments p JOIN docs d ON d.id=p.invoice JOIN genx.payment_events e
 ON (p.company,p.branch,p.id)=(e.company,e.branch,e.payment)
 WHERE p.company=$1 AND p.branch=$2 AND e.state IN ('Cleared','Reversed')
 UNION ALL SELECT r.id,r.decided,'Return',r.invoice,-(r.credit+r.refund) FROM genx.returns r JOIN docs d ON d.id=r.invoice
 WHERE r.company=$1 AND r.branch=$2 AND r.status='approved'
 UNION ALL SELECT f.id,f.day,'Refund',r.invoice,f.amount FROM genx.refunds f JOIN genx.returns r
 ON (r.company,r.branch,r.id)=(f.company,f.branch,f.request) JOIN docs d ON d.id=r.invoice
 WHERE f.company=$1 AND f.branch=$2
 ), selected AS (
 SELECT id,day,kind,invoice,delta FROM activity WHERE day BETWEEN $4 AND $5
 UNION ALL SELECT NULL::uuid,$4::date,'Opening',NULL::uuid,coalesce(sum(delta),0) FROM activity WHERE day<$4
 )
 SELECT id,day::text,kind,invoice,delta::float8 AS delta FROM selected ORDER BY day,
 CASE kind WHEN 'Opening' THEN 0 WHEN 'Invoice' THEN 1 WHEN 'Receipt' THEN 2 WHEN 'Reversal' THEN 3 WHEN 'Return' THEN 4 ELSE 5 END,id LIMIT 502`,
    [...ctx.scope, party, from, to],
  )
  ensure(rows.length <= 501, 'NARROW_DATE_RANGE', 422)
  const opening = rows.shift().delta
  let closing = opening,
    debit = 0,
    credit = 0
  const items = rows.map(({ delta, ...row }) => {
    closing += delta
    debit += Math.max(0, delta)
    credit += Math.max(0, -delta)
    ensure([closing, debit, credit].every(Number.isSafeInteger), 'NARROW_DATE_RANGE', 422)
    return { ...row, debit: Math.max(0, delta), credit: Math.max(0, -delta), balance: closing }
  })
  return { party, from, to, opening, debit, credit, closing, items }
}

export const memberReads = new Map([
  ['myQuotes', 'viewMember'],
  ['profile', 'viewMember'],
  ['rewards', 'viewMember'],
  ['statements', 'viewMember'],
  ['requests', 'viewMember'],
  ['customers', 'customerDesk'],
  ['customerStatement', 'customerDesk'],
  ['customerRequests', 'customerDesk'],
  ['rewardSettings', 'manageRewards'],
])
export async function memberReport(ctx: Context, name: string, query: URLSearchParams) {
  const { scope, db, actor, role } = ctx
  const own = ['myQuotes', 'profile', 'statements', 'rewards', 'requests'].includes(name)
  ensure(!own || role === 'Customer', 'CUSTOMER_ONLY', 403)
  const staffId = query.get('party')
  const party = own ? actor : staffId
  const valid = !!party && cursor.safeParse(party).success
  const fields =
    name === 'statements' || name === 'customerStatement'
      ? ['from', 'to']
      : name === 'customers'
        ? ['search']
        : ['requests', 'customerRequests', 'myQuotes'].includes(name)
          ? ['id']
          : []
  ensure(
    new Set(query.keys()).size === query.size &&
      [...query.keys()].every(
        (k) => fields.includes(k) || (!own && k === 'party' && valid && name !== 'rewardSettings'),
      ),
    'INVALID_FILTER',
    400,
  )
  if (name === 'rewardSettings') return settings(ctx)
  if (name === 'myQuotes') {
    const id = query.get('id')
    ensure(!query.has('id') || cursor.safeParse(id).success, 'INVALID_QUOTE', 400)
    const result = await db.query(
      `SELECT e.id,e.valid_until::text AS "validUntil",e.snapshot->'grand' AS total,
 e.snapshot->'discount' AS discount,e.snapshot->'charges' AS charges,e.snapshot->'freight' AS freight,
 o.id AS "order",coalesce(a.status,'Approved') AS decision,
 (SELECT jsonb_agg(jsonb_build_object('sku',x->'sku','name',x->'name','qty',x->'qty','price',x->'price','net',x->'net') ORDER BY n)
 FROM jsonb_array_elements(e.snapshot->'lines') WITH ORDINALITY AS l(x,n)) AS lines
 FROM genx.estimates e LEFT JOIN genx.approvals a ON (e.company,e.branch,e.approval)=(a.company,a.branch,a.id)
 LEFT JOIN genx.orders o ON (o.company,o.branch,o.estimate)=(e.company,e.branch,e.id)
 WHERE e.company=$1 AND e.branch=$2 AND e.party=$3 AND ($4::uuid IS NULL OR e.id=$4)
 ORDER BY e.valid_until DESC,e.id LIMIT 101`,
      [...scope, actor, id],
    )
    if (id) {
      ensure(result.rowCount, 'QUOTE_NOT_FOUND', 404)
      return result.rows[0]
    }
    return { items: result.rows.slice(0, 100), more: result.rows.length > 100 }
  }
  if (name === 'customers') {
    const term = query.get('search')?.trim() ?? ''
    ensure(term.length <= 80, 'INVALID_SEARCH', 400)
    const result = await db.query(
      `SELECT a.id,a.name,p.contact,p.phone,p.consent,
 (SELECT coalesce(sum(total-paid),0)::float8 FROM genx.balances b WHERE b.company=m.company AND b.branch=m.branch AND b.party=m.account) AS balance
 FROM genx.accounts a JOIN genx.memberships m ON (a.company,a.id)=(m.company,m.account)
 LEFT JOIN genx.customer_profiles p ON (p.company,p.branch,p.party)=(m.company,m.branch,m.account)
 WHERE a.company=$1 AND m.branch=$2 AND a.role='Customer' AND a.active AND m.employed
 AND ($3::uuid IS NULL OR a.id=$3) AND (strpos(lower(a.name),lower($4))>0 OR strpos(p.phone,$4)>0 OR strpos(lower(p.contact),lower($4))>0)
 ORDER BY a.name,a.id LIMIT 101`,
      [...scope, party, term],
    )
    return { items: result.rows.slice(0, 100), more: result.rows.length > 100 }
  }
  if (name === 'requests' || name === 'customerRequests') {
    const id = query.get('id')
    ensure(!query.has('id') || cursor.safeParse(id).success, 'INVALID_REQUEST', 400)
    const result = await db.query(
      `SELECT id,party,sale AS "order",kind,message,requested::text,reply,resolved::text,
 CASE WHEN resolved IS NULL THEN 1 ELSE 2 END AS version FROM genx.customer_requests
 WHERE company=$1 AND branch=$2 AND ($3::uuid IS NULL OR party=$3) AND ($4::uuid IS NULL OR id=$4)
 ORDER BY resolved IS NULL DESC,requested DESC,id LIMIT 101`,
      [...scope, party, id],
    )
    if (id) {
      ensure(result.rowCount, 'REQUEST_NOT_FOUND', 404)
      return result.rows[0]
    }
    return { items: result.rows.slice(0, 100), more: result.rows.length > 100 }
  }
  ensure(party && valid, 'CUSTOMER_REQUIRED', 400)
  const display = await member(ctx, party)
  if (name === 'statements' || name === 'customerStatement') return statement(ctx, party, query)
  if (name === 'rewards') {
    const { plan } = await settings(ctx)
    const events = await history(ctx, party)
    return {
      ...wallet(events, plan, ctx.day),
      today: ctx.day,
      plan,
      entries: events.slice(-100).reverse(),
      more: events.length > 100,
    }
  }
  const result = await db.query(
    'SELECT version,contact,phone,address,consent FROM genx.customer_profiles WHERE company=$1 AND branch=$2 AND party=$3',
    [...scope, party],
  )
  const credit = await availableCredit(ctx, party)
  return {
    id: party,
    name: display,
    branch: scope[1],
    ...(result.rows[0] ?? { version: 0, contact: display, phone: '', address: '', consent: false }),
    credit: {
      enabled: credit.enabled,
      limit: credit.limit,
      used: credit.used,
      overdue: credit.overdue,
      available: credit.available,
      days: credit.days,
    },
  }
}

export async function changeMember(ctx: Context, name: string, data: unknown) {
  const { actor, day, db, scope } = ctx
  const input = memberInputs[name as keyof typeof memberInputs].parse(data)
  if ('contact' in input) {
    ensure(ctx.role === 'Customer', 'CUSTOMER_ONLY', 403)
    const save = await db.query(
      `INSERT INTO genx.customer_profiles(company,branch,party,contact,phone,address,consent)
 SELECT $1,$2,$3,$4,$5,$6,$7 WHERE $8::int=0 OR EXISTS(SELECT 1 FROM genx.customer_profiles WHERE company=$1 AND branch=$2 AND party=$3 AND version=$8)
 ON CONFLICT(company,branch,party) DO UPDATE SET contact=$4,phone=$5,address=$6,consent=$7,version=genx.customer_profiles.version+1 WHERE genx.customer_profiles.version=$8 RETURNING version`,
      [...scope, actor, input.contact, input.phone, input.address, input.consent, input.version],
    )
    ensure(save.rowCount, 'STALE_PROFILE')
    return { id: actor, version: input.version + 1 }
  }
  if ('plan' in input) {
    ensure(input.version === (await settings(ctx)).version, 'STALE_REWARD_POLICY')
    await db.query(
      `INSERT INTO genx.customer_settings(company,branch,plan,statements) VALUES($1,$2,$3,$4)
 ON CONFLICT(company,branch) DO UPDATE SET plan=$3,statements=$4,version=genx.customer_settings.version+1`,
      [...scope, input.plan, input.statements],
    )
    return { id: scope[1], version: input.version + 1 }
  }
  if ('points' in input) {
    await member(ctx, input.party)
    ensure(!input.expires || input.expires >= day, 'EXPIRED_GRANT', 422)
    const reminder = input.reminder ?? input.expires
    ensure(
      !reminder || (input.expires && reminder >= day && reminder <= input.expires),
      'INVALID_REMINDER',
      422,
    )
    await grantPoints(ctx, input.party, input.points, input.note, input.expires, reminder)
    return { id: input.party, amount: input.points }
  }
  if ('order' in input) {
    ensure(ctx.role === 'Customer', 'CUSTOMER_ONLY', 403)
    const result = await db.query(
      `INSERT INTO genx.customer_requests(company,branch,sale,party,kind,message,requested)
 SELECT company,branch,id,party,$5,$6,$7 FROM genx.orders WHERE company=$1 AND branch=$2 AND id=$3 AND party=$4
 ON CONFLICT DO NOTHING RETURNING id`,
      [...scope, input.order, actor, input.kind, input.message, day],
    )
    ensure(result.rowCount, 'ORDER_MISSING_OR_PENDING')
    return { id: result.rows[0].id, version: 1 }
  }
  const response = await db.query(
    `UPDATE genx.customer_requests SET resolved=$4,reply=$5,reviewer=$6
 WHERE company=$1 AND branch=$2 AND id=$3 AND resolved IS NULL RETURNING id`,
    [...scope, input.id, day, input.reply, actor],
  )
  ensure(response.rowCount, 'REQUEST_CLOSED_OR_MISSING')
  return { id: input.id, version: 2 }
}
