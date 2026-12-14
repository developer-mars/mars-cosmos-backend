import cors from '@fastify/cors'
import Fastify, { type FastifyInstance } from 'fastify'
import type { Config } from './config.js'
import type { Database } from './db.js'
import { randomBytes } from 'node:crypto'
import { existsSync } from 'node:fs'
import { resolve } from 'node:path'
import { fileURLToPath } from 'node:url'
import { loadSigner, makeSigner, pemFromEnv, type LicenceSigner } from './lib/licence.js'
import { makeMessenger, type Messenger } from './lib/messenger.js'
import { activateRoutes } from './routes/activate.js'
import { adminRoutes } from './routes/admin.js'
import { passwordRoutes } from './routes/password.js'
import { onboardingRoutes } from './routes/onboarding.js'
import { healthRoutes } from './routes/health.js'
import { dashboardRoutes } from './routes/dashboard.js'
import { planRoutes } from './routes/plans.js'
import { addonRoutes } from './routes/addons.js'
import { teamRoutes } from './routes/team.js'
import { roleRoutes } from './routes/roles.js'
import { auditRoutes } from './routes/audit.js'
import { errorRoutes } from './routes/errors.js'
import { paymentRoutes } from './routes/payments.js'
import { shopRoutes } from './routes/shop.js'
import { pinResetRoutes } from './routes/pinreset.js'
import { plannedRoutes } from './routes/planned.js'
import { refreshRoutes } from './routes/refresh.js'
import { cloudBackupRoutes } from './routes/cloudbackup.js'
import { spacesFrom } from './lib/spaces.js'
import { shopProfileRoutes } from './routes/shopprofile.js'

declare module 'fastify' {
  interface FastifyInstance {
    /** null when MONGODB_URI is not set */
    database: Database | null
  }
}

/** The deployed admin website (mars-admin-portal on DigitalOcean): allowed whatever CORS_ORIGIN says. */
const ADMIN_WEBSITE = 'https://mars-cosmos-admin-h4vic.ondigitalocean.app'

/** The licence signer from LICENCE_PRIVATE_KEY, else LICENCE_PRIVATE_KEY_FILE. A FILE value that is no existing file
 *  but looks like a key (no path separator, no .pem) is taken as the key itself: an easy mix-up on cloud hosts. */
function licenceSigner(config: Config): LicenceSigner | null {
  if (config.LICENCE_PRIVATE_KEY) return makeSigner(pemFromEnv(config.LICENCE_PRIVATE_KEY))
  const file = config.LICENCE_PRIVATE_KEY_FILE
  if (!file) return null
  const path = resolve(fileURLToPath(new URL('../', import.meta.url)), file)
  if (existsSync(path)) return loadSigner(path)
  if (file.includes('-----BEGIN') || !/[\\/]|\.pem$/i.test(file)) {
    console.warn('LICENCE_PRIVATE_KEY_FILE holds the key itself, not a file name: using it as the key. Rename the variable to LICENCE_PRIVATE_KEY.')
    return makeSigner(pemFromEnv(file))
  }
  throw new Error('LICENCE_PRIVATE_KEY_FILE: the licence key file was not found. On a cloud host put the key in LICENCE_PRIVATE_KEY instead.')
}

/** Builds the server without starting it, so tests can call it with app.inject(). */
export interface AppOptions { messenger?: Messenger; signer?: LicenceSigner | null; emailDomainOk?: (email: string) => Promise<boolean> }

export async function buildApp(config: Config, database: Database | null = null, options: AppOptions = {}): Promise<FastifyInstance> {
  const app = Fastify({ logger: process.env['NODE_ENV'] === 'test' ? false : { level: 'info' } })
  app.decorate('database', database)
  // CORS_ORIGIN (comma separated; quotes and a trailing / are ignored) plus the deployed admin website, always allowed
  const origins = [...new Set([...config.CORS_ORIGIN.split(','), ADMIN_WEBSITE].map((s) => s.trim().replace(/^["']|["']$/g, '').replace(/\/+$/, '')).filter(Boolean))]
  if (process.env['NODE_ENV'] !== 'test') console.log(`Websites allowed to call the API: ${origins.join(', ')}`)
  // credentials: the website on another address sends the staff session cookie
  await app.register(cors, { origin: origins, credentials: true, methods: ['GET', 'HEAD', 'POST', 'PUT', 'PATCH', 'DELETE'] })
  // The session cookie is SameSite=None over https, so refuse changes sent by a browser from any other website.
  // Requests without an Origin (the desktop app, curl) and from this server's own pages are not affected.
  app.addHook('onRequest', async (req, reply) => {
    const origin = req.headers.origin
    if (!origin || req.method === 'GET' || req.method === 'HEAD' || req.method === 'OPTIONS' || origins.includes(origin)) return
    try { if (new URL(origin).host === req.headers.host) return } catch { /* a malformed Origin is refused below */ }
    return reply.code(403).send({ error: 'This website may not call the MARS server.' })
  })
  await app.register(healthRoutes)
  const messenger = options.messenger ?? makeMessenger(config)
  const signer = options.signer !== undefined ? options.signer : licenceSigner(config)
  // one secret for one-time codes and staff sessions (random per run when OTP_SECRET is not set: sessions then end on restart)
  const secret = config.OTP_SECRET ?? randomBytes(32).toString('hex')
  await app.register(adminRoutes(secret, process.env['NODE_ENV'] === 'production', messenger))
  await app.register(passwordRoutes({ secret, messenger, webUrl: config.WEB_URL ?? ADMIN_WEBSITE }))
  await app.register(dashboardRoutes(secret))
  await app.register(planRoutes(secret))
  await app.register(addonRoutes(secret))
  await app.register(teamRoutes(secret))
  await app.register(roleRoutes(secret))
  await app.register(auditRoutes(secret))
  await app.register(errorRoutes(secret))
  await app.register(paymentRoutes(secret))
  await app.register(shopRoutes(secret, messenger))
  await app.register(onboardingRoutes({ config, messenger, otpSecret: secret, ...(options.emailDomainOk ? { emailDomainOk: options.emailDomainOk } : {}) }))
  await app.register(activateRoutes(config, signer))
  await app.register(pinResetRoutes({ config, messenger, secret }))
  await app.register(refreshRoutes(signer))
  await app.register(cloudBackupRoutes(spacesFrom(config)))
  await app.register(shopProfileRoutes())
  await app.register(plannedRoutes)
  return app
}
