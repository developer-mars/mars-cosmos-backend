import { createHash, createHmac } from 'node:crypto'

/*
 * DigitalOcean Spaces (S3-compatible object storage), used for the shops' product photos in cloud backups.
 * The server never carries the photo bytes: it hands the shop's PC a short-lived signed link (AWS Signature V4, query
 * string form) and the PC uploads or downloads straight from Spaces. Nothing here needs an SDK.
 * Objects are private: shops/<shopId>/photos/<file>.
 */
export interface SpacesConfig {
  /** e.g. blr1.digitaloceanspaces.com (no bucket in front, no https://) */
  endpoint: string
  /** e.g. blr1 */
  region: string
  bucket: string
  key: string
  secret: string
}

export interface SpacesEnv { SPACES_ENDPOINT?: string | undefined; SPACES_REGION?: string | undefined; SPACES_BUCKET?: string | undefined; SPACES_KEY?: string | undefined; SPACES_SECRET?: string | undefined }

/** The storage settings, or null when it is not set up (photos then stay out of the cloud backup; the data still backs up). */
export function spacesFrom(env: SpacesEnv): SpacesConfig | null {
  const endpoint = (env.SPACES_ENDPOINT ?? '').trim().replace(/^https?:\/\//i, '').replace(/\/+$/, '')
  const bucket = (env.SPACES_BUCKET ?? '').trim()
  const key = (env.SPACES_KEY ?? '').trim()
  const secret = (env.SPACES_SECRET ?? '').trim()
  if (!endpoint || !bucket || !key || !secret) return null
  const region = (env.SPACES_REGION ?? '').trim() || endpoint.split('.')[0]!
  return { endpoint, region, bucket, key, secret }
}

const sha256hex = (d: string): string => createHash('sha256').update(d).digest('hex')
const hmac = (k: Buffer | string, d: string): Buffer => createHmac('sha256', k).update(d).digest()
/** RFC 3986 encoding as S3 wants it */
const enc = (s: string): string => encodeURIComponent(s).replace(/[!'()*]/g, (c) => '%' + c.charCodeAt(0).toString(16).toUpperCase())
const encPath = (p: string): string => p.split('/').map(enc).join('/')

/** Where an object lives: the shop's folder, then the file name. */
export const photoObjectKey = (shopId: string, file: string): string => `shops/${shopId}/photos/${file}`

/** A signed link for one object: PUT (upload), GET (download), HEAD (check) or DELETE. Valid for `expires` seconds (max 7 days). */
export function presign(cfg: SpacesConfig, method: 'GET' | 'PUT' | 'HEAD' | 'DELETE', objectKey: string, expires = 900, now: Date = new Date()): string {
  const amzDate = now.toISOString().replace(/[:-]|\.\d{3}/g, '') // 20130524T000000Z
  const date = amzDate.slice(0, 8)
  const host = `${cfg.bucket}.${cfg.endpoint}`
  const scope = `${date}/${cfg.region}/s3/aws4_request`
  const query: Record<string, string> = {
    'X-Amz-Algorithm': 'AWS4-HMAC-SHA256',
    'X-Amz-Credential': `${cfg.key}/${scope}`,
    'X-Amz-Date': amzDate,
    'X-Amz-Expires': String(Math.min(Math.max(1, Math.floor(expires)), 604800)),
    'X-Amz-SignedHeaders': 'host'
  }
  const canonicalQuery = Object.keys(query).sort().map((k) => `${enc(k)}=${enc(query[k]!)}`).join('&')
  const uri = '/' + encPath(objectKey)
  const canonical = [method, uri, canonicalQuery, `host:${host}\n`, 'host', 'UNSIGNED-PAYLOAD'].join('\n')
  const toSign = ['AWS4-HMAC-SHA256', amzDate, scope, sha256hex(canonical)].join('\n')
  const signingKey = hmac(hmac(hmac(hmac('AWS4' + cfg.secret, date), cfg.region), 's3'), 'aws4_request')
  const signature = createHmac('sha256', signingKey).update(toSign).digest('hex')
  return `https://${host}${uri}?${canonicalQuery}&X-Amz-Signature=${signature}`
}
