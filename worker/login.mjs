/**
 * QR login running on GitHub Actions.
 * Publishes the QR into the repository and stores the new session encrypted,
 * so no repository secret has to be rewritten.
 */

import './env.mjs'
import { readFileSync } from 'node:fs'
import { TelegramClient } from 'telegram'
import { StringSession } from 'telegram/sessions/index.js'
import { Logger, LogLevel } from 'telegram/extensions/Logger.js'
import QRCode from 'qrcode'
import { encrypt, decrypt } from './crypto.mjs'

const TOKEN = process.env.GITHUB_TOKEN
const REPO = process.env.GITHUB_REPOSITORY
const API = `https://api.github.com/repos/${REPO}/contents`
const log = (...args) => console.log(new Date().toISOString(), ...args)

async function commitFile(path, contentBase64, message) {
  const head = await fetch(`${API}/${path}`, { headers: { authorization: `Bearer ${TOKEN}`, accept: 'application/vnd.github+json', 'user-agent': 'login' } })
  const sha = head.ok ? (await head.json()).sha : undefined
  const response = await fetch(`${API}/${path}`, {
    method: 'PUT',
    headers: { authorization: `Bearer ${TOKEN}`, accept: 'application/vnd.github+json', 'content-type': 'application/json', 'user-agent': 'login' },
    body: JSON.stringify({ message, content: contentBase64, ...(sha ? { sha } : {}) }),
  })
  return response.status
}

const client = new TelegramClient(new StringSession(''), Number(process.env.TG_API_ID), process.env.TG_API_HASH, {
  connectionRetries: 5,
  baseLogger: new Logger(LogLevel.NONE),
})

log('подключаюсь к Telegram')
await client.connect()

let published = 0
await client.signInUserWithQrCode({ apiId: Number(process.env.TG_API_ID), apiHash: process.env.TG_API_HASH }, {
  qrCode: async ({ token }) => {
    const url = `tg://login?token=${token.toString('base64url')}`
    const png = await QRCode.toBuffer(url, { width: 640, margin: 1 })
    const status = await commitFile('qr.png', png.toString('base64'), `qr ${new Date().toISOString()}`)
    await commitFile('qr-url.txt', Buffer.from(url).toString('base64'), 'qr url')
    published += 1
    log('QR опубликован', published, 'статус', status)
    log('ССЫЛКА', url)
  },
  password: async () => String(process.env.TG_2FA ?? ''),
  onError: (error) => log('ошибка:', error.message),
})

const session = client.session.save()
const current = JSON.parse(readFileSync(new URL('./extra.enc.json', import.meta.url), 'utf8'))
const extra = JSON.parse(decrypt(current) ?? '{}')
extra.TG_SESSION = session
const sealed = encrypt(JSON.stringify(extra))
const status = await commitFile('worker/extra.enc.json', Buffer.from(sealed).toString('base64'), 'login: store new session')
log('сессия сохранена:', status === 200 || status === 201)
const me = await client.getMe()
log('вошли как', me.username ?? me.id)
await client.disconnect()
process.exit(0)
