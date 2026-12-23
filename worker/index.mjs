/**
 * Long-lived account worker for GitHub Actions.
 * Polls the owner's chats directly (no dependency on update events), answers,
 * keeps memory in state.json, and hands the baton to the next run.
 */

import './env.mjs'
import { readFileSync } from 'node:fs'
import { TelegramClient } from 'telegram'
import { StringSession } from 'telegram/sessions/index.js'
import { Logger, LogLevel } from 'telegram/extensions/Logger.js'
import { Api } from 'telegram'
import { answer, probeProviders } from './agent.mjs'
import { encrypt, decrypt } from './crypto.mjs'
import { maxLoop, maxReady } from './max.mjs'

const MARK = '\u2063'
const SELF_ID = String(process.env.TG_SELF_ID ?? '')
const OWNERS = String(process.env.TELEGRAM_OWNER_ID ?? '').split(',').map(v => v.trim()).filter(Boolean)
const HEARTBEAT = process.env.HEARTBEAT_URL ?? ''
const REPO = process.env.GITHUB_REPOSITORY ?? ''
const TOKEN = process.env.GITHUB_TOKEN ?? ''
const MAX_RUNTIME_MS = Number(process.env.MAX_RUNTIME_MS ?? 20_700_000) // 5h45m
const POLL_MS = Number(process.env.POLL_MS ?? 4_000)

const log = (...args) => console.log(new Date().toISOString(), ...args)

async function beat(status, extra = {}) {
  if (!HEARTBEAT) return
  try {
    await fetch(HEARTBEAT, {
      method: 'POST',
      headers: { 'content-type': 'application/json' },
      body: JSON.stringify({ status, ...extra }),
      signal: AbortSignal.timeout(8_000),
    })
  } catch { /* diagnostics only */ }
}

function seedFacts() {
  try {
    const seed = JSON.parse(readFileSync('memory.seed.json', 'utf8'))
    return { facts: seed.facts ?? [], reminders: seed.reminders ?? [], forget: seed.forget ?? [] }
  } catch { return { facts: [], reminders: [], forget: [] } }
}

function loadState() {
  const empty = { facts: [], reminders: [], messages: [], cursors: {} }
  // The state file lives in the repository root; the worker runs inside worker/.
  for (const candidate of ['../state.enc.json', 'state.enc.json', '../state.json', 'state.json']) {
    try {
      const file = readFileSync(candidate, 'utf8')
      const text = candidate.includes('.enc.') ? decrypt(file) : file
      if (!text) { log('state не расшифрован:', candidate); continue }
      const raw = JSON.parse(text)
      log('state загружен:', candidate, '| сообщений:', (raw.messages ?? []).length)
      return {
        facts: raw.facts ?? [],
        reminders: raw.reminders ?? [],
        messages: raw.messages ?? [],
        cursors: raw.cursors ?? {},
        connectedAt: raw.connectedAt ?? null,
        connectedAs: raw.connectedAs ?? null,
      }
    } catch { /* try next candidate */ }
  }
  log('state не найден — начинаю с чистого листа')
  return empty
}

const state = loadState()
const seed = seedFacts()
const forgotten = new Set(seed.forget ?? [])
state.facts = state.facts.filter(fact => !forgotten.has(fact))
state.facts = [...new Set([...state.facts, ...seed.facts])].slice(-80)
state.reminders = state.reminders.filter(item => new Date(item.at).getTime() > Date.now())
// Seed reminders are only for the future; stale ones must never fire again.
const seedReminders = (seed.reminders ?? []).filter(item => new Date(item.at).getTime() > Date.now())
state.reminders = [...state.reminders, ...seedReminders].filter((item, index, all) => all.findIndex(other => other.text === item.text) === index).slice(-50)
let dirty = false
let lastFlush = 0

