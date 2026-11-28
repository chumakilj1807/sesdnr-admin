import type { MailItem } from './types'

// Группировка писем в переписки (треды) — как в почтовых клиентах:
// одно письмо + все ответы (наши и их) в одну цепочку.

const RE_PREFIX = /^(re|fw|fwd|aw|sv|ответ|пересл(ано)?|пересылка)\s*(\[\d+\])?\s*:\s*/i

export function normalizeSubject(subject: string | null | undefined): string {
  let t = String(subject || '').replace(/\s+/g, ' ').trim()
  for (let i = 0; i < 6; i++) {
    const next = t.replace(RE_PREFIX, '').trim()
    if (next === t) break
    t = next
  }
  return t.toLowerCase()
}

export function emailOf(value: string | null | undefined): string {
  const s = String(value || '')
  const m = s.match(/<([^<>\s]+@[^<>\s]+)>/) || s.match(/([^\s<>@]+@[^\s<>]+)/)
  return (m ? m[1] : s).trim().toLowerCase()
}

/** Стабильный короткий id треда из ключа (одинаков на клиенте и сервере) */
export function hashThreadKey(key: string): string {
  let h = 0
  for (let i = 0; i < key.length; i++) {
    h = (h * 31 + key.charCodeAt(i)) | 0
  }
  return 'th' + Math.abs(h).toString(36)
}

export function threadKeyOf(mail: {
  subject?: string | null
  from?: string | null
  to?: string | null
}): string {
  const parts = [emailOf(mail.from), emailOf(mail.to)]
    .filter((a) => a.includes('@'))
    .sort()
  return `${normalizeSubject(mail.subject)}|${parts.join(',')}`
}

/** Надёжный threadId: серверный, если есть; иначе считаем сами */
export function threadIdOf(mail: MailItem): string {
  if (mail.threadId) return mail.threadId
  return hashThreadKey(threadKeyOf(mail))
}

export interface MailThread {
  id: string
  subject: string | null
  siteId: string
  siteName: string
  messages: MailItem[] // новые сверху
  latest: MailItem
  count: number
  unread: number
  lastMine: boolean
}

/** Из плоского списка писем собираем переписки; новые сверху */
export function buildThreads(items: MailItem[]): MailThread[] {
  const map = new Map<string, MailItem[]>()
  for (const m of items) {
    const id = threadIdOf(m)
    const arr = map.get(id)
    if (arr) arr.push(m)
    else map.set(id, [m])
  }

  const threads: MailThread[] = []
  for (const [id, msgs] of map) {
    msgs.sort((a, b) => (a.date < b.date ? 1 : a.date > b.date ? -1 : 0))
    const latest = msgs[0]
    threads.push({
      id,
      subject: latest.subject,
      siteId: latest.siteId,
      siteName: latest.siteName,
      messages: msgs,
      latest,
      count: msgs.length,
      unread: msgs.filter((m) => !m.read).length,
      lastMine: (latest.box || 'inbox') === 'sent',
    })
  }

  threads.sort((a, b) => (a.latest.date < b.latest.date ? 1 : a.latest.date > b.latest.date ? -1 : 0))
  return threads
}

/** Подпись автора: «Вы» для исходящих, иначе имя/адрес отправителя */
export function authorLabel(mail: MailItem): string {
  const isSent = (mail.box || 'inbox') === 'sent'
  if (isSent) return 'Вы'
  const raw = String(mail.from || '')
  const name = raw.split('<')[0].replace(/"/g, '').trim()
  if (name && name.includes('@') === false && name.length > 1) return name
  return emailOf(raw) || raw || 'Отправитель'
}
