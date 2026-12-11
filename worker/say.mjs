/** Sends one prepared message to the film group. */

import './env.mjs'
import { TelegramClient } from 'telegram'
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
const peer = target.inputEntity ?? await client.getInputEntity(target.entity)
await client.sendMessage(peer, { message: TEXT })
log('сообщение отправлено')
await client.disconnect()
process.exit(0)
