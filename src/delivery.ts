import { ensure, version, qty, type Context } from './stock.ts'
import { z } from 'zod'
import type { Policy } from './books.ts'
import { lkr } from './pricing.ts'
import { sell } from './sales.ts'
import { cash, pay } from './payments.ts'

export const deliveryMigration = {
  version: 10,
  up: `
 CREATE TABLE genx.deliveries(
 company text NOT NULL,branch text NOT NULL,sale uuid NOT NULL,agent uuid NOT NULL,
 area text NOT NULL,capacity int NOT NULL CHECK(capacity>0),
 state text NOT NULL CHECK(state IN ('Assigned','Accepted','En route','Failed','Delivered')),
 version integer NOT NULL DEFAULT 1,completed date,receipt uuid, collected bigint NOT NULL DEFAULT 0,
 remitted date,receiver uuid,PRIMARY KEY(company,branch,sale),
 FOREIGN KEY(company,branch,sale) REFERENCES genx.orders,
 FOREIGN KEY(company,agent) REFERENCES genx.accounts,
 FOREIGN KEY(company,branch,receipt) REFERENCES genx.payments,
 FOREIGN KEY(company,receiver) REFERENCES genx.accounts,
 CHECK((state='Delivered')=(completed IS NOT NULL)),CHECK((receipt IS NOT NULL)=(collected>0)),
 CHECK(receiver<>agent),UNIQUE(company,branch,receipt));
 CREATE INDEX stops_by_agent ON genx.deliveries(company,branch,agent,state);
 CREATE TABLE genx.delivery_events(
 company text NOT NULL,branch text NOT NULL,sale uuid NOT NULL,agent uuid NOT NULL,actor uuid NOT NULL,
 version integer NOT NULL,day date NOT NULL,event text NOT NULL,detail jsonb NOT NULL,created_at timestamptz NOT NULL DEFAULT now(),
 PRIMARY KEY(company,branch,sale,version), FOREIGN KEY(company,branch,sale) REFERENCES genx.deliveries,
 FOREIGN KEY(company,agent) REFERENCES genx.accounts,FOREIGN KEY(company,actor) REFERENCES genx.accounts);
 CREATE TABLE genx.agent_plans(
 company text NOT NULL,branch text NOT NULL,agent uuid NOT NULL,month text NOT NULL,
 target bigint NOT NULL,rate integer NOT NULL,bonus bigint NOT NULL,version integer NOT NULL DEFAULT 1,
 PRIMARY KEY(company,branch,agent,month),FOREIGN KEY(company,agent) REFERENCES genx.accounts,
 FOREIGN KEY(company,branch) REFERENCES genx.branches);
 CREATE TABLE genx.agent_payouts(
 company text NOT NULL,branch text NOT NULL,id uuid DEFAULT gen_random_uuid(),agent uuid NOT NULL,month text NOT NULL,
 amount bigint NOT NULL CHECK(amount>0),day date NOT NULL,actor uuid NOT NULL,snapshot jsonb NOT NULL,
 PRIMARY KEY(company,branch,id),FOREIGN KEY(company,actor) REFERENCES genx.accounts,
 FOREIGN KEY(company,branch,agent,month) REFERENCES genx.agent_plans,CHECK(agent<>actor));
 CREATE TRIGGER protect_trips BEFORE UPDATE OR DELETE OR TRUNCATE ON genx.delivery_events FOR EACH STATEMENT EXECUTE FUNCTION genx.reject_audit_edit();
 CREATE TRIGGER protect_agent_payouts BEFORE UPDATE OR DELETE OR TRUNCATE ON genx.agent_payouts FOR EACH STATEMENT EXECUTE FUNCTION genx.reject_audit_edit();
 `,
  down: `DROP TABLE genx.agent_payouts,genx.agent_plans,genx.delivery_events,genx.deliveries;`,
}
const label = z.string().trim().min(1).max(140)
const period = { agent: z.uuid(), month: z.string().regex(/^\d{4}-(0[1-9]|1[0-2])$/) }
const change = { id: z.uuid(), version }
const proof = z.string().trim().min(3).max(160)
export const deliveryInputs = {
  assign: z.strictObject({
    id: z.uuid(),
    version: z.int().nonnegative(),
    agent: z.uuid(),
    area: label,
    capacity: qty,
  }),
  accept: z.strictObject(change),
  prepare: z.strictObject(change),
  dispatch: z.strictObject(change),
  failDelivery: z.strictObject({ ...change, reason: label }),
  partial: z.strictObject({ ...change, sku: label, qty, signature: proof }),
  deliver: z.strictObject({ ...change, collected: lkr, signature: proof }),
  remit: z.strictObject({ ...change, amount: lkr.min(1) }),
  agentPlan: z.strictObject({
    ...period,
    version: z.int().nonnegative(),
    target: lkr.min(1),
    rateBps: z.int().min(0).max(10000),
    bonus: lkr,
  }),
  agentPayout: z.strictObject({ ...period, amount: lkr.min(1) }),
}

