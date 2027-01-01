import {z} from 'zod'
import {randomUUID} from 'node:crypto'
import {ensure,movement,qty,version,type Context} from './stock.ts'
import {identifier} from './tyres.ts'
import {lineShare,lkr} from './pricing.ts'
import type {Policy} from './books.ts'
import {cash} from './payments.ts'

export const returnsMigration={
 version:9,
 up:`
 CREATE TABLE genx.returns(
 company text NOT NULL, branch text NOT NULL, id uuid NOT NULL DEFAULT gen_random_uuid(),
 invoice uuid NOT NULL, sku text NOT NULL, qty integer NOT NULL CHECK(qty>0),reason text NOT NULL,
 requester uuid NOT NULL,requested date NOT NULL, status text NOT NULL DEFAULT 'pending',
 reviewer uuid,decided date,restock boolean,details jsonb,
 credit bigint NOT NULL DEFAULT 0 CHECK(credit>=0),refund bigint NOT NULL DEFAULT 0 CHECK(refund>=0),
 PRIMARY KEY(company,branch,id), FOREIGN KEY(company,branch,invoice) REFERENCES genx.invoices,
 FOREIGN KEY(company,requester) REFERENCES genx.accounts, FOREIGN KEY(company,reviewer) REFERENCES genx.accounts,
 CHECK(requester<>reviewer),CHECK(status IN ('pending','approved','rejected')),
 CHECK((status='pending')=(reviewer IS NULL)),CHECK((status='approved')=(details IS NOT NULL))
 );
 CREATE INDEX returns_line ON genx.returns(company,branch,invoice,sku,status);
 CREATE TABLE genx.refunds(
 company text NOT NULL,branch text NOT NULL,id uuid NOT NULL DEFAULT gen_random_uuid(),request uuid NOT NULL,
 actor uuid NOT NULL,day date NOT NULL,amount bigint NOT NULL CHECK(amount>0),method text NOT NULL,
 reference text,PRIMARY KEY(company,branch,id), UNIQUE(company,branch,request),UNIQUE(company,reference),
 FOREIGN KEY(company,branch,request) REFERENCES genx.returns, FOREIGN KEY(company,actor) REFERENCES genx.accounts);
 CREATE TRIGGER protect_refunds BEFORE UPDATE OR DELETE OR TRUNCATE ON genx.refunds FOR EACH STATEMENT EXECUTE FUNCTION genx.reject_audit_edit();
 ALTER VIEW genx.balances RENAME TO original_balances;
 CREATE VIEW genx.balances AS SELECT b.company,b.branch,b.invoice,b.sale,b.day,b.party,b.estimate,b.total-r.credited AS total,b.paid,b.pending,r.credited,r.refundable
 FROM genx.original_balances b CROSS JOIN LATERAL (
 SELECT coalesce(sum(t.credit),0)::bigint AS credited,coalesce(sum(t.refund),0)::bigint AS refundable
 FROM genx.returns t WHERE t.company=b.company AND t.branch=b.branch AND t.invoice=b.invoice AND t.status='approved') r;
 DROP TRIGGER movement_posting ON genx.movements;
 CREATE TRIGGER movement_posting AFTER INSERT ON genx.movements FOR EACH ROW WHEN (NEW.action NOT IN ('Sale','Return')) EXECUTE FUNCTION genx.on_movement();
 `,
 down:`DROP TRIGGER movement_posting ON genx.movements;
 CREATE TRIGGER movement_posting AFTER INSERT ON genx.movements FOR EACH ROW WHEN (NEW.action <> 'Sale') EXECUTE FUNCTION genx.on_movement();
 DROP VIEW genx.balances;
 ALTER VIEW genx.original_balances RENAME TO balances;
 DROP TABLE genx.refunds,genx.returns;`
}

export function returnPath(url:string){
 const match=/^\/api\/v1\/branches\/([a-zA-Z0-9_-]{1,100})\/(?:invoices\/([0-9a-f-]{36})\/returns|returns\/([0-9a-f-]{36})\/decision)$/.exec(url.split('?')[0]!)
 if(!match)return null
 return {branch:match[1],id:match[2]??match[3],route:'/api/v1/finance/'+(match[2]?'requestReturn':'resolveReturn')}
}
const change={id:z.uuid(),version}
const serial=z.string().trim().toUpperCase().regex(/^[A-Z0-9_-]{1,64}$/)
export const returnInputs={
 requestReturn:z.strictObject({...change,sku:identifier,qty,reason:z.string().trim().min(1).max(250)}),
 resolveReturn:z.strictObject({...change,approve:z.boolean(),restock:z.boolean().optional(),serials:z.array(serial).max(9999).optional(),untagged:z.int().nonnegative().optional()}),
 refund:z.strictObject({...change,amount:lkr.min(1),method:z.enum(['Cash','Bank transfer']),reference:z.string().trim().toUpperCase().regex(/^[A-Z0-9][A-Z0-9_./-]{1,79}$/).optional()})
}

