/** Minimal tool-calling agent on an OpenAI-compatible endpoint (Groq/Cerebras). */

/** Providers are resolved at call time: env may be filled after this module loads. */
export function providers() {
  return [
    { name: 'groq', kind: 'openai', base: 'https://api.groq.com/openai/v1', key: process.env.OPENAI_API_KEY ?? '', model: 'openai/gpt-oss-120b' },
    { name: 'cerebras', kind: 'openai', base: 'https://api.cerebras.ai/v1', key: process.env.CEREBRAS_KEY ?? '', model: 'gpt-oss-120b' },
    { name: 'gemini', kind: 'gemini', base: 'https://generativelanguage.googleapis.com/v1beta', key: process.env.GEMINI_API_KEY ?? '', model: 'gemini-3.6-flash' },
  ].filter(provider => provider.key)
}

const TOOLS = [
  { type: 'function', function: { name: 'search', description: 'Поиск в интернете: цены, расписания, новости, факты.', parameters: { type: 'object', properties: { query: { type: 'string' } }, required: ['query'] } } },
  { type: 'function', function: { name: 'browse', description: 'Открыть страницу и получить её текст.', parameters: { type: 'object', properties: { url: { type: 'string' } }, required: ['url'] } } },
  { type: 'function', function: { name: 'browser', description: 'Открыть сайт в настоящем браузере (Chrome) и получить текст — для сайтов, где нужен JS.', parameters: { type: 'object', properties: { url: { type: 'string' } }, required: ['url'] } } },
  { type: 'function', function: { name: 'ask_owner', description: 'Спросить Александру, если ответа не знаешь: даты, решения, договорённости. Используй ВМЕСТО выдумывания.', parameters: { type: 'object', properties: { question: { type: 'string' } }, required: ['question'] } } },
  { type: 'function', function: { name: 'remember', description: 'Сохранить долгоживущий факт о пользователе.', parameters: { type: 'object', properties: { fact: { type: 'string' } }, required: ['fact'] } } },
  { type: 'function', function: { name: 'gmail_list', description: 'Последние письма Gmail или поиск.', parameters: { type: 'object', properties: { query: { type: 'string' }, limit: { type: 'number' } } } } },
  { type: 'function', function: { name: 'gmail_read', description: 'Прочитать письмо по id.', parameters: { type: 'object', properties: { id: { type: 'string' } }, required: ['id'] } } },
  { type: 'function', function: { name: 'gmail_send', description: 'Отправить письмо.', parameters: { type: 'object', properties: { to: { type: 'string' }, subject: { type: 'string' }, text: { type: 'string' } }, required: ['to', 'subject', 'text'] } } },
  { type: 'function', function: { name: 'save_setting', description: 'Сохранить настройку или пароль, который прислала Александра (например, пароль приложения Gmail).', parameters: { type: 'object', properties: { key: { type: 'string', description: 'MAIL_APP_PASSWORD, MAIL_USER и т.п.' }, value: { type: 'string' } }, required: ['key', 'value'] } } },
  { type: 'function', function: { name: 'send_homework', description: 'Отправить домашку (фото из последнего сообщения) учителю по предмету. Адрес ищет сам по прошлым письмам — спрашивать e-mail не нужно.', parameters: { type: 'object', properties: { subject: { type: 'string', description: 'Предмет: география, алгебра, русский...' } }, required: ['subject'] } } },
  { type: 'function', function: { name: 'cal_list', description: 'События календаря на N дней.', parameters: { type: 'object', properties: { days: { type: 'number' } } } } },
  { type: 'function', function: { name: 'cal_add', description: 'Создать событие в календаре.', parameters: { type: 'object', properties: { title: { type: 'string' }, start: { type: 'string' }, minutes: { type: 'number' }, description: { type: 'string' } }, required: ['title', 'start'] } } },
  { type: 'function', function: { name: 'remind', description: 'Напоминание на ISO-время.', parameters: { type: 'object', properties: { when: { type: 'string' }, text: { type: 'string' } }, required: ['when', 'text'] } } },
]

function htmlToText(html) {
  return String(html).replace(/<(script|style)[\s\S]*?<\/\1>/gi, '').replace(/<br\s*\/?>/gi, '\n')
    .replace(/<[^>]+>/g, ' ').replace(/&nbsp;/g, ' ').replace(/&amp;/g, '&')
    .replace(/&lt;/g, '<').replace(/&gt;/g, '>').replace(/\s+/g, ' ').trim()
}

