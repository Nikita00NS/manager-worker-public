/** Gmail over IMAP/SMTP with an app password — no weekly OAuth re-auth. */

import { ImapFlow } from 'imapflow'
import nodemailer from 'nodemailer'

const user = () => process.env.MAIL_USER ?? ''
const pass = () => process.env.MAIL_APP_PASSWORD ?? ''
export const mailReady = () => Boolean(user() && pass())

function imap() {
  return new ImapFlow({ host: 'imap.gmail.com', port: 993, secure: true, auth: { user: user(), pass: pass() }, logger: false })
}

/** Finds the teacher's address from previous sent homework with the same subject. */
function decodeHeader(value) {
  return String(value).replace(/=\?([^?]+)\?([bqBQ])\?([^?]*)\?=/g, (_, charset, enc, data) => {
    if (enc.toUpperCase() === 'B') return Buffer.from(data, 'base64').toString('utf8')
    const bytes = data.replace(/_/g, ' ').replace(/=([0-9A-F]{2})/gi, (m, hex) => String.fromCharCode(parseInt(hex, 16)))
    return Buffer.from(bytes, 'binary').toString('utf8')
  })
}

export async function findTeacher(subject) {
  if (!mailReady()) throw new Error('почта не настроена: нужен пароль приложения')
  const client = imap()
  await client.connect()
  try {
    let lock
    try { lock = await client.getMailboxLock('[Gmail]/Отправленные') } catch { lock = await client.getMailboxLock('[Gmail]/Sent Mail') }
    try {
      const ids = await client.search({ subject: 'Сирик' })
      const list = Array.isArray(ids) ? ids : []
      for (const id of list.slice(-40).reverse()) {
        const message = await client.fetchOne(String(id), { headers: ['to', 'subject'], uid: true })
        const raw = String(message?.headers ?? '')
        const subjectHeader = decodeHeader(raw.match(/^Subject:\s*(.*)$/mi)?.[1] ?? '')
        const toHeader = (raw.match(/^To:\s*(.*)$/mi)?.[1] ?? '').replace(/<[^>]+>|<|>/g, '').trim()
        if (subjectHeader.toLowerCase().includes(subject.toLowerCase()) && toHeader) return toHeader
      }
      return ''
    } finally { lock?.release() }
  } finally {
    await client.logout().catch(() => undefined)
  }
}

export async function sendMail({ to, subject, text, attachments = [] }) {
  if (!mailReady()) throw new Error('почта не настроена: нужен пароль приложения')
  const transport = nodemailer.createTransport({
    host: 'smtp.gmail.com', port: 465, secure: true,
    auth: { user: user(), pass: pass() },
  })
  return transport.sendMail({
    from: process.env.MAIL_FROM ?? `Сирик Никита <${user()}>`,
    to, subject, text,
    attachments: attachments.map(file => ({
      filename: file.filename ?? 'photo.jpg',
      content: Buffer.from(file.base64, 'base64'),
      contentType: file.mimeType ?? 'image/jpeg',
    })),
  })
}
