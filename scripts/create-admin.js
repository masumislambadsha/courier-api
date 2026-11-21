// Usage: ADMIN_EMAIL=a@b.com ADMIN_PASSWORD=... npm run create-admin
import { buildApp } from '../src/app.js'
import { usersRepository } from '../src/modules/auth/repository.js'
import { hashPassword } from '../src/modules/auth/password.js'

const { ADMIN_EMAIL, ADMIN_PASSWORD, DATABASE_URL } = process.env
if (!ADMIN_EMAIL || ADMIN_PASSWORD?.length < 8)
  throw new Error('Set ADMIN_EMAIL and ADMIN_PASSWORD (8+ chars)')

const app = buildApp({ databaseUrl: DATABASE_URL, jwtSecret: 'unused-by-this-script' })
await app.ready()
const admin = await usersRepository(app).create({
  name: 'Admin',
  email: ADMIN_EMAIL,
  passwordHash: await hashPassword(ADMIN_PASSWORD),
  role: 'ADMIN',
})
console.log(`Admin created: ${admin.email}`)
await app.close()