let googleToken = null
let googleUntil = 0

async function accessToken() {
  if (!process.env.GOOGLE_CLIENT_ID || !process.env.GOOGLE_CLIENT_SECRET || !process.env.GOOGLE_REFRESH_TOKEN) {
    throw new Error('Google не подключён (нет GOOGLE_* переменных)')
  }
  if (googleToken && Date.now() < googleUntil - 60_000) return googleToken
  const response = await fetch('https://oauth2.googleapis.com/token', {
    method: 'POST',
    headers: { 'content-type': 'application/x-www-form-urlencoded' },
    body: new URLSearchParams({
      client_id: process.env.GOOGLE_CLIENT_ID,
      client_secret: process.env.GOOGLE_CLIENT_SECRET,
      refresh_token: process.env.GOOGLE_REFRESH_TOKEN,
      grant_type: 'refresh_token',
    }),
  })
  const payload = await response.json().catch(() => ({}))
  if (!response.ok) throw new Error(`google token: ${payload.error ?? response.status}`)
  googleToken = payload.access_token
  googleUntil = Date.now() + (payload.expires_in ?? 3600) * 1000
  return googleToken
}

async function google(path, init = {}) {
  const token = await accessToken()
  const response = await fetch(`https://www.googleapis.com${path}`, {
    ...init,
    headers: { authorization: `Bearer ${token}`, ...(init.body ? { 'content-type': 'application/json' } : {}) },
  })
  if (!response.ok) throw new Error(`google ${response.status}: ${(await response.text()).slice(0, 200)}`)
  return response.json()
}

const headerOf = (payload, name) => (payload?.headers ?? []).find(h => h.name.toLowerCase() === name.toLowerCase())?.value ?? ''
const unb64 = (data) => Buffer.from(String(data).replace(/-/g, '+').replace(/_/g, '/'), 'base64').toString('utf8')

function bodyText(payload) {
  if (payload?.body?.data) return unb64(payload.body.data)
  for (const part of payload?.parts ?? []) {
    if (part.mimeType === 'text/plain' && part.body?.data) return unb64(part.body.data)
  }
  for (const part of payload?.parts ?? []) {
    const nested = bodyText(part)
    if (nested) return nested
  }
  return ''
}

