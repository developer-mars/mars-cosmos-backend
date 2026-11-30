import { existsSync } from 'node:fs'
import { buildApp } from './app.js'
import { loadConfig } from './config.js'
import { connectDb, type Database } from './db.js'

const config = loadConfig()
let database: Database | null = null

if (config.MONGODB_URI) {
  try {
    database = await connectDb(config.MONGODB_URI, config.MONGODB_DB)
    console.log(`MongoDB connected, database "${config.MONGODB_DB}".`)
  } catch (e) {
    console.error('Could not connect to MongoDB:', e instanceof Error ? e.message : e)
    process.exit(1)
  }
} else {
  console.warn('MONGODB_URI is empty: starting without a database (only /health works).')
}

const app = await buildApp(config, database)
const stop = async () => { await app.close(); await database?.close(); process.exit(0) }
process.on('SIGINT', stop)
process.on('SIGTERM', stop)

// In a cloud container 127.0.0.1 cannot be reached by the platform's health check or router, so listen on every
// interface there. DigitalOcean App Platform (and other buildpack hosts) run the app from /workspace.
const inContainer = Boolean(process.env['KUBERNETES_SERVICE_HOST']) || process.cwd() === '/workspace' || existsSync('/workspace/package.json') || existsSync('/.dockerenv')
const loopback = ['127.0.0.1', 'localhost', '::1'].includes(config.HOST)
if (inContainer && loopback) console.warn(`HOST=${config.HOST} is unreachable in a cloud container: listening on 0.0.0.0 instead.`)
await app.listen({ port: config.PORT, host: inContainer && loopback ? '0.0.0.0' : config.HOST })