async function flush(force = false) {
  if (!REPO || !TOKEN) return
  if (!dirty && !force) return
  const body = {
    facts: state.facts,
    reminders: state.reminders,
    messages: state.messages.slice(-60),
    cursors: state.cursors,
    connectedAt: state.connectedAt ?? null,
    connectedAs: state.connectedAs ?? null,
    providerProbe: state.providerProbe ?? null,
    updatedAt: new Date().toISOString(),
  }
  try {
    const api = `https://api.github.com/repos/${REPO}/contents/state.json`
    const payload = encrypt(JSON.stringify(body, null, 2))
    if (!payload) { log('STATE_KEY missing, skip flush'); return }
    const apiFile = `https://api.github.com/repos/${REPO}/contents/state.enc.json`
    const head = await fetch(apiFile, { headers: { authorization: `Bearer ${TOKEN}`, accept: 'application/vnd.github+json', 'user-agent': 'manager-worker' } })
    const sha = head.ok ? (await head.json()).sha : undefined
    const put = await fetch(apiFile, {
      method: 'PUT',
      headers: { authorization: `Bearer ${TOKEN}`, accept: 'application/vnd.github+json', 'content-type': 'application/json', 'user-agent': 'manager-worker' },
      body: JSON.stringify({ message: `state: ${new Date().toISOString()}`, content: Buffer.from(payload).toString('base64'), ...(sha ? { sha } : {}) }),
    })
    if (put.ok) {
      dirty = false
      lastFlush = Date.now()
      try {
        // Public diagnostics: health numbers only, never personal content.
        const diagPath = `https://api.github.com/repos/${REPO}/contents/diag.json`
        const headDiag = await fetch(diagPath, { headers: { authorization: `Bearer ${TOKEN}`, accept: 'application/vnd.github+json', 'user-agent': 'manager-worker' } })
        const diagSha = headDiag.ok ? (await headDiag.json()).sha : undefined
        await fetch(diagPath, {
          method: 'PUT',
          headers: { authorization: `Bearer ${TOKEN}`, accept: 'application/vnd.github+json', 'content-type': 'application/json', 'user-agent': 'manager-worker' },
          body: JSON.stringify({
            message: `diag ${new Date().toISOString()}`,
            content: Buffer.from(JSON.stringify({
              at: new Date().toISOString(),
              connectedAs: state.connectedAs ?? null,
              connectedAt: state.connectedAt ?? null,
              facts: (state.facts ?? []).length,
              reminders: (state.reminders ?? []).length,
              messages: (state.messages ?? []).length,
              cursors: Object.keys(state.cursors ?? {}).length,
              probe: state.providerProbe ?? null,
            }, null, 2)).toString('base64'),
            ...(diagSha ? { sha: diagSha } : {}),
          }),
        })
      } catch { /* diagnostics must never break replies */ }
    }
    else log('flush failed', put.status)
  } catch (error) {
    log('flush error', error?.message ?? error)
  }
}

async function dispatchNext() {
  if (!REPO || !TOKEN) return
  try {
    await fetch(`https://api.github.com/repos/${REPO}/actions/workflows/worker.yml/dispatches`, {
      method: 'POST',
      headers: { authorization: `Bearer ${TOKEN}`, accept: 'application/vnd.github+json', 'content-type': 'application/json', 'user-agent': 'manager-worker' },
      body: JSON.stringify({ ref: 'main' }),
    })
    log('next run dispatched')
  } catch (error) { log('dispatch failed', error?.message ?? error) }
}

await beat('starting', { model: process.env.OPENAI_MODEL ?? '', hasSession: Boolean(process.env.TG_SESSION) })

const client = new TelegramClient(
  new StringSession(process.env.TG_SESSION ?? ''),
  Number(process.env.TG_API_ID),
  process.env.TG_API_HASH,
  { connectionRetries: 8, baseLogger: new Logger(LogLevel.NONE) },
)
// Telegram rejects a second connection on the same session key; retry around it.
let me = null
for (let attempt = 1; attempt <= 12 && me === null; attempt += 1) {
  try {
    await client.connect()
    me = await client.getMe()
  } catch (error) {
    const message = String(error?.message ?? error)
    const duplicated = /AUTH_KEY_DUPLICATED|AUTH_KEY_INVALID|AUTH_KEY_UNREGISTERED/i.test(message)
    log(`connect attempt ${attempt} failed: ${message.slice(0, 120)}`)
    try { await client.disconnect() } catch { /* ignore */ }
    await new Promise(resolve => setTimeout(resolve, duplicated ? 20_000 : 8_000))
    if (/AUTH_KEY_INVALID|AUTH_KEY_UNREGISTERED/i.test(message)) {
      log('session is no longer valid — a new login is required')
      process.exit(3)
    }
  }
}
if (me === null) {
  log('could not connect to Telegram, exiting')
  process.exit(4)
}
state.connectedAt = new Date().toISOString()
state.connectedAs = me.username ?? String(me.id)
dirty = true
await beat('connected', { as: state.connectedAs })
log('connected as', state.connectedAs)