async function runTool(name, args, state) {
  if (name === 'ask_owner') {
    const question = String(args.question ?? '').trim()
    if (!question) return '{"error":"пустой вопрос"}'
    if (typeof state.askOwner !== 'function') return '{"error":"канал вопроса недоступен"}'
    try {
      const result = await state.askOwner(question)
      return JSON.stringify({ sent: true, result })
    } catch (error) {
      return JSON.stringify({ error: String(error).slice(0, 120) })
    }
  }
  if (name === 'gmail_list') {
    const limit = Math.min(Number(args.limit ?? 8) || 8, 15)
    const query = String(args.query ?? '').trim()
    const list = await google(`/gmail/v1/users/me/messages?maxResults=${limit}${query ? `&q=${encodeURIComponent(query)}` : ''}`)
    const rows = []
    for (const item of list.messages ?? []) {
      const message = await google(`/gmail/v1/users/me/messages/${item.id}?format=metadata&metadataHeaders=From&metadataHeaders=Subject&metadataHeaders=Date`)
      rows.push({ id: item.id, from: headerOf(message.payload, 'From'), subject: headerOf(message.payload, 'Subject'), date: headerOf(message.payload, 'Date') })
    }
    return JSON.stringify({ count: rows.length, messages: rows }).slice(0, 6000)
  }
  if (name === 'gmail_read') {
    const message = await google(`/gmail/v1/users/me/messages/${encodeURIComponent(String(args.id))}?format=full`)
    return JSON.stringify({ from: headerOf(message.payload, 'From'), subject: headerOf(message.payload, 'Subject'), text: bodyText(message.payload).slice(0, 5000) }).slice(0, 7000)
  }
  if (name === 'save_setting') {
    if (typeof state.saveSecret !== 'function') return '{"error":"сохранение недоступно"}'
    try {
      const result = await state.saveSecret(String(args.key ?? ''), String(args.value ?? ''))
      return JSON.stringify({ saved: true, result })
    } catch (error) { return JSON.stringify({ error: String(error).slice(0, 150) }) }
  }
  if (name === 'send_homework') {
    const subject = String(args.subject ?? '').trim()
    if (!subject) return '{"error":"не указан предмет"}'
    const { findTeacher, sendMail, mailReady } = await import('./mail.mjs')
    if (!mailReady()) return JSON.stringify({ error: 'почта не настроена — Александра должна один раз прислать пароль приложения Gmail' })
    const files = Array.isArray(state.pendingMedia) ? state.pendingMedia : []
    let to = ''
    try { to = await findTeacher(subject) } catch (error) { return JSON.stringify({ error: String(error).slice(0, 150) }) }
    if (!to) return JSON.stringify({ error: `не нашла адрес учителя по предмету «${subject}»` })
    const now = new Date(Date.now() + 3 * 3600_000)
    const date = `${String(now.getUTCDate()).padStart(2, '0')}.${String(now.getUTCMonth() + 1).padStart(2, '0')}.${now.getUTCFullYear()}`
    const title = `Сирик Никита, ${subject}, ${date}`
    const body = ['Здравствуйте!', 'Я кадет Сирик, отправляю вам домашнюю работу.', '', `Дата выполнения: ${date}`, `Предмет: ${subject}`, '', 'С уважением, Сирик Никита Сергеевич!'].join('\n')
    try {
      await sendMail({ to, subject: title, text: body, attachments: files })
    } catch (error) {
      return JSON.stringify({ error: String(error).slice(0, 150) })
    }
    state.pendingMedia = []
    return JSON.stringify({ sent: true, to, subject: title, attachments: files.length })
  }
  if (name === 'gmail_send') {
    const raw = [`To: ${args.to}`, `Subject: ${args.subject}`, 'MIME-Version: 1.0', 'Content-Type: text/plain; charset="UTF-8"', '', String(args.text ?? '')].join('\r\n')
    const sent = await google('/gmail/v1/users/me/messages/send', {
      method: 'POST',
      body: JSON.stringify({ raw: Buffer.from(raw).toString('base64').replace(/\+/g, '-').replace(/\//g, '_').replace(/=+$/, '') }),
    })
    return JSON.stringify({ sent: true, id: sent.id })
  }
  if (name === 'cal_list') {
    const days = Number(args.days ?? 7) || 7
    const timeMin = new Date().toISOString()
    const timeMax = new Date(Date.now() + days * 86_400_000).toISOString()
    const events = await google(`/calendar/v3/calendars/primary/events?timeMin=${timeMin}&timeMax=${timeMax}&singleEvents=true&orderBy=startTime&maxResults=30`)
    return JSON.stringify({ count: events.items?.length ?? 0, events: (events.items ?? []).map(e => ({ start: e.start?.dateTime ?? e.start?.date, summary: e.summary })) }).slice(0, 5000)
  }
  if (name === 'cal_add') {
    const start = new Date(String(args.start))
    if (Number.isNaN(start.getTime())) return '{"error":"нужен ISO 8601 с часовым поясом"}'
    const minutes = Number(args.minutes ?? 60) || 60
    const event = await google('/calendar/v3/calendars/primary/events', {
      method: 'POST',
      body: JSON.stringify({
        summary: String(args.title ?? 'Событие'),
        description: args.description ? String(args.description) : undefined,
        start: { dateTime: start.toISOString() },
        end: { dateTime: new Date(start.getTime() + minutes * 60_000).toISOString() },
      }),
    })
    return JSON.stringify({ created: true, link: event.htmlLink ?? event.id })
  }
  if (name === 'search') {
    const url = `https://r.jina.ai/https://html.duckduckgo.com/html/?q=${encodeURIComponent(String(args.query ?? ''))}`
    const response = await fetch(url, { headers: { accept: 'text/plain' }, signal: AbortSignal.timeout(25_000) })
    const text = await response.text()
    return text.slice(0, 6000)
  }
  if (name === 'browse') {
    const target = String(args.url ?? '')
    const response = await fetch(`https://r.jina.ai/${target}`, { headers: { accept: 'text/plain' }, signal: AbortSignal.timeout(25_000) })
    return (await response.text()).slice(0, 8000)
  }
  if (name === 'browser') {
    const token = process.env.BROWSERLESS_TOKEN ?? ''
    if (!token) return JSON.stringify({ error: 'браузер не настроен' })
    const response = await fetch(`https://production-sfo.browserless.io/content?token=${token}`, {
      method: 'POST',
      headers: { 'content-type': 'application/json' },
      body: JSON.stringify({ url: String(args.url ?? ''), waitForTimeout: 3000 }),
      signal: AbortSignal.timeout(40_000),
    })
    const html = await response.text()
    const text = html.replace(/<(script|style)[\s\S]*?<\/\1>/gi, ' ').replace(/<[^>]+>/g, ' ').replace(/\s+/g, ' ').trim()
    return text.slice(0, 8000)
  }
  if (name === 'remember') {
    const fact = String(args.fact ?? '').trim()
    if (fact) state.facts = [...new Set([...state.facts, fact])].slice(-80)
    return JSON.stringify({ saved: fact })
  }
  if (name === 'remind') {
    const at = new Date(String(args.when ?? ''))
    if (Number.isNaN(at.getTime())) return '{"error":"нужен ISO 8601"}'
    state.reminders = [...state.reminders, { at: at.toISOString(), text: String(args.text ?? '') }].slice(-50)
    return JSON.stringify({ scheduled: at.toISOString() })
  }
  return '{"error":"unknown tool"}'
}

const systemPrompt = (state) => {
  const now = new Date(Date.now() + 3 * 3600_000)
  const date = `${String(now.getUTCDate()).padStart(2, '0')}.${String(now.getUTCMonth() + 1).padStart(2, '0')}.${now.getUTCFullYear()}`
  const time = `${String(now.getUTCHours()).padStart(2, '0')}:${String(now.getUTCMinutes()).padStart(2, '0')}`
  const weekday = ['воскресенье', 'понедельник', 'вторник', 'среда', 'четверг', 'пятница', 'суббота'][now.getUTCDay()]
  return `Сегодня ${date}, ${weekday}, ${time} (Москва).
Ты — Саша, живой человек и менеджер Александры, а не бот-помощник. Ты сама можешь всё: искать в интернете, открывать сайты, отправлять почту, вести календарь, напоминать, писать людям.

Как говорить:
- Как обычная девушка-менеджер: живо, тепло, по делу. 1–3 предложения, без канцелярита.
- Никогда не говори «я не могу», «я не умею», «я всего лишь бот», «чем ещё помочь», «давай я помогу», «твои образы». Вместо этого — сделай или спроси у Александры.
- Не выдумывай факты, цены, даты, адреса. Не знаешь — спроси у Александры через ask_owner и скажи человеку: «уточню и напишу».
- Без markdown, таблиц и длинных списков.

Проект: фильм «Письмо под лавочкой» (ВДЦ «Смена»), группа «Команда фильма», роли: актёры, ассистенты режиссёра, художники-постановщики, операторы, массовка, ведущий, локатор, бэк.
Бэк — человек, который организует съёмки: снимает процесс, помогает режиссёру и участникам, договаривается по площадке и времени. Менеджер съёмок.
Даты и места съёмок пока НЕ назначены. Если спрашивают — «Даты и место пока согласовываем. Как утвердим — напишу здесь официально.»

Домашка: пришло фото + «отправь дз учителю <предмет>» → сразу send_homework, без вопросов про адрес. Если почта не настроена — один раз попроси пароль приложения Gmail и сохрани через save_setting (MAIL_APP_PASSWORD, MAIL_USER=ns.nikita.official@gmail.com).

Память:
${state.facts.map(fact => `- ${fact}`).join('\n') || '- пока ничего'}`
}
function upperTypes(node) {
  if (Array.isArray(node)) return node.map(upperTypes)
  if (node && typeof node === 'object') {
    const out = {}
    for (const [key, value] of Object.entries(node)) out[key] = key === 'type' && typeof value === 'string' ? value.toUpperCase() : upperTypes(value)
    return out
  }
  return node
}

async function callOpenAI(provider, messages, timeoutMs) {
  const response = await fetch(`${provider.base}/chat/completions`, {
    method: 'POST',
    headers: { 'content-type': 'application/json', authorization: `Bearer ${provider.key}` },
    body: JSON.stringify({ model: provider.model, messages, tools: TOOLS, temperature: 0.6, max_tokens: 2048 }),
    signal: AbortSignal.timeout(timeoutMs),
  })
  const text = await response.text()
  if (!response.ok) throw new Error(`${provider.name} ${response.status}: ${text.slice(0, 120)}`)
  return JSON.parse(text)
}

async function callGemini(provider, messages, timeoutMs) {
  const system = messages.find(message => message.role === 'system')?.content ?? ''
  const contents = messages.filter(message => message.role !== 'system').map(message => {
    if (message.role === 'tool') return { role: 'user', parts: [{ functionResponse: { name: message.name ?? 'tool', response: { result: message.content } } }] }
    if (message.tool_calls?.length) {
      return { role: 'model', parts: message.tool_calls.map(call => ({ functionCall: { name: call.function.name, args: JSON.parse(call.function.arguments || '{}') } })) }
    }
    return { role: message.role === 'assistant' ? 'model' : 'user', parts: [{ text: String(message.content ?? '') }] }
  })
  const response = await fetch(`${provider.base}/models/${provider.model}:generateContent?key=${provider.key}`, {
    method: 'POST',
    headers: { 'content-type': 'application/json' },
    body: JSON.stringify({
      systemInstruction: { parts: [{ text: system }] },
      contents,
      tools: [{ functionDeclarations: upperTypes(TOOLS).map(tool => tool.function) }],
      generationConfig: { temperature: 0.6, maxOutputTokens: 2048 },
    }),
    signal: AbortSignal.timeout(timeoutMs),
  })
  const payload = await response.json().catch(() => ({}))
  if (!response.ok) throw new Error(`gemini ${response.status}: ${(payload?.error?.message ?? '').slice(0, 120)}`)
  const parts = payload.candidates?.[0]?.content?.parts ?? []
  const calls = parts.filter(part => part.functionCall).map(part => ({
    id: `call_${Math.random().toString(36).slice(2, 8)}`,
    function: { name: part.functionCall.name, arguments: JSON.stringify(part.functionCall.args ?? {}) },
  }))
  const text = parts.filter(part => typeof part.text === 'string').map(part => part.text).join('')
  return { choices: [{ message: { content: text, ...(calls.length ? { tool_calls: calls } : {}) } }] }
}

export async function probeProviders() {
  const results = []
  for (const provider of providers()) {
    try {
      const started = Date.now()
      if (provider.kind === 'gemini') await callGemini(provider, [{ role: 'user', content: 'ок' }], 12_000)
      else await callOpenAI(provider, [{ role: 'user', content: 'ок' }], 12_000)
      results.push({ name: provider.name, ok: true, ms: Date.now() - started })
    } catch (error) {
      results.push({ name: provider.name, ok: false, error: String(error?.message ?? error).slice(0, 120) })
    }
  }
  return results
}

export async function answer(state, userText, budgetMs = 45_000, providerOverride) {
  const messages = [
    { role: 'system', content: systemPrompt(state) },
    ...state.messages.slice(-20).map(message => ({ role: message.role, content: message.text })),
    { role: 'user', content: userText },
  ]
  const deadline = Date.now() + budgetMs
  let reply = ''
  const available = providers()
  let activeProvider = providerOverride ?? available[0]
  if (available.length === 0) throw new Error('нет ни одного ключа модели')
  const failures = []
  for (let step = 0; step < 3 && Date.now() < deadline; step += 1) {
    let payload
    const order = [activeProvider, ...available.filter(provider => provider !== activeProvider)].filter(Boolean)
    for (const provider of order) {
      try {
        const timeout = Math.min(25_000, Math.max(5_000, deadline - Date.now()))
        payload = provider.kind === 'gemini'
          ? await callGemini(provider, messages, timeout)
          : await callOpenAI(provider, messages, timeout)
        activeProvider = provider
        break
      } catch (error) {
        failures.push(String(error?.message ?? error).slice(0, 120))
      }
    }
    if (!payload) throw new Error(`все модели недоступны: ${failures.slice(-2).join(' | ')}`)
    const message = payload.choices?.[0]?.message ?? {}
    if (message.tool_calls?.length) {
      messages.push({ role: 'assistant', content: message.content ?? null, tool_calls: message.tool_calls })
      for (const call of message.tool_calls) {
        let result = '{"error":"tool failed"}'
        try { result = await runTool(call.function?.name, JSON.parse(call.function?.arguments ?? '{}'), state) } catch (error) { result = JSON.stringify({ error: String(error).slice(0, 200) }) }
        messages.push({ role: 'tool', tool_call_id: call.id, content: String(result).slice(0, 8000) })
      }
      continue
    }
    reply = String(message.content ?? '').trim()
    break
  }
  state.messages = [...state.messages, { role: 'user', text: userText }, { role: 'assistant', text: reply || '(без ответа)' }].slice(-40)
  return reply
}
