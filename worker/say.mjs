/** Sends one prepared message to the film group. */

import './env.mjs'
import { Api, TelegramClient } from 'telegram'
import { StringSession } from 'telegram/sessions/index.js'
import { Logger, LogLevel } from 'telegram/extensions/Logger.js'

const TEXT = process.env.SAY_TEXT ?? ''
const TITLE = process.env.SAY_GROUP ?? 'Команда фильма'
const log = (...args) => console.log(new Date().toISOString(), ...args)

const client = new TelegramClient(new StringSession(process.env.TG_SESSION ?? ''), Number(process.env.TG_API_ID), process.env.TG_API_HASH, {
  connectionRetries: 8,
  baseLogger: new Logger(LogLevel.NONE),
})
await client.connect()
const dialogs = await client.getDialogs({ limit: 100 })
const target = dialogs.find(dialog => dialog.isGroup && String(dialog.title ?? '').includes(TITLE))
if (!target) { log('группа не найдена'); process.exit(1) }
log('группа:', target.title, target.id)
const absoluteId = Math.abs(Number(target.entity?.id ?? target.id))
try {
  await client.invoke(new Api.messages.SendMessage({
    peer: new Api.InputPeerChat({ chatId: absoluteId }),
    message: TEXT,
    randomId: BigInt(Date.now()) * 1000n + BigInt(Math.floor(Math.random() * 1000)),
  }))
} catch (error) {
  log('первая попытка не удалась, пробую через entity:', String(error?.message ?? error).slice(0, 80))
  await client.sendMessage(target.inputEntity ?? target.entity, { message: TEXT })
}
log('сообщение отправлено')
await client.disconnect()
process.exit(0)