async function activeAgent(ctx: Context, agent: string) {
  const result = await ctx.db.query(
    `SELECT a.id FROM genx.accounts a JOIN genx.memberships m ON m.company=a.company AND m.account=a.id
 WHERE a.company=$1 AND m.branch=$2 AND a.id=$3 AND a.role='Agent' AND a.active AND m.employed FOR SHARE`,
    [...ctx.scope, agent],
  )
  ensure(result.rowCount, 'AGENT_UNAVAILABLE', 404)
}
type Item = { sku: string; qty: number; price: number; name: string; size: string }

async function earnings(ctx: Context, agent: string, month: string) {
  const { rows } = await ctx.db.query(
    `WITH weighted AS (
 SELECT d.sale,t.agent,t.version,coalesce((t.detail->>'weight')::numeric,0) AS weight,
 (i.document->>'merchandise')::numeric - (SELECT coalesce(sum((r.details->>'net')::numeric),0) FROM genx.returns r
 WHERE r.company=d.company AND r.branch=d.branch AND r.invoice=i.id AND r.status='approved') AS net
 FROM genx.deliveries d JOIN genx.invoices i ON (i.company,i.branch,i.sale)=(d.company,d.branch,d.sale)
 JOIN genx.balances b ON (b.company,b.branch,b.invoice)=(i.company,i.branch,i.id)
 JOIN genx.delivery_events t ON (d.company,d.branch,d.sale)=(t.company,t.branch,t.sale)
 WHERE d.company=$1 AND d.branch=$2 AND d.state='Delivered' AND b.total=b.paid AND d.remitted IS NOT NULL
 AND to_char(d.completed,'YYYY-MM')=$4 AND t.event IN ('partial','deliver')
 ), shares AS (
 SELECT *,sum(weight) OVER(PARTITION BY sale ORDER BY version) AS cumulative,sum(weight) OVER(PARTITION BY sale) AS basis FROM weighted
 )
 SELECT sale, sum(round(net*cumulative/basis)-round(net*(cumulative-weight)/basis))::float8 AS net
 FROM shares WHERE agent=$3 GROUP BY sale ORDER BY sale`,
    [...ctx.scope, agent, month],
  )
  const plans = await ctx.db.query(
    `SELECT target::float8 AS target,rate AS "rateBps",bonus::float8 AS bonus,version,
 (SELECT coalesce(sum(amount),0)::float8 FROM genx.agent_payouts WHERE company=$1 AND branch=$2 AND agent=$3 AND month=$4) AS paid
 FROM genx.agent_plans WHERE company=$1 AND branch=$2 AND agent=$3 AND month=$4`,
    [...ctx.scope, agent, month],
  )
  // Use the sales workspace defaults until the first explicit plan or payout.
  const plan = plans.rows[0] ?? { version: 0, target: 1000000, rateBps: 200, bonus: 10000, paid: 0 }
  const sales = rows.reduce((n, r) => n + r.net, 0)
  ensure(Number.isSafeInteger(sales), 'INVALID_SALES')
  const commission = Number((BigInt(sales) * BigInt(plan.rateBps) + 5000n) / 10000n)
  const incentive = sales >= plan.target ? plan.bonus : 0
  return {
    agent,
    month,
    ...plan,
    sales,
    commission,
    incentive,
    balance: commission + incentive - plan.paid,
    items: rows,
  }
}
export async function deliveryReport(ctx: Context, name: string, query: URLSearchParams) {
  const { db, scope, role, actor } = ctx
  if (name === 'dispatchQueue') {
    ensure(!query.size, 'INVALID_QUEUE', 400)
    const queue = await db.query(
      `SELECT o.id,o.status,o.detail->>'address' AS address,e.snapshot->'grand' AS total,0 AS version
 FROM genx.orders o JOIN genx.estimates e ON (o.company,o.branch,o.estimate)=(e.company,e.branch,e.id)
 WHERE o.company=$1 AND o.branch=$2 AND o.status IN ('placed','ready','invoiced') AND o.detail->>'delivery'='Delivery'
 AND NOT EXISTS(SELECT 1 FROM genx.deliveries d WHERE d.company=o.company AND d.branch=o.branch AND d.sale=o.id)
 ORDER BY o.created_at,o.id LIMIT 101`,
      scope,
    )
    return { items: queue.rows.slice(0, 100), more: queue.rows.length > 100 }
  }
  if (name === 'deliveryHistory') {
    const id = query.get('id')
    ensure(query.size === 1 && id && z.uuid().safeParse(id).success, 'INVALID_STOP', 400)
    const log = await db.query(
      `SELECT event,version,day::text,agent,actor,detail-'weight' AS detail,created_at
 FROM genx.delivery_events WHERE company=$1 AND branch=$2 AND sale=$3 ORDER BY version`,
      [...scope, id],
    )
    ensure(log.rowCount, 'STOP_NOT_FOUND', 404)
    return { items: log.rows }
  }
  if (name === 'settlements') {
    const date = query.get('day') ?? ctx.day
    ensure(
      (!query.size || (query.size === 1 && query.has('day'))) &&
        z.iso.date().safeParse(date).success &&
        date <= ctx.day,
      'INVALID_DAY',
      400,
    )
    const records = await db.query(
      `SELECT sale AS id,agent,collected::float8 AS amount,completed::text,remitted::text,receiver,version
 FROM genx.deliveries WHERE company=$1 AND branch=$2 AND collected>0 AND (completed=$3 OR remitted=$3 OR remitted IS NULL)
 ORDER BY completed,sale`,
      [...scope, date],
    )
    const payouts = await db.query(
      `SELECT id,agent,month,actor,amount::float8 AS amount FROM genx.agent_payouts WHERE company=$1 AND branch=$2 AND day=$3 ORDER BY id`,
      [...scope, date],
    )
    return { day: date, items: records.rows, payouts: payouts.rows }
  }
  if (name === 'earnings') {
    ensure(['Manager', 'Accounts', 'Agent'].includes(role), 'EARNINGS_DENIED', 403)
    const month = query.get('month') ?? ctx.day.slice(0, 7)
    const agent = query.get('agent') ?? actor
    ensure(
      [...query.keys()].every((k) => k === 'month' || k === 'agent') &&
        query.size === new Set(query.keys()).size &&
        z.strictObject(period).safeParse({ month, agent }).success,
      'INVALID_PERIOD',
      400,
    )
    ensure(role !== 'Agent' || agent === actor, 'OWN_EARNINGS_ONLY', 403)
    return earnings(ctx, agent, month)
  }
  const id = query.get('id')
  ensure(!query.size || (query.size === 1 && id && z.uuid().safeParse(id).success), 'INVALID_STOP', 400)
  const { rows } = await db.query(
    `SELECT d.sale AS id,d.agent,d.area,d.capacity,d.state,d.version,d.collected::float8 AS collected,d.remitted::text,
 o.status,CASE WHEN $4 OR d.state<>'Delivered' THEN o.detail->>'name' END AS name,
 CASE WHEN $4 OR d.state<>'Delivered' THEN o.detail->>'phone' END AS phone,
 CASE WHEN $4 OR d.state<>'Delivered' THEN o.detail->>'address' END AS address,
 coalesce(b.total-b.paid,(e.snapshot->>'grand')::bigint)::float8 AS outstanding,coalesce(b.pending,0)::float8 AS pending,
 (SELECT t.detail->>'reason' FROM genx.delivery_events t WHERE t.company=d.company AND t.branch=d.branch AND t.sale=d.sale AND t.event='failDelivery' ORDER BY t.version DESC LIMIT 1) AS failure,
 o.detail->>'method' AS method,e.snapshot->'grand' AS total,
 (SELECT jsonb_agg(jsonb_build_object('sku',x->>'sku','qty',x->'qty','name',x->>'name','size',x->>'size',
 'remaining',(x->>'qty')::int-(SELECT coalesce(sum((t.detail->>'qty')::int),0) FROM genx.delivery_events t WHERE t.company=d.company AND t.branch=d.branch AND t.sale=d.sale AND t.event='partial' AND t.detail->>'sku'=x->>'sku')))
 FROM jsonb_array_elements(e.snapshot->'lines') x) AS lines
 FROM genx.deliveries d JOIN genx.orders o ON (o.company,o.branch,o.id)=(d.company,d.branch,d.sale)
 JOIN genx.estimates e ON (e.company,e.branch,e.id)=(o.company,o.branch,o.estimate)
 LEFT JOIN genx.balances b ON (b.company,b.branch,b.sale)=(o.company,o.branch,o.id)
 WHERE d.company=$1 AND d.branch=$2 AND ($3::uuid IS NULL OR d.sale=$3)
 AND ($4::boolean OR (d.agent=$5 AND o.status<>'cancelled')) AND ($3 IS NOT NULL OR (o.status<>'cancelled' AND d.remitted IS NULL))
 ORDER BY d.area,d.sale LIMIT 501`,
    [...scope, id, role !== 'Agent', actor],
  )
  if (id) {
    ensure(rows.length, 'STOP_NOT_FOUND', 404)
    return rows[0]
  }
  ensure(rows.length <= 500, 'NARROW_FILTER', 422)
  return { items: rows }
}