// Which model providers actually answer from this network.
try {
  state.providerProbe = await probeProviders()
  log('provider probe:', JSON.stringify(state.providerProbe))
  await flush(true)
} catch (error) { log('probe failed', error?.message ?? error) }

const started = Date.now()
let cycles = 0

if (maxReady()) {
  void maxLoop({
    budgetMs: MAX_RUNTIME_MS,
    onBeat: (status, extra) => beat(status, extra),
    onText: async (text) => {
      await beat('max-handling', { len: text.length })
      const reply = await answer(state, text)
      dirty = true
      await flush(true)
      return reply
    },
  })
}

async function proactiveTick() {
  const nowMs = Date.now()
  const hourMoscow = (new Date().getUTCHours() + 3) % 24
  if (hourMoscow < 8 || hourMoscow >= 22) return
  const last = Number(state.lastProactiveAt ?? 0)
  const gap = Number(process.env.PROACTIVE_GAP_HOURS ?? 3) * 3_600_000
  if (nowMs - last < gap) return
  try {
    const text = await answer(state, `[служебная задача] Напиши мне первой короткое живое сообщение (1–2 строки) от лица Саши: спроси, как дела или как прошёл день. Сегодня ${new Date(Date.now() + 3 * 3600_000).toLocaleDateString('ru-RU', { day: 'numeric', month: 'long', weekday: 'long' })}. Не упоминай поезда, самолёты и Калининград — эта поездка давно прошла. Никаких служебных слов и «я напомню по расписанию».`)
    if (text) {
      await client.sendMessage(Number(OWNERS[0]), { message: text })
      state.lastProactiveAt = nowMs
      dirty = true
      await flush(true)
      await beat('proactive', { text: text.slice(0, 80) })
    }
  } catch (error) {
    log('proactive failed', error?.message ?? error)
  }
}

async function deliverReminders() {
  const now = Date.now()
  const due = (state.reminders ?? []).filter(item => new Date(item.at).getTime() <= now)
  if (due.length === 0) return
  state.reminders = (state.reminders ?? []).filter(item => new Date(item.at).getTime() > now)
  dirty = true
  for (const reminder of due) {
    try {
      await client.sendMessage(Number(OWNERS[0]), { message: `⏰ Напоминание: ${reminder.text}` })
      await beat('reminder-sent', { text: reminder.text.slice(0, 60) })
    } catch (error) { log('reminder failed', error?.message ?? error) }
  }
  await flush(true)
}

