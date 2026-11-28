// Починка «кракозябр» из старых писем: UTF-8 байты, ошибочно прочитанные как
// Windows-1251 (типичный случай: «Р”РѕР±СЂС‹Р№ РґРµРЅСЊ» вместо «Добрый день»).
// Работает без внешних библиотек: таблица CP1251 + строгий UTF-8 декодер.

// 0x80..0xBF
const CP1251_HIGH =
  'ЂЃ‚ѓ„…†‡€‰Љ‹ЊЌЋЏђ‘’“”•–—\u0098™љ›њќћџ\u00A0ЎўЈ¤Ґ¦§Ё©Є«¬\u00AD®Ї°±Ііґµ¶·ё№є»јЅѕї'
// 0xC0..0xFF
const CP1251_CYRILLIC = 'АБВГДЕЖЗИЙКЛМНОПРСТУФХЦЧШЩЪЫЬЭЮЯабвгдежзийклмнопрстуфхцчшщъыьэюя'

const CHAR_TO_BYTE: Record<string, number> = {}
for (let i = 0; i < CP1251_HIGH.length; i++) CHAR_TO_BYTE[CP1251_HIGH[i]] = 0x80 + i
for (let i = 0; i < CP1251_CYRILLIC.length; i++) CHAR_TO_BYTE[CP1251_CYRILLIC[i]] = 0xc0 + i

/** Строка → байты CP1251, либо null, если есть символы вне кодировки */
function toCp1251Bytes(value: string): number[] | null {
  const out: number[] = []
  for (const ch of value) {
    const code = ch.codePointAt(0) || 0
    if (code < 0x80) { out.push(code); continue }
    const b = CHAR_TO_BYTE[ch]
    if (b === undefined) return null
    out.push(b)
  }
  return out
}

/** UTF-8 декодер; при битой последовательности возвращает то, что успел раскодировать */
function decodeUtf8(bytes: number[]): { text: string; valid: boolean } {
  const out: string[] = []
  let i = 0
  while (i < bytes.length) {
    const b0 = bytes[i]
    if (b0 < 0x80) { out.push(String.fromCharCode(b0)); i++; continue }
    let need = 0
    let cp = 0
    if ((b0 & 0xe0) === 0xc0) { need = 1; cp = b0 & 0x1f }
    else if ((b0 & 0xf0) === 0xe0) { need = 2; cp = b0 & 0x0f }
    else if ((b0 & 0xf8) === 0xf0) { need = 3; cp = b0 & 0x07 }
    else return { text: out.join(''), valid: false }
    if (i + need >= bytes.length) return { text: out.join(''), valid: false }
    for (let k = 1; k <= need; k++) {
      const b = bytes[i + k]
      if ((b & 0xc0) !== 0x80) return { text: out.join(''), valid: false }
      cp = (cp << 6) | (b & 0x3f)
    }
    if (cp > 0x10ffff) return { text: out.join(''), valid: false }
    out.push(String.fromCodePoint(cp))
    i += need + 1
  }
  return { text: out.join(''), valid: true }
}

/** Похоже ли на «UTF-8 прочитанный как CP1251» */
function looksLikeMojibake(value: string): boolean {
  if (!value || value.length < 8) return false
  // в «кракозябрах» почти всегда есть Р/С + кириллица, а также странные символы
  let hits = 0
  for (let i = 0; i + 1 < value.length; i++) {
    const a = value.charCodeAt(i)
    const b = value.charCodeAt(i + 1)
    if ((a === 0x0420 /* Р */ || a === 0x0421 /* С */) && b >= 0x0400 && b <= 0x04ff) hits++
  }
  if (hits < 3) return false
  // обычный русский текст тоже содержит «Ро», «Са» — отсекаем по доле совпадений
  return hits >= Math.max(3, value.length * 0.12)
}

const CYRILLIC = /[\u0400-\u04FF]/

/** Починить одну строку. Если это не «кракозябры» — возвращает исходную. */
export function repairText(value: string | null | undefined): string {
  if (!value) return value || ''
  const s = String(value)
  if (!looksLikeMojibake(s)) return s
  const bytes = toCp1251Bytes(s)
  if (!bytes) return s
  const { text: decoded, valid } = decodeUtf8(bytes)
  if (!decoded) return s
  // обрезанная строка (сниппет) может закончиться на середине символа — это нормально,
  // но если раскодировалось совсем мало, значит это не кракозябры
  if (!valid && decoded.length < s.length * 0.4) return s
  if (!CYRILLIC.test(decoded) || decoded.includes('\uFFFD')) return s
  if (decoded.length < s.length * 0.4) return s
  return decoded
}

/** Быстрая проверка «в строке остались кракозябры» — для сниппетов */
export function isProbablyGarbled(value: string | null | undefined): boolean {
  return !!value && looksLikeMojibake(String(value))
}

/** Починить поля письма (subject/snippet/body/html/from/to) */
export function repairMailFields<T extends Record<string, any>>(mail: T): T {
  const fields = ['subject', 'snippet', 'body', 'html', 'from', 'to'] as const
  let changed = false
  const copy: Record<string, any> = { ...mail }
  for (const f of fields) {
    const v = copy[f]
    if (typeof v !== 'string' || !v) continue
    const fixed = repairText(v)
    if (fixed !== v) { copy[f] = fixed; changed = true }
  }
  return (changed ? copy : mail) as T
}
