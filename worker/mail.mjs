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
export async function findTeacher(subject) {
  if (!mailReady()) throw new Error('почта не настроена: нужен пароль приложения')
  const client = imap()
  await client.connect()
  try {
    const sent = await client.getMailboxLock('"[Gmail]/Отправленные"').catch(() => client.getMailboxLock('"[Gmail]/Sent Mail"'))
    const result = await client.search({ raw: `TEXT "Сирик"` }).catch(() => [])
    const ids = Array.isArray(result) ? result : []
    for (const id of ids.slice(-25).reverse()) {
      const message = await client.fetchOne(String(id), { headers: true })
      const subjectHeader = String(message.headers?.get?.('subject') ?? '')
      const toHeader = String(message.headers?.get?.('to') ?? '')
      if (subjectHeader.toLowerCase().includes(subject.toLowerCase()) && toHeader) return toHeader
    }
    return ''
  } finally {
    try { sent.release() } catch {}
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
