import { branchReconciliation } from './cutover.ts'
import { billingPath,billingRoutes,billingFields,subscriptionRequest,reportsEnabled } from './subscriptions.ts'
import { changeSchema } from './subscription-schema.ts'
import { availableReports, readReport, reportPath, reportRoute } from './reports.ts'
import {hrPath} from './hr.ts'
import {returnPath} from './returns.ts'
import {orderPath} from './sales.ts'
import { finance, financeInput, financeRoutes } from './finance.ts'
import { inventoryRoutes, inventoryInput, inventoryAction, inventory } from './inventory.ts'
import { management, changeCatalogue, readGroups, readTyres, type Scope } from './catalogue.ts'
import type { Pool, PoolClient } from 'pg'
import type { IncomingMessage } from 'node:http'
import { actions, allowedNow, canReview, permissions } from './access.ts'
import { readJson, RequestError } from './request.ts'

export const accessRoutes = new Map([
  ...billingRoutes,
  [reportRoute, 'GET'],
  ...inventoryRoutes,
  ...financeRoutes,
  ...Object.entries(management).map(([path, spec]) => [path, spec.method] as const),
  ['/api/v1/me/access', 'GET'],
  ['/api/v1/access/members', 'GET'],
  ['/api/v1/access/policy', 'PUT'],
  ['/api/v1/access/limits', 'PUT'],
  ['/api/v1/approvals', 'GET'],
  ['/api/v1/approvals/request', 'POST'],
  ['/api/v1/approvals/review', 'POST'],
  ['/api/v1/workspace/reconciliation', 'GET'],
  ['/api/v1/audit', 'GET'],
])

type Body = Record<string, unknown>
type Reply = (status: number, body: object) => void
const reasons = new Set(['Expense', 'Purchase', 'Discount', 'Margin'])
const categories = ['Transport', 'Rent', 'Salaries', 'Operations', 'Utilities', 'Maintenance', 'Other']
const fields: Record<string, string[]> = {
  policy: ['account', 'version', 'readOnly', 'denied', 'days', 'from', 'until', 'start', 'end', 'site', 'department'],
  limits: ['version', 'expense', 'purchase', 'departments'],
  request: ['reference', 'reason', 'amount', 'department', 'note'],
  review: ['id', 'decision', 'note'],
}

function requireInput(ok: unknown): asserts ok {
  if (!ok) throw new RequestError(400, 'INVALID_BODY')
}
const integer = (n: unknown): n is number => Number.isSafeInteger(n) && Number(n) >= 0
const uuid = (id: unknown) => typeof id === 'string' &&
  /^[a-f0-9]{8}-[a-f0-9]{4}-[a-f0-9]{4}-[a-f0-9]{4}-[a-f0-9]{12}$/i.test(id)
const date = (value: unknown) => value === null || (typeof value === 'string' &&
  /^[1-9]\d{3}-\d\d-\d\d$/.test(value) && Number.isFinite(Date.parse(value)) &&
  new Date(value).toISOString().slice(0, 10) === value)
const time = (value: unknown) => typeof value === 'string' && /^([01]\d|2[0-3]):[0-5]\d$/.test(value)

function validatePolicy(input: Body) {
  const { account, version, readOnly, denied, days, from, until, start, end } = input
  for (const pin of [input.site, input.department]) {
    requireInput(pin === undefined || pin === null || (typeof pin === 'string' && pin.trim() && pin.length <= 100))
  }
  requireInput(uuid(account) && integer(version) && typeof readOnly === 'boolean')
  requireInput(Array.isArray(denied) && denied.every(x => actions.includes(x)) && new Set(denied).size === denied.length)
  requireInput(Array.isArray(days) && days.length && days.every(x => integer(x) && x >= 1 && x <= 7)
    && new Set(days).size === days.length)
  requireInput(date(from) && date(until) && (!from || !until || String(from) <= String(until)))
  requireInput((start === null && end === null) || (time(start) && time(end) && start !== end))
}