while (Date.now() - started < MAX_RUNTIME_MS) {
  cycles += 1
  await deliverReminders()
  try {
    const dialogs = await client.getDialogs({ limit: 60 })
    const myUsername = String(process.env.TG_MY_USERNAME ?? 'Alexandra_meneger_ns').toLowerCase()
    for (const dialog of dialogs) {
      const peerId = String(dialog.entity?.id ?? '')
      const fromOwner = OWNERS.includes(peerId)
      const entity = dialog.entity ?? {}
      const isBot = Boolean(entity.bot)
      const isChannel = Boolean(dialog.isChannel)
      const isUser = Boolean(dialog.isUser)
      const isGroup = Boolean(dialog.isGroup)
      const isFilmGroup = isGroup && /команда фильма/i.test(String(dialog.title ?? ''))
      // Channels, bots and unrelated groups are never answered.
      if (!fromOwner && (isChannel || isBot)) continue
      if (!fromOwner && !isUser && !isFilmGroup) continue
      const messages = await client.getMessages(dialog.entity, { limit: 6 })
      const nowSeconds = Math.floor(Date.now() / 1000)
      const incoming = messages
        .filter(message => message.out === false)
        .filter(message => !message.date || nowSeconds - Number(message.date) < 20 * 60)
        .filter(message => String(message.message ?? '').trim() !== '' || message.media)
        .filter(message => !String(message.message ?? '').startsWith(MARK))
        .filter(message => Number(message.id) > Number(state.cursors[peerId] ?? 0))
        .sort((a, b) => Number(a.id) - Number(b.id))
      for (const message of incoming) {
        state.cursors[peerId] = Number(message.id)
        // Mark as read so the user sees the second tick, like a human would.
        await client.markAsRead(dialog.entity).catch(() => undefined)
        dirty = true
        let text = String(message.message ?? '').trim()
        if (message.media) {
          try {
            const buffer = await client.downloadMedia(message, {})
            if (buffer?.length) {
              const isDocument = Boolean(message.document)
              state.pendingMedia = [{ base64: buffer.toString('base64'), mimeType: message.document?.mimeType ?? 'image/jpeg', filename: message.document?.attributes?.find(a => a.fileName)?.fileName ?? 'photo.jpg' }]
              if (!text) text = 'фото (без подписи)'
              log('медиа получено:', buffer.length, 'байт')
            }
          } catch (error) { log('медиа не скачалось:', String(error?.message ?? error).slice(0, 80)) }
        }
        log('message', peerId, message.id)
        await beat('message', { from: peerId, len: text.length })
        if (String(process.env.READ_ONLY ?? '') === '1') {
          await client.markAsRead(dialog.entity).catch(() => undefined)
          await flush(true)
          continue
        }
        const typingTimer = setInterval(() => {
          client.invoke(new Api.messages.SetTyping({ peer: dialog.entity, action: new Api.SendMessageTypingAction() })).catch(() => undefined)
        }, 4_000)
        const who = dialog.name ?? dialog.entity?.username ?? peerId
        state.saveSecret = async (key, value) => {
          if (!OWNERS.includes(String(message.fromId?.userId ?? ''))) throw new Error('менять настройки может только Александра')
          if (!/^[A-Z][A-Z0-9_]{2,40}$/.test(key)) throw new Error('недопустимое имя настройки')
          const raw = readFileSync(new URL('./extra.enc.json', import.meta.url), 'utf8')
          const extra = JSON.parse(decrypt(raw) ?? '{}')
          extra[key] = value
          const api = `https://api.github.com/repos/${REPO}/contents/worker/extra.enc.json`
          const head = await fetch(api, { headers: { authorization: `Bearer ${TOKEN}`, accept: 'application/vnd.github+json', 'user-agent': 'manager-worker' } })
          const sha = head.ok ? (await head.json()).sha : undefined
          const put = await fetch(api, {
            method: 'PUT',
            headers: { authorization: `Bearer ${TOKEN}`, accept: 'application/vnd.github+json', 'content-type': 'application/json', 'user-agent': 'manager-worker' },
            body: JSON.stringify({ message: 'secret: ' + key, content: Buffer.from(encrypt(JSON.stringify(extra)) ?? '').toString('base64'), ...(sha ? { sha } : {}) }),
          })
          if (!put.ok) throw new Error('не сохранилось: ' + put.status)
          process.env[key] = value
          return key + ' сохранён'
        }
        state.askOwner = async (question) => {
          await client.sendMessage(Number(OWNERS[0]), {
            message: `❓ Вопрос от ${who}: ${question}\n\nОтветь мне — я передам ему/ей.`,
          })
          return 'вопрос отправлен Александре'
        }
        try {
          const reply = await answer(state, text)
          if (reply) {
            await client.sendMessage(dialog.entity, { message: `${MARK}${reply}`, replyTo: message.id })
            const authorId = String(message.fromId?.userId ?? '')
            if (!fromOwner && isUser && !OWNERS.includes(authorId)) {
              const who = dialog.name ?? dialog.entity?.username ?? peerId
              try {
                await client.sendMessage(Number(OWNERS[0]), {
                  message: `📩 ${who}: «${String(message.message).slice(0, 200)}»\n\n↩️ Я ответила: «${String(reply).slice(0, 200)}»`,
                })
              } catch { /* owner chat unavailable */ }
            }
            await client.markAsRead(dialog.entity).catch(() => undefined)
            log('replied', reply.slice(0, 60))
            await beat('replied', { reply: reply.slice(0, 80) })
          }
        } catch (error) {
          log('answer failed', error?.message ?? error)
          await beat('error', { message: String(error?.message ?? error).slice(0, 120) })
          try {
            await client.sendMessage(dialog.entity, { message: `⚠️ Не смогла ответить: ${String(error?.message ?? error).slice(0, 160)}` })
          } catch { /* offline too */ }
        } finally {
          clearInterval(typingTimer)
        }
        await flush(true)
      }
    }
  } catch (error) {
    log('cycle failed', error?.message ?? error)
    await beat('cycle-error', { message: String(error?.message ?? error).slice(0, 120) })
  }

  if (cycles % 10 === 0) await proactiveTick()
  if (cycles % 15 === 0) await beat('alive', { cycles, cursors: Object.keys(state.cursors).length })
  if (Date.now() - started > MAX_RUNTIME_MS - 900_000) break
  await new Promise(resolve => setTimeout(resolve, POLL_MS))
}

log('runtime budget reached, handing over')
await flush(true)
await dispatchNext()
await client.disconnect().catch(() => undefined)
process.exit(0)
