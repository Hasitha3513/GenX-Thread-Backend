import { z } from 'zod'

export const billableRoles = ['HR', 'Sales', 'Inventory', 'Accounts'] as const

export const billingMigration = {
  version: 14,
  up: `
 CREATE TABLE genx.subscriptions (
 company text PRIMARY KEY REFERENCES genx.companies, office text NOT NULL DEFAULT 'HQ' CHECK(office='HQ'),
 owner uuid NOT NULL, desk uuid NOT NULL CHECK(owner<>desk),
 mode text NOT NULL CHECK(mode IN ('sandbox','manual')),
 starts text NOT NULL CHECK(starts ~ '^[1-9][0-9]{3}-(0[1-9]|1[0-2])$'),
 revision integer NOT NULL DEFAULT 0 CHECK(revision>=0),
 expires date, ceiling bigint, CHECK((expires IS NULL)=(ceiling IS NULL)),
 CHECK(ceiling BETWEEN 1 AND 9007199254740991),
 FOREIGN KEY(company,owner,office) REFERENCES genx.memberships,
 FOREIGN KEY(company,desk,office) REFERENCES genx.memberships);
 CREATE TABLE genx.subscription_terms (
 company text REFERENCES genx.subscriptions, effective date NOT NULL,
 seats integer NOT NULL CHECK(seats BETWEEN 5 AND 10000), reports boolean NOT NULL,
 PRIMARY KEY(company,effective));
 CREATE TABLE genx.subscription_invoices (
 company text REFERENCES genx.subscriptions, period text NOT NULL,id text NOT NULL,
 document jsonb NOT NULL, PRIMARY KEY(company,period),UNIQUE(company,id),
 CHECK(document ?& array['id','period','totalMinor','lines'] AND id=document->>'id' AND period=document->>'period' AND (document->>'totalMinor')::bigint>0));
 CREATE TABLE genx.subscription_attempts (
 company text NOT NULL,invoice text NOT NULL,ref text NOT NULL,
 amount bigint NOT NULL CHECK(amount BETWEEN 1 AND 9007199254740991), day date NOT NULL,
 PRIMARY KEY(company,ref),FOREIGN KEY(company,invoice) REFERENCES genx.subscription_invoices(company,id));
 CREATE TABLE genx.subscription_results (
 company text NOT NULL,ref text NOT NULL,evidence text NOT NULL,success boolean NOT NULL,day date NOT NULL,
 PRIMARY KEY(company,ref),UNIQUE(company,evidence),
 FOREIGN KEY(company,ref) REFERENCES genx.subscription_attempts);
 CREATE TABLE genx.subscription_events (
 company text REFERENCES genx.subscriptions,revision integer NOT NULL,day date NOT NULL,
 actor uuid,request_key text,command jsonb NOT NULL,detail text NOT NULL,
 PRIMARY KEY(company,revision),UNIQUE(company,actor,request_key),
 FOREIGN KEY(company,actor) REFERENCES genx.accounts,
 CHECK((actor IS NULL)=(request_key IS NULL)));
 CREATE TRIGGER freeze_subscription_invoices BEFORE UPDATE OR DELETE OR TRUNCATE ON genx.subscription_invoices FOR EACH STATEMENT EXECUTE FUNCTION genx.reject_audit_edit();
 CREATE TRIGGER freeze_subscription_attempts BEFORE UPDATE OR DELETE OR TRUNCATE ON genx.subscription_attempts FOR EACH STATEMENT EXECUTE FUNCTION genx.reject_audit_edit();
 CREATE TRIGGER freeze_subscription_results BEFORE UPDATE OR DELETE OR TRUNCATE ON genx.subscription_results FOR EACH STATEMENT EXECUTE FUNCTION genx.reject_audit_edit();
 CREATE TRIGGER freeze_subscription_events BEFORE UPDATE OR DELETE OR TRUNCATE ON genx.subscription_events FOR EACH STATEMENT EXECUTE FUNCTION genx.reject_audit_edit();`,
  down: `DROP TABLE genx.subscription_events,genx.subscription_results,genx.subscription_attempts,
 genx.subscription_invoices,genx.subscription_terms,genx.subscriptions;`,
}

const money = z.int().positive()
const date = z.iso.date().refine((value) => value >= '1000-01-01', 'Invalid subscription date')
const invoice = z.string().regex(/^GX-[A-Z][A-Z0-9_-]{1,31}-[1-9]\d{3}(0[1-9]|1[0-2])$/)
const reference = z
  .string()
  .trim()
  .regex(/^[A-Za-z0-9][A-Za-z0-9._/-]{0,79}$/)
export const changeSchema = z.strictObject({
  day: date,
  revision: z.int().nonnegative(),
  command: z.union([
    z.strictObject({ type: z.literal('payer'), enabled: z.literal(true), limit: money, expires: date }),
    z.strictObject({ type: z.literal('payer'), enabled: z.literal(false) }),
    z.strictObject({ type: z.literal('seats'), count: z.int().min(5).max(10000) }),
    z.strictObject({ type: z.literal('addon'), enabled: z.boolean() }),
    z.strictObject({
      type: z.literal('pay'),
      id: invoice,
      amount: money,
      ref: reference,
      timeout: z.boolean().default(true),
    }),
    z.strictObject({ type: z.literal('resolve'), id: invoice, ref: reference, success: z.boolean() }),
  ]),
})
export type Change = z.infer<typeof changeSchema>
const company = z.string().regex(/^[A-Z][A-Z0-9_-]{1,31}$/)
export const operatorInput = z.discriminatedUnion('type', [
  z.strictObject({ type: z.literal('close'), company }),
  z.strictObject({
    type: z.literal('enable'),
    company,
    owner: z.uuid(),
    desk: z.uuid(),
    mode: z.enum(['manual', 'sandbox']),
    start: z
      .string()
      .regex(/^[1-9]\d{3}-(0[1-9]|1[0-2])$/)
      .optional(),
  }),
  z.strictObject({
    type: z.literal('settle'),
    company,
    id: invoice,
    ref: reference,
    amount: money,
    success: z.boolean(),
    evidence: reference,
  }),
])