async function activeSession(db: PoolClient, key: Buffer) {
  const result = await db.query(`
    SELECT a.company,a.id,a.role,s.branch,m.read_only AS "readOnly",m.denied,m.days,m.employed,m.site,m.department,m.assigned_site,m.assigned_department,
      m.valid_from::text AS "from",m.valid_until::text AS "until",
      to_char(m.shift_start,'HH24:MI') AS start,to_char(m.shift_end,'HH24:MI') AS "end",
      to_char(localtime_now,'YYYY-MM-DD') AS day,to_char(localtime_now,'HH24:MI') AS clock,
      b.expense_limit AS expense,b.purchase_limit AS purchase,b.department_limits AS departments,
      b.policy_version AS version,b.timezone
    FROM genx.sessions s
    JOIN genx.accounts a ON a.company=s.company AND a.id=s.account
    JOIN genx.companies c ON c.code=s.company
    JOIN genx.memberships m ON m.company=s.company AND m.account=s.account AND m.branch=s.branch
    JOIN genx.branches b ON b.company=s.company AND b.id=s.branch
    CROSS JOIN LATERAL (SELECT statement_timestamp() AT TIME ZONE b.timezone AS localtime_now) local_clock
    WHERE s.digest=$1 AND s.expires_at>now() AND a.active AND c.active AND b.active
    FOR SHARE OF s,a,c,m,b`, [key])
  if (!result.rowCount) throw new RequestError(401, 'UNAUTHORIZED')
  return result.rows[0]
}