export async function listReturns(ctx:Context,query:URLSearchParams){
 const id=query.get('id'),invoice=query.get('invoice')
 ensure(!query.size||(query.size===1&&z.uuid().safeParse(id??invoice).success),'INVALID_FILTER',400)
 const result=await ctx.db.query(`SELECT r.id,r.invoice,r.sku,r.qty,CASE WHEN $5 THEN r.reason END AS reason,r.requested::text,r.status,r.restock,
 r.decided::text,r.credit::float8 AS credit,r.refund::float8 AS refund,f.id AS payment,
 CASE WHEN f.id IS NOT NULL THEN 3 WHEN r.status='pending' THEN 1 ELSE 2 END AS version,
 CASE WHEN $5 THEN r.details-'cost' ELSE r.details-'cost'-'allocations'-'units' END AS details
 FROM genx.returns r LEFT JOIN genx.refunds f ON (r.company,r.branch,r.id)=(f.company,f.branch,f.request)
 JOIN genx.invoices i ON (r.company,r.branch,r.invoice)=(i.company,i.branch,i.id)
 JOIN genx.orders o ON (i.company,i.branch,i.sale)=(o.company,o.branch,o.id)
 WHERE r.company=$1 AND r.branch=$2 AND ($3::uuid IS NULL OR r.id=$3) AND ($4::uuid IS NULL OR r.invoice=$4)
 AND ($5::boolean OR o.party=$6) ORDER BY r.requested DESC,r.id LIMIT 501`,[...ctx.scope,id,invoice,ctx.role!=='Customer',ctx.actor])
 if(id){ensure(result.rowCount,'RETURN_NOT_FOUND',404);return result.rows[0]}
 ensure(result.rows.length<=500,'NARROW_FILTER',422)
 return {items:result.rows}
}
type Line={sku:string;price:number;qty:number;units:{lot:string;serial:string|null}[]}
type Snapshot={lines:Line[];discount:number;charges:{kind:string;amount:number}[]}

async function receive(ctx:Context,id:string,line:Line,selected:string[],loose:number){
 const {db,scope}=ctx
 const groups=new Map<string,(string|null)[]>()
 const previous=await db.query(`SELECT details->'units' AS units FROM genx.returns WHERE company=$1 AND branch=$2 AND invoice=$3 AND sku=$4 AND status='approved'`,[...scope,id,line.sku])
 const used=new Set<number>()
 for(const prior of previous.rows)for(const unit of prior.units)used.add(unit.index)
 const indexes=selected.map(tag=>line.units.findIndex(u=>u.serial===tag))
 ensure(indexes.every(i=>i>=0&&!used.has(i)),'INVALID_SERIAL',422)
 for(const [index,u] of line.units.entries()){
 if(!loose)break
 if(!u.serial&&!used.has(index)){indexes.push(index);loose--}
 }
 ensure(!loose,'INVALID_UNTAGGED_COUNT',422)
 const units=indexes.map(index=>{
 const {lot,serial}=line.units[index]!
 const group=groups.get(lot)??[]
 group.push(serial)
 groups.set(lot,group)
 return {index,lot,serial}
 })
 return {units,groups}
}

