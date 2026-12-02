# MARS Admin Backend

The MARS server for **Mars Cosmos**. Node.js + Fastify + MongoDB Atlas.

- **Who calls it:**
  - the **admin website** (the separate `mars-admin-portal` project) for staff sign-in, onboarding, the dashboard, shops, plans, payments, the team and the audit log;
  - the **Mars Cosmos desktop app** (`mars-pos-desktop`) for activation, the licence check, owner PIN reset and cloud backup / restore.
- **History:** until 30 Nov 2026 this code was the `server/` folder of `mars-admin-portal`. Its earlier commits came with it.

## Run it

```
npm install
copy .env.example .env        (then edit .env)
npm run dev                   API on http://127.0.0.1:4100 (restarts on changes)
npm test
npm run typecheck
npm run build                 compiles to dist/
npm start                     runs dist/index.js (production)
```

The admin website's development server (Vite, port 5173) forwards `/api/...` to `http://127.0.0.1:4100`, so start this backend first. In production set `CORS_ORIGIN` to the website's address.

Without `MONGODB_URI` the server still starts (only `/health` works).

## Other commands

| Command | What it does |
|---|---|
| `npm run db:setup` | Creates the collections with validators and indexes. Safe to run again; it never deletes data. |
| `npm run db:rename-tenant` | One-time move of old `tenantId` fields to `shopId` |
| `ADMIN_PASSWORD=... npm run admin:create -- <email> <name> <Admin\|Support\|Sales>` | Creates a staff login for the admin website |
| `npm run licence:keygen -- licence-private.pem` | Makes the licence signing key pair (put the printed public key in the desktop app) |
| `npm run email:preview -- <file.html>` | One page showing every email the server sends |

## Create the database (MongoDB Atlas)

1. Atlas → **Database Access** → add a database user with `readWrite` on your database. Atlas → **Network Access** → allow the server's IP.
2. Atlas → **Connect → Drivers** → copy the connection string into `.env` as `MONGODB_URI`. This is a secret: never commit `.env`.
3. `npm run db:setup`.

Database names cannot contain spaces: use `mars_cosmos`.

## Collections

`shops`, `owners`, `otp_verifications`, `activation_keys`, `devices`, `pin_resets`, `audit_log`, `admin_users`, `admin_password_resets`, `plans`, `addons`, `invoices` (payments are recorded on them), `counters`, `cloud_backups` and the cloud backup copies `pos_<table>` (snake_case plurals; fields are camelCase; every shop record carries `shopId`). Definitions: `src/collections.ts`.

## Built

1. **Onboard a shop** (`POST /v1/onboarding/otp`, `/verify`, `/submit`): owner and shop details, mobile and email verified by a 6-digit code, **Application mode** (Online: data on the PC + cloud backup and restore; Offline: data on the PC only). Saves `shops`, `owners` and an `activation_keys` row and sends the `MARS-XXXX-XXXX-XXXX` key.
2. **`POST /v1/activate`** `{key, mobile, machine}` → `{licence, shop, owner}`: binds the key to the PC (same PC may re-activate; another PC gets 409) and returns the Ed25519-signed `MARSL1.…` licence (with the mode).
3. **`POST /v1/refresh`**: the app's licence check at every start, every 6 hours and "Check with MARS now". Returns a fresh licence from MongoDB (renewals, plan and mode changes).
4. **Owner PIN reset** by email: `/v1/pin-reset/*`.
5. **Cloud backup** (online shops only): `POST /v1/backup/cloud/start` → `/rows` (≤ 1,000 per call) → `/finish`. Every record is stored in `pos_<table>` with `shopId` and `backupId`; one complete copy per shop. **Restore**: `/latest`, `/download`. PIN hashes, the recovery code and the licence are never received.
6. **Staff sign-in** for the website: `POST /v1/admin/login` (5 wrong passwords lock the account for 15 minutes), signed httpOnly session cookie (8 hours), roles Admin / Support / Sales.
7. **Shop name and phone from the app** (`POST /v1/shop/profile` `{key, machine, name, phone}`): Settings → Shop in the desktop app updates `shops.name` and `shops.contactNumber` (an empty phone keeps the number), with an `audit_log` entry `shop_profile_updated`. Same caller check as `/v1/refresh`.
8. **Admin website data:** dashboard, shops, shop detail, plans and add-ons, payments and invoices, team, audit log.

Not built yet (answer `501`): free trial (`/v1/trial/*`), WhatsApp sending in production.

The request and licence formats are described in `mars-pos-desktop` → `project-notes/licence/licence.md`. The desktop app also contains a development stand-in of the app endpoints (`src/main/devserver/`); keep `src/lib/emailTemplates.ts` the same in both.

## Security rules to keep

- Passwords and PINs only as hashes; reset tokens and OTPs only as hashes, single use, short expiry.
- Every query filters by `shopId` in one place.
- Rate-limit OTP and reset requests; same response whether or not an account exists.
- Never log secrets or full mobile/email values.
- Keep the licence private key (`*.pem`) and `.env` out of git.