export async function handleAccess(pool: Pool, key: Buffer, path: string, req: IncomingMessage, reply: Reply) {
  const route = path.split('/').at(-1)!
  const billing = billingRoutes.has(path)
  const financial = financeRoutes.has(path) ? await financeInput(route,req) : null
  const command = inventoryRoutes.has(path) ? await inventoryInput(req) : null
  const options = management[path as keyof typeof management]
  const allowedFields = options?.fields ?? fields[route]
  const bodyFields = billing && req.method === 'POST' ? billingFields : allowedFields
  const input = !financial && bodyFields?.length ? await readJson(req, bodyFields) : {}
  const db = await pool.connect()
  try {
    await db.query('BEGIN')
    const user = await activeSession(db, key)
    // The session decides scope. Reject a stale screen before any branch operation.
    const expectedBranch = req.headers['x-expected-branch']
    if (expectedBranch !== undefined && expectedBranch !== user.branch)
      throw new RequestError(409, 'BRANCH_CHANGED')
    const scope: Scope = [user.company, user.branch]
    const frozen = (req.method !== 'GET' || route === 'access') && !!(await db.query(
      "SELECT FROM genx.erp_cutovers WHERE company=$1 HAVING count(*)=1", [user.company]
    )).rowCount
    if (req.method !== 'GET' && frozen) throw new RequestError(423, 'CUTOVER_FROZEN')
    const permitted = permissions(user.role, user.denied, user.readOnly)
    const limits = { expense: Number(user.expense), purchase: Number(user.purchase),
      departments: user.departments, version: user.version }
    const audit = async (action: string, target: string, details: object = {}) => {
      await db.query(`INSERT INTO genx.audit(company,branch,actor,action,target,details)
        VALUES ($1,$2,$3,$4,$5,$6)`, [...scope, user.id, action, target, details])
    }
    async function finish(status: number, body: object) {
      await db.query('COMMIT')
      reply(status, body)
    }
    async function deny() {
      await audit('denied', route)
      return finish(403, { code: 'ACCESS_DENIED' })
    }
    if (!user.employed || (user.site && user.site !== user.assigned_site) ||
        (user.department && user.department !== user.assigned_department) ||
        !allowedNow(user, user.day, user.clock)) return await deny()
    if (billing) {
      const parsed = req.method === 'POST' ? changeSchema.safeParse(input) : null
      if (parsed && !parsed.success) throw new RequestError(400, 'INVALID_BILLING_COMMAND')
      const key = req.headers['idempotency-key']
      try {
        const result = await subscriptionRequest(
          db, user, permitted, path, req.url ?? '', parsed?.data, typeof key === 'string' ? key : undefined, audit,
        )
        return await finish(200, result)
      } catch (error) {
        if (error instanceof RequestError && error.status === 403) return await deny()
        throw error
      }
    }
    if (path === reportRoute) {
      const match = reportPath(req.url ?? '')
      const download = !!match?.[2]
      if (!match || match[1] !== user.branch || !permitted.includes('reportsRead') ||
          (download && !permitted.includes('exportReports'))) return await deny()
      if (!(await reportsEnabled(db, user.company))) return await deny()
      try {
        const result = await readReport(db, user, req.url ?? '', download, permitted)
        await audit(download ? 'report_export' : 'report_view', result.details.type, result.details)
        return await finish(200, result.body)
      } catch (error) {
        if (error instanceof RequestError && error.status === 403) return await deny()
        throw error
      }
    }
    if (financial) {
      const order=hrPath(req.url??'',req.method)??returnPath(req.url??'')??orderPath(req.url??'')
      if(order?.branch && order.branch!==user.branch)return await deny()
      if(req.url?.startsWith('/api/v1/me/') && !['stops','employment','leave','payslips'].includes(route) && user.role!=='Customer')return await deny()
      if (!permitted.includes(financial.grant)) return await deny()
      if (financial.name==='review' && !permitted.includes('review')) return await deny()
      if (financial.name==='quote' && financial.write && 'discount' in financial.write.data &&
        financial.write.data.discount && !permitted.includes('Discount')) return await deny()
      const body=await finance({ db,scope,actor:user.id,role:user.role,day:user.day,limit:limits.purchase },financial,audit)
      return await finish(financial.write && ['preparePayroll','journal','quote','hold','checkout','order','invoice','requestReturn','refund'].includes(financial.name) ? 201 : 200,body)
    }
    if (command) {
      const action = inventoryAction(command.name, !!command.key)
      if (command.name === 'close' && !permitted.includes('Purchase')) return await deny()
      if (command.name === 'reconcile' && (!permitted.includes('controlStock') || user.role !== 'Manager')) return await deny()
      if (command.branch !== user.branch || !permitted.includes(action) ||
          (action === 'Purchase' && !permitted.includes('stock'))) return await deny()
      const result = await inventory({ db, scope, actor:user.id, role:user.role, day:user.day,
        limit:limits.purchase }, command,req,audit)
      return await finish(result.status,result.body)
    }
    if (options) {
      if (route === 'manage') {
        if (!permitted.includes('catalogueRead')) return await deny()
        return await finish(200, { groups: await readGroups(db, scope), products: await readTyres(db, scope, false) })
      }
      if (!permitted.includes('manageCatalogue')) return await deny()
      const result = await changeCatalogue(db, scope, user.id, route, input)
      await audit('catalogue_' + route, result.id, result)
      return await finish(input.version === 0 ? 201 : 200, result)
    }
    if (route === 'access') {
      const personal = await db.query(
        `SELECT EXISTS(SELECT FROM genx.employees WHERE company=$1 AND branch=$2 AND login=$3
          AND joined<=$4 AND (departed IS NULL OR departed>=$4)) AS linked,
          EXISTS(SELECT FROM genx.subscriptions WHERE company=$1 AND
            (owner=$3 OR (desk=$3 AND expires>$4))) AS billing`,
        [...scope, user.id, user.day],
      )
      const { linked, billing } = personal.rows[0]
      const subscription = billing && user.branch === 'HQ' && !user.readOnly &&
        ((user.role === 'Manager' && permitted.includes('ownSubscription')) ||
         (user.role === 'Accounts' && permitted.includes('paySubscription')))
      const reports = permitted.includes('reportsRead') && await reportsEnabled(db, user.company)
      const agents = permitted.includes('assignAgent') || permitted.includes('agentBooks')
        ? (await db.query(
          `SELECT a.id,a.name FROM genx.accounts a JOIN genx.memberships m ON a.company=m.company AND a.id=m.account
           WHERE a.company=$1 AND m.branch=$2 AND a.role='Agent' AND a.active AND m.employed
           ORDER BY a.name,a.id`, scope,
        )).rows
        : []
      return await finish(200, { company: user.company, branch: user.branch, role: user.role,
        readOnly: user.readOnly, actions: permitted, timezone: user.timezone,
        workspace: { linked, frozen, subscription, reports },
        workflows: { day: user.day, agents, reports: reports ? availableReports(permitted) : [] },
        limits: permitted.length ? limits : undefined })
    }
    if (route === 'members') {
      if (!permitted.includes('manageAccess')) return await deny()
      const { rows } = await db.query(`SELECT a.id,a.name,a.role,m.read_only AS "readOnly",m.denied,m.days,m.employed,m.site,m.department,m.assigned_site,m.assigned_department,
        m.valid_from::text AS "from",m.valid_until::text AS "until",m.policy_version AS version,
        to_char(m.shift_start,'HH24:MI') AS start,to_char(m.shift_end,'HH24:MI') AS "end"
        FROM genx.memberships m JOIN genx.accounts a ON a.company=m.company AND a.id=m.account
        WHERE m.company=$1 AND m.branch=$2 AND a.active AND a.role <> 'Customer' ORDER BY a.name,a.id`, scope)
      return await finish(200, { items: rows })
    }
    if (route === 'policy') {
      if (!permitted.includes('manageAccess')) return await deny()
      validatePolicy(input)
      const { account, readOnly, denied, days, from, until, start, end, version } = input
      if (String(account).toLowerCase() === user.id) return await deny()
      const changed = await db.query(`UPDATE genx.memberships m SET read_only=$4,denied=$5,days=$6,
        valid_from=$7,valid_until=$8,shift_start=$9,shift_end=$10,site=$12,department=$13,policy_version=policy_version+1
        FROM genx.accounts a WHERE m.company=$1 AND m.branch=$2 AND m.account=$3
        AND a.company=m.company AND a.id=m.account AND a.role <> 'Customer' AND m.policy_version=$11
        AND ($12::text IS NULL OR m.assigned_site=$12) AND ($13::text IS NULL OR m.assigned_department=$13)
        RETURNING m.policy_version AS version`, [...scope, account, readOnly, denied, days, from, until, start, end, version, input.site ?? null, input.department ?? null])
      if (!changed.rowCount) throw new RequestError(409, 'STALE_POLICY')
      await audit('policy_changed', String(account), input)
      return await finish(200, changed.rows[0])
    }
    if (route === 'limits') {
      if (!permitted.includes('setLimits')) return await deny()
      const { expense, purchase, departments, version } = input
      requireInput(integer(expense) && integer(purchase) && integer(version) &&
        departments && typeof departments === 'object' && !Array.isArray(departments) &&
        Object.entries(departments).every(([k,v]) => categories.includes(k) && integer(v)))
      const changed = await db.query(`UPDATE genx.branches SET expense_limit=$3,purchase_limit=$4,
        department_limits=$5,policy_version=policy_version+1 WHERE company=$1 AND id=$2
        AND policy_version=$6 RETURNING policy_version AS version`, [...scope, expense, purchase, departments, version])
      if (!changed.rowCount) throw new RequestError(409, 'STALE_POLICY')
      await audit('limits_changed', user.branch, input)
      return await finish(200, changed.rows[0])
    }
    if (path === '/api/v1/workspace/reconciliation') {
      const required = ['audit', 'financeRead', 'stockRead', 'payRead', 'creditRead', 'purchaseRead']
      if (user.role !== 'Manager' || !required.every(grant => permitted.includes(grant))) return await deny()
      if (req.url?.includes('?')) throw new RequestError(400, 'NO_CUTOVER_FILTERS')
      const summary = await branchReconciliation(db, scope)
      await audit('workspace_reconciliation', user.branch, { active: summary.active })
      return await finish(200, summary)
    }
    if (route === 'audit') {
      if (!permitted.includes('audit')) return await deny()
      const cursor = new URLSearchParams(req.url?.split('?')[1]).get('before')
      requireInput(cursor === null || /^[1-9]\d{0,17}$/.test(cursor))
      const { rows } = await db.query(`SELECT seq,actor,action,target,details,recorded_at AS "recordedAt"
        FROM genx.audit WHERE company=$1 AND branch=$2 AND ($3::bigint IS NULL OR seq<$3)
        ORDER BY seq DESC LIMIT 50`, [...scope, cursor])
      return await finish(200, { items: rows })
    }
    if (route === 'approvals') {
      const reviewAll = permitted.includes('review') && user.role === 'Manager'
      const accounts = permitted.includes('review') && user.role === 'Accounts'
      if (!reviewAll && !accounts && !permitted.some(a => reasons.has(a))) return await deny()
      const { rows } = await db.query(`SELECT id,requester,requester_role,reference,reason,amount,department,
        note,status,created_at,reviewer,reviewed_at,decision_note
        FROM genx.approvals WHERE company=$1 AND branch=$2 AND
        (requester=$3 OR $4 OR ($5 AND requester_role='Manager' AND reason IN ('Discount','Margin')))
        ORDER BY (status='Pending') DESC,created_at DESC,id LIMIT 100`,
        [...scope, user.id, reviewAll, accounts])
      return await finish(200, { items: rows.map(row => ({ ...row, amount: Number(row.amount),
        canReview: row.status === 'Pending' && permitted.includes('review') && canReview(user, row) })) })
    }
    const { note } = input
    requireInput(typeof note === 'string' && note.trim() && note.length <= 500)
    if (route === 'request') {
      const { reference, reason, amount, department } = input
      requireInput(typeof reason === 'string' && reasons.has(reason) &&
        typeof reference === 'string' && /^[a-zA-Z0-9_-]{1,100}$/.test(reference) &&
        !/^(PO|QT)-[a-f0-9-]{36}$/i.test(reference) && integer(amount) && amount > 0)
      if (!permitted.includes(reason)) return await deny()
      if (reason === 'Expense') {
        requireInput(typeof department === 'string' && categories.includes(department))
      } else requireInput(department === undefined)
      const limit = reason === 'Expense' ? limits.departments[String(department)] ?? limits.expense : limits.purchase
      if (user.role !== 'Manager' && ((reason === 'Expense' && amount <= limit) ||
          (reason === 'Purchase' && (limit === 0 || amount <= limit))))
        throw new RequestError(422, 'REVIEW_NOT_REQUIRED')
      const created = await db.query(`
        INSERT INTO genx.approvals(company,branch,requester,requester_role,reference,reason,amount,department,note)
        VALUES ($1,$2,$3,$4,$5,$6,$7,$8,$9) ON CONFLICT DO NOTHING RETURNING id,status`,
        [...scope, user.id, user.role, reference, reason, amount, department, note.trim()])
      if (!created.rowCount) throw new RequestError(409, 'DUPLICATE_REQUEST')
      await audit('submitted', created.rows[0].id, { reference, reason, amount })
      return await finish(201, created.rows[0])
    }
    if (!permitted.includes('review')) return await deny()
    const { id, decision } = input
    requireInput(uuid(id) && (decision === 'Approved' || decision === 'Rejected'))
    const found = await db.query(`SELECT requester,requester_role,reason,status FROM genx.approvals
      WHERE company=$1 AND branch=$2 AND id=$3 FOR UPDATE`, [...scope, id])
    const row = found.rows[0]
    if (!row) throw new RequestError(404, 'NOT_FOUND')
    if (!canReview(user, row)) return await deny()
    if (row.status !== 'Pending') throw new RequestError(409, 'ALREADY_REVIEWED')
    await db.query(`UPDATE genx.approvals SET reviewer=$4, reviewed_at=now(), status=$5,decision_note=$6
      WHERE company=$1 AND branch=$2 AND id=$3`, [...scope, id, user.id, decision, note.trim()])
    await audit('reviewed', String(id), { decision })
    return await finish(200, { id, status: decision })
  } catch (error) {
    await db.query('ROLLBACK')
    if ((command || financial) && error && typeof error === 'object' && 'code' in error && error.code === '23505')
      throw new RequestError(409,'DUPLICATE_RECORD')
    throw error
  } finally {
    db.release()
  }
}
