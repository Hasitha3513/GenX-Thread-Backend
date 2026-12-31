import type { PoolClient } from 'pg'
import { z } from 'zod'
import { RequestError } from './request.ts'
import { groupSchema, groupTree, tyreSchema, fitSchema, normalize, slug, validate, type Group, type Tyre, type Fit } from './tyres.ts'

export type Scope = [string, string]
type Category = Group & { version: number; builtin: boolean }
type Variant = Tyre & { version: number; slug: string; vehicle: string; fitments: (Fit & { id: string })[] }

export async function readGroups(db: PoolClient, scope: Scope) {
  const result = await db.query<Category>(`SELECT id,name,coalesce(parent,'') AS parent,visible,version,builtin
    FROM genx.tyre_groups WHERE company=$1 AND branch=$2 ORDER BY name,id`, scope)
  return result.rows
}

export async function readTyres(db: PoolClient, scope: Scope, published: boolean, model?: string, id?: string) {
  const result = await db.query<{profile: Tyre; version: number; slug: string; vehicle: string; fitments: Variant['fitments']}>(`
    SELECT t.profile || CASE WHEN $3 AND levels.on_hand IS NOT NULL THEN
        jsonb_build_object('stock',levels.free,'availability',CASE WHEN levels.free=0 OR t.profile->>'availability'='unavailable' THEN 'unavailable'
        WHEN t.profile->>'price' IS NULL THEN 'enquiry' ELSE 'available' END)
        ELSE '{}'::jsonb END AS profile,t.version,t.slug,t.vehicle,
      coalesce((SELECT jsonb_agg(f.match || jsonb_build_object('id',f.id) ORDER BY f.id)
        FROM genx.fitments f WHERE f.company=t.company AND f.branch=t.branch AND f.sku=t.id
          AND f.withdrawn_at IS NULL),'[]') AS fitments
    FROM genx.tyres t LEFT JOIN genx.stock_levels levels ON levels.company=t.company AND levels.branch=t.branch
        AND levels.sku=t.id AND $3
    WHERE t.company=$1 AND t.branch=$2 AND (NOT $3 OR t.published)
      AND ($4::text IS NULL OR t.slug=$4) AND ($5::text IS NULL OR t.id=$5)
    ORDER BY sort_key`, [...scope, published, model, id])
  return result.rows.map(({ profile, ...meta }) => ({ ...profile, ...meta }))
}

export async function insertTyre(db: PoolClient, scope: Scope, p: Tyre) {
  await db.query(`INSERT INTO genx.tyres(company,branch,id,group_id,slug,vehicle,profile,published)
    VALUES ($1,$2,$3,$4,$5,$6,$7,$8)`, [...scope,p.id,p.tyreGroup,slug(p.brand + ' ' + p.name),slug(p.category),p,p.published])
}

export function checkModels(items: Tyre[]) {
  const models = new Map<string, string>()
  for (const p of items) {
    const key = slug(p.brand + ' ' + p.name)
    const identity = JSON.stringify([p.brand, p.name, p.category])
    if (models.has(key) && models.get(key) !== identity) throw new RequestError(409, 'MODEL_SLUG_CONFLICT')
    models.set(key, identity)
  }
}

function visible(path?: Group[]) {
  return path?.every(g => g.visible) ?? false
}

const version = z.int().min(0).max(2147483646)
const writeGroup = z.strictObject({ version, group: groupSchema })
const writeProduct = z.strictObject({ version, product: tyreSchema })
const verification = z.strictObject({ id: tyreSchema.shape.id, version, fitment: fitSchema })
const withdrawal = z.strictObject({ id: tyreSchema.shape.id, version, fitmentId: z.uuid() })
export const management = {
  '/api/v1/catalogue/manage': { method: 'GET', fields: [] },
  '/api/v1/catalogue/group': { method: 'PUT', fields: ['group','version'] },
  '/api/v1/catalogue/product': { method: 'PUT', fields: ['product','version'] },
  '/api/v1/catalogue/verify': { method: 'POST', fields: ['id','version','fitment'] },
  '/api/v1/catalogue/withdraw': { method: 'POST', fields: ['id','version','fitmentId'] },
}

function compareVersion(expected: number, current = 0) {
  if (expected !== current) throw new RequestError(409, 'STALE_CATALOGUE')
}

