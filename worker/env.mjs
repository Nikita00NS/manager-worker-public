/**
 * Loads configuration before any other module reads process.env.
 * ESM evaluates imports first, so this file must be imported above agent/index helpers.
 */

import { readFileSync } from 'node:fs'
import { decrypt } from './crypto.mjs'

// 1) One base64 JSON secret may carry the whole configuration.
if (process.env.CONFIG) {
  try {
    const config = JSON.parse(Buffer.from(process.env.CONFIG, 'base64').toString('utf8'))
    for (const [key, value] of Object.entries(config)) {
      if (!process.env[key] && value !== undefined && value !== null) process.env[key] = String(value)
    }
  } catch (error) {
    console.log('CONFIG parse failed', error?.message ?? error)
  }
}

// MAX is disabled at the user's request: drop the token so the MAX loop never starts.
delete process.env.MAX_TOKEN

// 2) Extra provider keys travel encrypted in the repository, decrypted with STATE_KEY.
try {
  const raw = readFileSync(new URL('./extra.enc.json', import.meta.url), 'utf8')
  const extra = JSON.parse(decrypt(raw) ?? '{}')
  for (const [key, value] of Object.entries(extra)) {
    if (!process.env[key] && value) process.env[key] = String(value)
  }
} catch { /* optional */ }