async function restore(ctx:Context,id:string,groups:Map<string,(string|null)[]>,restock:boolean){
 const {db,scope}=ctx
 let cost=0
 const allocations=[]
 for(const [lot,units] of groups){
 const {rows}=await db.query('SELECT *,cost::float8 AS value FROM genx.lots WHERE company=$1 AND branch=$2 AND id=$3 FOR UPDATE',[...scope,lot])
 const batch=rows[0]
 ensure(batch,'MISSING_ORIGINAL_LOT',422)
 cost+=batch.value*units.length
 const target=restock?lot:randomUUID()
 if(!restock){
 await db.query(`INSERT INTO genx.lots(company,branch,id,sku,code,cost,origin,dot,bin,held)
 SELECT company,branch,$4,sku,$5,cost,origin,dot,'Returns',true FROM genx.lots WHERE company=$1 AND branch=$2 AND id=$3`,[...scope,lot,target,'RET-'+target])
 }
 const tags=units.filter(x=>x!==null)
 if(tags.length){
 const changed=await db.query(`UPDATE genx.units SET lot=$4,location='shop'
 WHERE company=$1 AND branch=$2 AND lot=$3 AND serial=ANY($5::text[]) AND location='removed'`,[...scope,lot,target,tags])
 ensure(changed.rowCount===tags.length,'SERIAL_NOT_ISSUED',422)
 }
 // Old invoice snapshots have lot counts but no row identifiers for loose stock.
 const untagged=units.length-tags.length
 if(untagged)await db.query(`INSERT INTO genx.units(company,branch,lot,location) SELECT $1,$2,$3,'shop' FROM generate_series(1,$4::int)`,[...scope,target,untagged])
 await db.query('UPDATE genx.lots SET version=version+1 WHERE company=$1 AND branch=$2 AND id=$3',[...scope,lot])
 await movement(ctx,target,'Return',id,'shop',units.length,restock?'Restocked':'Quarantined')
 allocations.push({lot,target,qty:units.length})
 }
 ensure(Number.isSafeInteger(cost),'COST_OUT_OF_RANGE',422)
 return {cost,allocations}
}

async function post(ctx:Context,id:string,debit:string,credit:string,amount:number){
 if(amount)await ctx.db.query(`INSERT INTO genx.entries(company,branch,day,actor,source,ref,debit,credit,amount,note)
 VALUES($1,$2,$3,$4,'Return',$5,$6,$7,$8,'Invoice return')`,[...ctx.scope,ctx.day,ctx.actor,id,debit,credit,amount])
}

