/** MAX messenger bot loop: long polling, same agent, same memory. */

const BASE = 'https://botapi.max.ru'
const TOKEN = () => process.env.MAX_TOKEN ?? ''
export const maxReady = () => Boolean(TOKEN())

const sleep = (ms) => new Promise((resolve) => setTimeout(resolve, ms))

export async function maxLoop({ onText, onBeat, budgetMs }) {
  if (!maxReady()) return
  const started = Date.now()
  let marker = Number(process.env.MAX_MARKER ?? 0) || undefined
  let failure = 0
  await onBeat?.('max-start', {})
  while (Date.now() - started < budgetMs) {
    try {
      const response = await fetch(`${BASE}/updates?${marker ? `marker=${marker}&` : ''}timeout=25&limit=10`, {
        headers: { authorization: TOKEN() },
        signal: AbortSignal.timeout(40_000),
      })
      if (!response.ok) throw new Error(`updates ${response.status}`)
      const payload = await response.json()
      marker = payload.marker ?? marker
      failure = 0
      for (const update of payload.updates ?? []) {
        if (update.update_type !== 'message_created') continue
        const text = String(update.message?.body?.text ?? '').trim()
        const from = update.message?.sender?.user_id
        if (!text || !from) continue
        // Ignore the bot's own echo.
        if (Number(from) === Number(update.message?.recipient?.user_id)) continue
        await onBeat?.('max-message', { from, len: text.length })
        try {
          const reply = await onText(text)
          if (reply) {
            const send = await fetch(`${BASE}/messages?user_id=${from}`, {
              method: 'POST',
              headers: { authorization: TOKEN(), 'content-type': 'application/json' },
              body: JSON.stringify({ text: reply }),
              signal: AbortSignal.timeout(25_000),
            })
            await onBeat?.(send.ok ? 'max-replied' : 'max-send-error', { from, status: send.status })
          }
        } catch (error) {
          await onBeat?.('max-error', { message: String(error).slice(0, 120) })
        }
      }
    } catch (error) {
      failure += 1
      await onBeat?.('max-cycle-error', { message: String(error).slice(0, 100) })
      await sleep(Math.min(failure, 5) * 2_000)
    }
  }
}
