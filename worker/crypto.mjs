/** State is encrypted before it is committed to a public repository. */

import { createCipheriv, createDecipheriv, createHash, randomBytes } from 'node:crypto'

const key = () => createHash('sha256').update(process.env.STATE_KEY ?? '').digest()

export function encrypt(text) {
  if (!process.env.STATE_KEY) return null
  const iv = randomBytes(12)
  const cipher = createCipheriv('aes-256-gcm', key(), iv)
  const data = Buffer.concat([cipher.update(text, 'utf8'), cipher.final()])
  return JSON.stringify({
    v: 1,
    iv: iv.toString('base64'),
    tag: cipher.getAuthTag().toString('base64'),
    data: data.toString('base64'),
  }, null, 2)
}

export function decrypt(raw) {
  if (!process.env.STATE_KEY) return null
  try {
    const payload = JSON.parse(raw)
    if (payload.v !== 1) return null
    const decipher = createDecipheriv('aes-256-gcm', key(), Buffer.from(payload.iv, 'base64'))
    decipher.setAuthTag(Buffer.from(payload.tag, 'base64'))
    const text = Buffer.concat([decipher.update(Buffer.from(payload.data, 'base64')), decipher.final()]).toString('utf8')
    return text
  } catch { return null }
}