export async function changeCatalogue(db: PoolClient, scope: Scope, actor: string, action: string, input: unknown) {
  // Serialize edits across the category tree and its model slugs within this branch.
  await db.query('SELECT pg_advisory_xact_lock(hashtextextended($1, 0))', [JSON.stringify(scope)])
  const groups = await readGroups(db, scope)
  if (action === 'group') {
    const { group, version } = validate(writeGroup, input)
    const old = groups.find(g => g.id === group.id)
    compareVersion(version, old?.version)
    groupTree([...groups.filter(g => g !== old), group])
    if (groups.some(g => g.id !== group.id && g.parent === group.parent &&
        g.name.toLowerCase() === group.name.toLowerCase())) throw new RequestError(409, 'DUPLICATE_CATEGORY')
    await db.query(`INSERT INTO genx.tyre_groups(company,branch,id,name,parent,visible)
      VALUES ($1,$2,$3,$4,$5,$6) ON CONFLICT(company,branch,id) DO UPDATE SET
      name=excluded.name,parent=excluded.parent,visible=excluded.visible,version=genx.tyre_groups.version+1`,
      [...scope,group.id,group.name,group.parent || null,group.visible])
    return { id: group.id, version: version+1 }
  }
  if (action === 'product') {
    const { product, version } = validate(writeProduct, input)
    const { rows } = await db.query(`SELECT id,version,profile FROM genx.tyres WHERE company=$1 AND branch=$2
      AND (id=$3 OR slug=$4) FOR UPDATE`, [...scope,product.id,slug(product.brand+' '+product.name)])
    const old = rows.find(row => row.id === product.id)
    compareVersion(version, old?.version)
    if (!visible(groupTree(groups).get(product.tyreGroup)) && (product.published || old?.profile.tyreGroup !== product.tyreGroup))
      throw new RequestError(422, 'HIDDEN_CATEGORY')
    checkModels([...rows.filter(row => row !== old).map(row => row.profile), product])
    if (!old) await insertTyre(db, scope, product)
    else {
      if (old.profile.brand !== product.brand || old.profile.name !== product.name || old.profile.category !== product.category)
        throw new RequestError(409, 'MODEL_IDENTITY_LOCKED')
      if (old.profile.size !== product.size || old.profile.rating !== product.rating || old.profile.construction !== product.construction ||
          old.profile.loadIndex !== product.loadIndex || old.profile.speedSymbol !== product.speedSymbol ||
          old.profile.rim !== product.rim || old.profile.position !== product.position || product.reference) {
        const stored = await db.query(`SELECT 1 FROM genx.lots WHERE company=$1 AND branch=$2 AND sku=$3 LIMIT 1`,
          [...scope,product.id])
        if (stored.rowCount) throw new RequestError(409,'STOCK_SPEC_LOCKED')
        await db.query(`UPDATE genx.fitments SET withdrawn_at=now()
          WHERE company=$1 AND branch=$2 AND sku=$3 AND withdrawn_at IS NULL`, [...scope, product.id])
      }
      await db.query(`UPDATE genx.tyres SET profile=$4,published=$5,group_id=$6,version=version+1
        WHERE company=$1 AND branch=$2 AND id=$3`, [...scope,product.id,product,product.published,product.tyreGroup])
    }
    return { id: product.id, version: version+1 }
  }
  const data = action === 'verify' ? validate(verification, input) : validate(withdrawal, input)
  const [product] = await readTyres(db, scope, false, undefined, data.id)
  if (!product) throw new RequestError(404, 'UNKNOWN_SKU')
  compareVersion(data.version, product.version)
  let fitmentId: string
  if ('fitment' in data) {
    const f = data.fitment
    if (product.reference || product.size.startsWith('Ask ') || product.construction.startsWith('Ask ') ||
        f.verified > new Date(Date.now()+19800000).toISOString().slice(0,10))
      throw new RequestError(422, 'CHECK_SPECIFICATIONS')
    if (product.fitments.some(x => normalize(x.make) === normalize(f.make) && normalize(x.model) === normalize(f.model) &&
        normalize(x.variant) === normalize(f.variant) && x.axle === f.axle && x.year <= f.through && x.through >= f.year))
      throw new RequestError(409, 'OVERLAPPING_FITMENT')
    const result = await db.query(`INSERT INTO genx.fitments(company,branch,sku,match,verified_by)
      VALUES ($1,$2,$3,$4,$5) RETURNING id`, [...scope,product.id,f,actor])
    fitmentId = result.rows[0].id
  } else {
    fitmentId = data.fitmentId
    const result = await db.query(`UPDATE genx.fitments SET withdrawn_at=now() WHERE company=$1 AND branch=$2
      AND sku=$3 AND id=$4 AND withdrawn_at IS NULL`, [...scope, product.id, fitmentId])
    if (!result.rowCount) throw new RequestError(404, 'UNKNOWN_FITMENT')
  }
  await db.query('UPDATE genx.tyres SET version=version+1 WHERE company=$1 AND branch=$2 AND id=$3', [...scope, product.id])
  return { id: product.id, version: product.version+1, fitmentId }
}
