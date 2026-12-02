import { describe, expect, it } from 'vitest'
import { photoObjectKey, presign, spacesFrom } from '../src/lib/spaces.js'

describe('DigitalOcean Spaces links', () => {
  it('signs exactly like the AWS Signature V4 example (presigned GET of test.txt)', () => {
    const cfg = { endpoint: 's3.amazonaws.com', region: 'us-east-1', bucket: 'examplebucket', key: 'AKIAIOSFODNN7EXAMPLE', secret: 'wJalrXUtnFEMI/K7MDENG/bPxRfiCYEXAMPLEKEY' }
    const url = presign(cfg, 'GET', 'test.txt', 86400, new Date('2013-05-24T00:00:00Z'))
    expect(url).toContain('X-Amz-Signature=aeeed9bbccd4d02ee5c0109b86d86835f995330da4c265957d157751f604d404')
    expect(url.startsWith('https://examplebucket.s3.amazonaws.com/test.txt?')).toBe(true)
  })
  it('builds a private per-shop key and a DigitalOcean address', () => {
    expect(photoObjectKey('shop-1', 'abc-blue.jpg')).toBe('shops/shop-1/photos/abc-blue.jpg')
    const cfg = spacesFrom({ SPACES_ENDPOINT: 'https://blr1.digitaloceanspaces.com/', SPACES_BUCKET: 'mars', SPACES_KEY: 'k', SPACES_SECRET: 's' })!
    expect(cfg).toMatchObject({ endpoint: 'blr1.digitaloceanspaces.com', region: 'blr1', bucket: 'mars' })
    expect(presign(cfg, 'PUT', photoObjectKey('shop-1', 'a.jpg'))).toMatch(/^https:\/\/mars\.blr1\.digitaloceanspaces\.com\/shops\/shop-1\/photos\/a\.jpg\?X-Amz-Algorithm=AWS4-HMAC-SHA256&/)
  })
  it('is not set up unless endpoint, bucket, key and secret are all there', () => {
    expect(spacesFrom({})).toBeNull()
    expect(spacesFrom({ SPACES_ENDPOINT: 'blr1.digitaloceanspaces.com', SPACES_BUCKET: 'mars', SPACES_KEY: 'k' })).toBeNull()
  })
})
