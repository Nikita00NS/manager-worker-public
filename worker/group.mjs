/** Creates the film team group, invites the people and sends the intro. */

import './env.mjs'
import { readFileSync } from 'node:fs'
import { Api, TelegramClient } from 'telegram'
import { StringSession } from 'telegram/sessions/index.js'
import { Logger, LogLevel } from 'telegram/extensions/Logger.js'

const TITLE = process.env.GROUP_TITLE ?? 'Команда фильма'
const OWNER = Number(String(process.env.TELEGRAM_OWNER_ID ?? '7320418026').split(',')[0].trim())
const WELCOME = process.env.GROUP_MESSAGE ?? 'Привет! Вы в команде 🎬'
const rawList = JSON.parse(readFileSync(new URL('./usernames.json', import.meta.url), 'utf8'))
const usernames = Array.isArray(rawList) ? rawList : (rawList.usernames ?? [])
const log = (...args) => console.log(new Date().toISOString(), ...args)
const sleep = (ms) => new Promise((resolve) => setTimeout(resolve, ms))

const client = new TelegramClient(new StringSession(process.env.TG_SESSION ?? ''), Number(process.env.TG_API_ID), process.env.TG_API_HASH, {
  connectionRetries: 8,
  baseLogger: new Logger(LogLevel.NONE),
})

await client.connect()
log('подключено как', (await client.getMe()).username ?? 'id')
// Warm the entity cache so the owner (and frequent contacts) resolve.
try { await client.getDialogs({ limit: 100 }) } catch (error) { log('диалоги не загрузились:', String(error?.message ?? error).slice(0, 60)) }

const users = []
const failed = []
for (const username of usernames) {
  try {
    const entity = await client.getEntity(username)
    if (entity?.id) users.push(entity)
    else failed.push(username)
  } catch (error) {
    failed.push(username)
    log('не найден:', username, String(error?.message ?? error).slice(0, 60))
  }
  await sleep(900)
}
log('найдено:', users.length, '| не найдено:', failed.length)

let ownerEntity = null
try {
  ownerEntity = await client.getEntity(OWNER)
  log('владелец:', ownerEntity.username ?? ownerEntity.id)
} catch (error) { log('владелец не найден:', String(error?.message ?? error).slice(0, 80)) }

// Create a small group first, then add people one by one so a single refusal
// does not block the whole team.
if (!ownerEntity) { log('без владельца группу не создаю'); process.exit(5) }

// Reuse a group with the same title if one already exists, otherwise create it.
let chat = null
try {
  const dialogs = await client.getDialogs({ limit: 60 })
  const existing = dialogs.find(dialog => dialog.isGroup && String(dialog.title ?? '').trim() === TITLE)
  if (existing) { chat = existing.entity; log('группа уже существует, использую её:', existing.id) }
} catch (error) { log('поиск группы не удался:', String(error?.message ?? error).slice(0, 60)) }

if (!chat) {
  await client.invoke(new Api.messages.CreateChat({ users: [ownerEntity], title: TITLE }))
  const dialogs = await client.getDialogs({ limit: 5 })
  const created = dialogs.find(dialog => dialog.isGroup && String(dialog.title ?? '').trim() === TITLE)
  chat = created?.entity ?? null
  log('группа создана:', created?.id)
}
if (!chat) { log('id группы не получен'); process.exit(6) }

const chatId = chat.id
const added = []
const blocked = []
for (const user of users) {
  const key = String(user.id)
  try {
    await client.invoke(new Api.messages.AddChatUser({ chatId, userId: user, fwdLimit: 100 }))
    added.push(user.username ?? key)
    log('добавлен:', user.username ?? key)
  } catch (error) {
    const message = String(error?.message ?? error)
    if (/USER_ALREADY_PARTICIPANT/i.test(message)) { added.push(user.username ?? key); continue }
    blocked.push(user.username ?? key)
    log('не добавился:', user.username ?? key, message.slice(0, 70))
  }
  await sleep(800)
}

let invite = ''
try {
  const exported = await client.invoke(new Api.messages.ExportChatInvite({ peer: chatId }))
  invite = exported.link ?? ''
} catch (error) { log('ссылка не создана:', String(error?.message ?? error).slice(0, 60)) }

await client.sendMessage(chatId, { message: WELCOME })
log('сообщение отправлено')

for (const username of [...failed, ...blocked]) {
  try {
    await client.sendMessage(username, { message: `${WELCOME}\n\nСсылка на группу: ${invite}` })
    log('написал в личку:', username)
  } catch (error) { log('в личку не смог:', username, String(error?.message ?? error).slice(0, 60)) }
  await sleep(1200)
}

console.log('ИТОГ', JSON.stringify({ title: TITLE, invited: added.length, blocked, failed, invite }))
await client.disconnect()
process.exit(0)