export async function handleReturn(ctx:Context,name:string,data:unknown,policy:Policy){
 const {db,scope,actor,day}=ctx
 const input=returnInputs[name as keyof typeof returnInputs].parse(data)
 const {id,version}=input
 const key=[...scope,id]
 if('amount' in input){
 const row=await db.query(`SELECT r.*,r.refund::float8 AS amount FROM genx.returns r
 WHERE company=$1 AND branch=$2 AND id=$3 AND status='approved' FOR UPDATE`,key)
 const r=row.rows[0]
 ensure(r,'UNKNOWN_CREDIT_NOTE',404)
 ensure(version===2 && r.amount===input.amount,'REFUND_CHANGED')
 ensure(!policy.through||day>policy.through,'PERIOD_CLOSED')
 ensure(policy.tenders.receipts.includes(input.method),'TENDER_DISABLED')
 if(input.method==='Cash'){
 ensure(!input.reference,'CASH_REFERENCE',422)
 const drawer=await cash(ctx,day)
 ensure(!drawer.closed&&drawer.expected>=input.amount,'CHECK_CASH')
 }else ensure(input.reference,'REFERENCE_REQUIRED',422)
 const result=await db.query(`INSERT INTO genx.refunds(company,branch,request,actor,day,amount,method,reference)
 VALUES($1,$2,$3,$4,$5,$6,$7,$8) ON CONFLICT DO NOTHING RETURNING id`,[...key,actor,day,input.amount,input.method,input.reference])
 ensure(result.rowCount,'DUPLICATE_REFUND')
 const payment=result.rows[0].id
 await post(ctx,payment,'Refunds payable',input.method==='Cash'?'Cash':'Bank',input.amount)
 return {id,version:3,payment,amount:input.amount,status:'refunded'}
 }
 if('sku' in input){
 const result=await db.query(`SELECT i.document,o.version FROM genx.invoices i JOIN genx.orders o ON (i.company,i.branch,i.sale)=(o.company,o.branch,o.id)
 WHERE i.company=$1 AND i.branch=$2 AND i.id=$3 FOR UPDATE OF o`,key)
 const invoice=result.rows[0]
 ensure(invoice,'INVOICE_NOT_FOUND',404)
 ensure(invoice.version===version,'STALE_INVOICE')
 const line=(invoice.document as Snapshot).lines.find(l=>l.sku===input.sku)
 ensure(line,'INVALID_SKU',422)
 const prior=await db.query(`SELECT coalesce(sum(qty),0)::int AS used FROM genx.returns WHERE company=$1 AND branch=$2 AND invoice=$3 AND sku=$4 AND status<>'rejected'`,[...key,input.sku])
 ensure(prior.rows[0].used+input.qty<=line.qty,'EXCESS_QUANTITY',422)
 const created=await db.query(`INSERT INTO genx.returns(company,branch,invoice,sku,qty,reason,requester,requested)
 VALUES($1,$2,$3,$4,$5,$6,$7,$8) RETURNING id,status`,[...key,input.sku,input.qty,input.reason,actor,day])
 return {...created.rows[0],invoice:id,version:1}
 }
 const found=await db.query(`SELECT r.*,i.document,b.estimate,b.pending::float8 AS pending,(b.total-b.paid)::float8 AS balance,
 (SELECT coalesce(sum(x.qty),0)::int FROM genx.returns x WHERE x.company=r.company AND x.branch=r.branch AND x.invoice=r.invoice AND x.sku=r.sku AND x.status='approved') AS used
 FROM genx.returns r JOIN genx.invoices i ON (i.company,i.branch,i.id)=(r.company,r.branch,r.invoice)
 JOIN genx.balances b ON (b.company,b.branch,b.invoice)=(i.company,i.branch,i.id)
 WHERE r.company=$1 AND r.branch=$2 AND r.id=$3 FOR UPDATE OF r`,key)
 const r=found.rows[0]
 ensure(r,'RETURN_NOT_FOUND',404)
 ensure(r.status==='pending'&&version===1,'STALE_RETURN')
 ensure(actor!==r.requester,'SECOND_REVIEWER_REQUIRED',403)
 if(!input.approve){
 ensure(input.restock===undefined&&!input.serials&&input.untagged===undefined,'INVALID_REJECTION',400)
 await db.query("UPDATE genx.returns SET status='rejected',reviewer=$4,decided=$5 WHERE company=$1 AND branch=$2 AND id=$3",[...key,actor,day])
 return {id,status:'rejected',version:2}
 }
 ensure(input.restock!==undefined,'RESTOCK_REQUIRED',400)
 ensure(!policy.through||day>policy.through,'PERIOD_CLOSED')
 const stop=await db.query("SELECT state FROM genx.deliveries WHERE company=$1 AND branch=$2 AND sale=$3",[...scope,r.document.order])
 ensure(!stop.rowCount||stop.rows[0].state==='Delivered','HANDOVER_PENDING')
 ensure(!r.pending,'PENDING_CHEQUE')
 const snapshot:Snapshot=r.document
 const line=snapshot.lines.find(l=>l.sku===r.sku)
 ensure(line&&line.qty===line.units.length&&r.used+r.qty<=line.qty,'INVALID_ALLOCATION',422)
 const tags=input.serials??[]
 const loose=r.qty-tags.length
 ensure(new Set(tags).size===tags.length&&loose>=0,'DUPLICATE_SERIAL',422)
 ensure((input.untagged??(line.units.some(u=>u.serial)?0:loose))===loose,'CHECK_LOOSE_COUNT',422)
 const {units,groups}=await receive(ctx,r.invoice,line,tags,loose)
 const share=(value:number)=>lineShare(snapshot.lines,r.sku,value,r.used,r.qty)
 const discount=share(snapshot.discount)
 const net=line.price*r.qty-discount
 const charges=snapshot.charges.map(c=>({...c,amount:share(c.amount)}))
 const levy=charges.reduce((sum,c)=>sum+(c.kind==='Levy'?c.amount:0),0)
 const tax=charges.reduce((sum,c)=>sum+c.amount,0)-levy
 const credit=Math.min(r.balance,net+tax)
 const refund=net+tax-credit
 const {cost,allocations}=await restore(ctx,id,groups,input.restock)
 const details={units,allocations,cost,net,discount,charges,tax,levy}
 await db.query(`UPDATE genx.returns SET status='approved',reviewer=$4,decided=$5,restock=$6,details=$7,credit=$8,refund=$9 WHERE company=$1 AND branch=$2 AND id=$3`,[...key,actor,day,input.restock,details,credit,refund])
 await db.query('UPDATE genx.credit_exposure SET outstanding=outstanding-$4 WHERE company=$1 AND branch=$2 AND estimate=$3 AND NOT released',[...scope,r.estimate,credit])
 await post(ctx,id,'Inventory','Cost of sales',cost)
 await post(ctx,id,'Sales','Receivables',net)
 await post(ctx,id,'Output tax','Receivables',tax)
 await post(ctx,id,'Levy payable','Levy expense',levy)
 await post(ctx,id,'Receivables','Refunds payable',refund)
 return {id,status:'approved',version:2,credit,refund,returnCost:cost,allocations}
}
