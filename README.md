# Courier API (Fastify)

Courier & logistics backend: customers ship parcels, admins assign couriers, couriers move shipments to delivery.

**Stack:** Fastify 5 · Postgres (`pg`) · Redis (optional) · JWT + rotating refresh tokens · Google sign-in · Stripe Checkout

## Run
```
createdb courier_api && createdb courier_api_test
cp .env.example .env        # fill JWT_ACCESS_SECRET (32+ chars)
npm install
ADMIN_EMAIL=you@x.com ADMIN_PASSWORD=... npm run create-admin
npm start                   # migrations run on boot
npm test
```

## Layout
`src/modules/<feature>/routes.js` is autoloaded and mounted at `/<feature>`; SQL lives in `repository.js`.
Shared pieces are in `src/plugins/`, schema changes in `src/migrations/NNN_*.sql` (applied once, in order).

## Rules worth knowing
- Roles: CUSTOMER, COURIER, ADMIN. Sign-up creates customers; admins create couriers.
- Price is computed server-side. Status changes follow a fixed state machine; who may make each change depends on role.
- Delivery needs the customer's 6-digit handover code (shown once; only its hash is stored; locks after 5 wrong tries).
- Deletes are soft. Critical actions are written to `audit_logs` in the same transaction.
- Redis is fail-open: if it is down, requests are still served.