async function book(ctx: Context, id: string, debit: string, credit: string, amount: number) {
  await ctx.db.query(
    `INSERT INTO genx.entries(company,branch,day,actor,source,ref,debit,credit,amount,note)
 VALUES($1,$2,$3,$4,'Delivery',$5,$6,$7,$8,'Agent settlement')`,
    [...ctx.scope, ctx.day, ctx.actor, id, debit, credit, amount],
  )
}

export async function deliver(ctx: Context, name: string, data: unknown, policy: Policy) {
  const { db, scope, actor, day, role } = ctx
  const input = deliveryInputs[name as keyof typeof deliveryInputs].parse(data)
  if ('month' in input) {
    await activeAgent(ctx, input.agent)
    const record = await earnings(ctx, input.agent, input.month)
    ensure(actor !== input.agent, 'SELF_SETTLEMENT', 403)
    if ('target' in input) {
      ensure(record.version === input.version && !record.paid, 'STALE_OR_PAID_PLAN')
      await db.query(
        `INSERT INTO genx.agent_plans(company,branch,agent,month,target,rate,bonus) VALUES($1,$2,$3,$4,$5,$6,$7)
 ON CONFLICT(company,branch,agent,month) DO UPDATE SET target=$5,rate=$6,bonus=$7,version=genx.agent_plans.version+1`,
        [...scope, input.agent, input.month, input.target, input.rateBps, input.bonus],
      )
      return { id: input.agent, version: input.version + 1 }
    }
    const commission = await db.query(`SELECT 1 FROM genx.employees e JOIN genx.shifts s
      ON (s.company,s.branch,s.employee)=(e.company,e.branch,e.id)
      WHERE e.company=$1 AND e.branch=$2 AND e.agent=$3 AND s.commission>0 AND left(s.day::text,7)=$4 LIMIT 1`,
      [...scope,input.agent,input.month])
    ensure(!commission.rowCount,'COMMISSION_ALREADY_RECORDED')
    ensure(input.month <= day.slice(0, 7) && input.amount === record.balance, 'PAYOUT_CHANGED')
    ensure(!policy.through || day > policy.through, 'PERIOD_CLOSED')
    const drawer = await cash(ctx, day)
    ensure(!drawer.closed && drawer.expected >= input.amount, 'CHECK_CASH')
    await db.query(
      `INSERT INTO genx.agent_plans(company,branch,agent,month,target,rate,bonus) VALUES($1,$2,$3,$4,$5,$6,$7) ON CONFLICT DO NOTHING`,
      [...scope, input.agent, input.month, record.target, record.rateBps, record.bonus],
    )
    const saved = await db.query(
      `INSERT INTO genx.agent_payouts(company,branch,agent,month,amount,day,actor,snapshot) VALUES($1,$2,$3,$4,$5,$6,$7,$8) RETURNING id`,
      [...scope, input.agent, input.month, input.amount, day, actor, record],
    )
    const id = saved.rows[0].id
    await book(ctx, id, 'Operating expenses', 'Cash', input.amount)
    return { id, amount: input.amount, balance: 0 }
  }
  const { id, version } = input
  const key = [...scope, id]
  const result = await db.query(
    `SELECT o.status,o.version AS revision,o.detail->>'method' AS method,e.snapshot->'lines' AS lines,e.snapshot->'grand' AS total,
 d.agent,d.state,d.capacity,d.version,d.remitted,d.collected::float8 AS collected,i.id AS invoice
 FROM genx.orders o JOIN genx.estimates e ON (o.company,o.branch,o.estimate)=(e.company,e.branch,e.id)
 LEFT JOIN genx.deliveries d ON (o.company,o.branch,o.id)=(d.company,d.branch,d.sale)
 LEFT JOIN genx.invoices i ON (o.company,o.branch,o.id)=(i.company,i.branch,i.sale)
 WHERE o.company=$1 AND o.branch=$2 AND o.id=$3 AND o.detail->>'delivery'='Delivery' AND o.status IN ('placed','ready','invoiced') FOR UPDATE OF o`,
    key,
  )
  const stop = result.rows[0]
  ensure(stop && (role !== 'Agent' || stop.agent === actor), 'STOP_NOT_FOUND', 404)
  ensure((stop.version ?? 0) === version, 'STALE_STOP')
  let agent = stop.agent
  let state = stop.state
  let weight = 0
  let receipt = null
  let amount = 0
  if (name === 'assign') {
    const input = deliveryInputs.assign.parse(data)
    ensure(!state || ['Assigned', 'Accepted', 'Failed'].includes(state), 'CANNOT_REASSIGN')
    agent = input.agent
    await activeAgent(ctx, agent)
    await db.query(
      `INSERT INTO genx.deliveries(company,branch,sale,agent,area,capacity,state) VALUES($1,$2,$3,$4,$5,$6,'Assigned')
 ON CONFLICT(company,branch,sale) DO UPDATE SET agent=$4,area=$5,capacity=$6,state='Assigned',version=genx.deliveries.version+1`,
      [...key, agent, input.area, input.capacity],
    )
    state = 'Assigned'
  } else {
    ensure(stop.version, 'NOT_ASSIGNED', 404)
    if (name === 'remit') {
      const counted = deliveryInputs.remit.parse(data).amount
      ensure(state === 'Delivered' && !stop.remitted && stop.collected === counted, 'CHECK_HANDOVER')
      ensure(!policy.through || day > policy.through, 'PERIOD_CLOSED')
      ensure(!(await cash(ctx, day)).closed, 'CASH_CLOSED')
      await book(ctx, id, 'Cash', 'Agent cash', counted)
      await db.query(
        'UPDATE genx.deliveries SET remitted=$4,receiver=$5,version=version+1 WHERE company=$1 AND branch=$2 AND sale=$3',
        [...key, day, actor],
      )
      amount = counted
    } else {
      await activeAgent(ctx, agent)
      if (name === 'accept') {
        ensure(state === 'Assigned', 'NOT_ASSIGNED')
        state = 'Accepted'
      } else if (name === 'prepare') {
        ensure(state === 'Accepted' && stop.status === 'placed', 'NOT_ACCEPTED')
        await sell(ctx, 'ready', { id, version: stop.revision }, policy)
      } else if (name === 'dispatch') {
        ensure(['Accepted', 'Failed'].includes(state), 'NOT_DISPATCHABLE')
        if (!stop.invoice) {
          ensure(stop.status === 'ready', 'NOT_READY')
          const issued = await sell(
            ctx,
            'invoice',
            { id, version: stop.revision, expectedTotal: stop.total },
            policy,
          )
          stop.invoice = issued.invoice
        }
        state = 'En route'
      } else {
        ensure(state === 'En route', 'NOT_DISPATCHED')
        if (name === 'failDelivery') {
          state = 'Failed'
        } else {
          const balance = await db.query(
            `SELECT (total-paid)::float8 AS due,pending::float8 AS pending FROM genx.balances WHERE company=$1 AND branch=$2 AND invoice=$3`,
            [...scope, stop.invoice],
          )
          const { due, pending } = balance.rows[0]
          ensure(!due || policy.tenders.online.includes(stop.method), 'TENDER_CHANGED')
          ensure(!pending && (!due || stop.method === 'Pay on delivery'), 'VERIFY_PAYMENT')
          const prior = await db.query(
            `SELECT detail->>'sku' AS sku,sum((detail->>'qty')::int)::int AS qty FROM genx.delivery_events WHERE company=$1 AND branch=$2 AND sale=$3 AND event='partial' GROUP BY 1`,
            key,
          )
          const lines: Item[] = stop.lines.map((line: Item) => ({
            ...line,
            qty: line.qty - (prior.rows.find((x) => x.sku === line.sku)?.qty ?? 0),
          }))
          const remaining = lines.reduce((sum, l) => sum + l.qty, 0)
          if (name === 'partial') {
            const input = deliveryInputs.partial.parse(data)
            const line = lines.find((l) => l.sku === input.sku)
            ensure(
              line && input.qty <= line.qty && input.qty < remaining && input.qty <= stop.capacity,
              'INVALID_PARTIAL',
              422,
            )
            weight = line.price * input.qty
            state = 'Accepted'
          } else {
            const proof = deliveryInputs.deliver.parse(data)
            ensure(remaining > 0 && remaining <= stop.capacity, 'OVER_CAPACITY')
            ensure(proof.collected === due, 'COLLECTION_MISMATCH')
            if (due) {
              const paid = await pay(
                ctx,
                'receipt',
                { invoice: stop.invoice, method: 'Cash', amount: due, expectedAvailable: due },
                policy,
                true,
              )
              receipt = paid.id
              amount = due
            }
            weight = lines.reduce((sum, l) => sum + l.qty * l.price, 0)
            state = 'Delivered'
          }
        }
      }
      await db.query(
        `UPDATE genx.deliveries SET state=$4,version=version+1,receipt=$5,collected=$6,
 completed=CASE WHEN $4='Delivered' THEN $7::date END,remitted=CASE WHEN $4='Delivered' AND $6::bigint=0 THEN $7::date END
 WHERE company=$1 AND branch=$2 AND sale=$3`,
        [...key, state, receipt, amount, day],
      )
    }
  }
  await db.query(
    `INSERT INTO genx.delivery_events(company,branch,sale,agent,actor,version,day,event,detail)
 VALUES($1,$2,$3,$4,$5,$6,$7,$8,$9)`,
    [...key, agent, actor, version + 1, day, name, { ...input, weight }],
  )
  return { id, version: version + 1, state, amount }
}
