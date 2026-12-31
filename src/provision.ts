import { createPool } from './database.ts'
import { databaseUrl } from './config.ts'
import { hashPassword, parseLogin } from './credentials.ts'

type Branch = { id: string; name: string }
type Account = {
  username?: string
  password?: string
  googleSub?: string
  role: string
  name: string
  branches: string[]
}
type Setup = { company: string; name: string; branches: Branch[]; accounts: Account[] }

// Run once per new company using trusted operator input. Never accept this over HTTP.
async function provision(input: Setup) {
  const { company, name, branches, accounts } = input
  if (!Array.isArray(branches) || !branches.length || !Array.isArray(accounts) || !accounts.length)
    throw new Error('Missing branches or accounts')
  const pool = createPool(databaseUrl(process.env.DATABASE_URL))
  try {
    const client = await pool.connect()
    try {
      await client.query('BEGIN')
      await client.query('INSERT INTO genx.companies(code,name) VALUES($1,$2)', [company, name])
      for (const branch of branches) {
        await client.query('INSERT INTO genx.branches(company,id,name) VALUES($1,$2,$3)',
          [company, branch.id, branch.name])
      }
      for (const account of accounts) {
        const { username, password, googleSub, role, name, branches } = account
        if (!Array.isArray(branches) || branches.length === 0) throw new Error('Missing membership')
        if (username !== undefined) {
          const parsed = parseLogin(username === 'customer' ? username : username + '.' + company, company)
          if (!parsed || parsed.username !== username || parsed.company !== company ||
              (username === 'customer') !== (role === 'Customer')) throw new Error('Invalid login')
        }
        if ((password === undefined) !== (username === undefined)) throw new Error('Incomplete credentials')
        if (password !== undefined && typeof password !== 'string') throw new Error('Invalid password')
        const hash = password === undefined ? null : await hashPassword(password)
        const result = await client.query(
          `INSERT INTO genx.accounts(company,name,role,username,password_hash,google_sub)
           VALUES($1,$2,$3,$4,$5,$6) RETURNING id`, [company, name, role, username, hash, googleSub])
        for (const branch of branches) {
          await client.query('INSERT INTO genx.memberships(company,account,branch) VALUES($1,$2,$3)',
            [company, result.rows[0].id, branch])
        }
      }
      await client.query('COMMIT')
    } catch (error) {
      await client.query('ROLLBACK')
      throw error
    } finally {
      client.release()
    }
  } finally {
    await pool.end()
  }
}

async function run() {
  if (process.stdin.isTTY) throw new Error('Redirect a private provisioning document')
  let raw = ''
  process.stdin.setEncoding('utf8')
  for await (const chunk of process.stdin) raw += chunk
  await provision(JSON.parse(raw))
  console.log(JSON.stringify({ event: 'company_created' }))
}

run().catch(() => {
  console.error(JSON.stringify({ event: 'provision_failed', hint: 'Check company, active schema and input fields' }))
  process.exitCode = 1
})
