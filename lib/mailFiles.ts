import * as FileSystem from 'expo-file-system'
import * as IntentLauncher from 'expo-intent-launcher'
import { Linking, Platform } from 'react-native'
import { mailAttachmentUrl } from './api'
import type { MailAttachment, Site } from './types'

// Работа с вложениями письма: скачать во временную папку, открыть системным
// просмотрщиком (PDF/Word/Excel/картинки) или сохранить на устройство.

const ATTACH_DIR = `${FileSystem.cacheDirectory ?? ''}mail-attachments/`

export function formatBytes(size: number): string {
  if (!size || size < 0) return ''
  if (size < 1024) return `${size} Б`
  if (size < 1024 * 1024) return `${Math.round(size / 1024)} КБ`
  return `${(size / (1024 * 1024)).toFixed(1)} МБ`
}

/** Тип файла по mime/имени — для иконки и подписи в карточке */
export function attachmentKind(att: MailAttachment): 'image' | 'pdf' | 'word' | 'excel' | 'powerpoint' | 'text' | 'archive' | 'other' {
  const mime = (att.mime || '').toLowerCase()
  const name = (att.name || '').toLowerCase()
  if (mime.startsWith('image/') || /\.(png|jpe?g|gif|webp|bmp|heic)$/.test(name)) return 'image'
  if (mime === 'application/pdf' || name.endsWith('.pdf')) return 'pdf'
  if (/\.(docx?|rtf|odt)$/.test(name) || mime.includes('word')) return 'word'
  if (/\.(xlsx?|csv|ods)$/.test(name) || mime.includes('excel') || mime.includes('spreadsheet')) return 'excel'
  if (/\.(pptx?|odp)$/.test(name) || mime.includes('powerpoint') || mime.includes('presentation')) return 'powerpoint'
  if (mime.startsWith('text/') || /\.(txt|log|eml)$/.test(name)) return 'text'
  if (/\.(zip|rar|7z|gz|tar)$/.test(name)) return 'archive'
  return 'other'
}

export function isImageAttachment(att: MailAttachment): boolean {
  return attachmentKind(att) === 'image'
}

function safeLocalName(name: string): string {
  return String(name || 'file')
    .replace(/[\\/:*?"<>|\x00-\x1f]/g, '_')
    .replace(/\s+/g, ' ')
    .trim()
    .slice(0, 100) || 'file'
}

function fileExtension(name: string): string {
  const m = /\.([a-z0-9]{1,8})$/i.exec(String(name || ''))
  return m ? `.${m[1].toLowerCase()}` : ''
}

async function ensureDir() {
  try {
    const info = await FileSystem.getInfoAsync(ATTACH_DIR)
    if (!info.exists) await FileSystem.makeDirectoryAsync(ATTACH_DIR, { intermediates: true })
  } catch {}
}

/**
 * Скачать вложение во временную папку приложения (кэш).
 * Повторный вызов для того же файла не качает заново.
 */
export async function downloadAttachment(
  site: Site,
  mailId: string,
  att: MailAttachment
): Promise<string> {
  await ensureDir()
  const local = `${ATTACH_DIR}${mailId}-${att.id}${fileExtension(att.name)}`
  try {
    const info = await FileSystem.getInfoAsync(local)
    if (info.exists && (!att.size || info.size === att.size)) return local
  } catch {}
  const res = await FileSystem.downloadAsync(mailAttachmentUrl(site, mailId, att.id), local, {
    headers: { Authorization: `Bearer ${site.token}` },
  })
  if (res.status !== 200) throw new Error(`HTTP ${res.status}`)
  return res.uri
}

/** Открыть файл системным приложением (PDF-просмотрщик, WPS, Office, Галерея…) */
export async function openAttachment(
  site: Site,
  mailId: string,
  att: MailAttachment
): Promise<void> {
  const local = await downloadAttachment(site, mailId, att)
  if (Platform.OS === 'android') {
    const contentUri = await FileSystem.getContentUriAsync(local)
    await IntentLauncher.startActivityAsync('android.intent.action.VIEW', {
      data: contentUri,
      flags: 1, // FLAG_GRANT_READ_URI_PERMISSION
      type: att.mime || 'application/octet-stream',
    })
    return
  }
  await Linking.openURL(local)
}

/**
 * Сохранить файл на устройство через системный диалог выбора папки (SAF).
 * Возвращает true, если файл сохранён.
 */
export async function saveAttachmentToDevice(
  site: Site,
  mailId: string,
  att: MailAttachment
): Promise<boolean> {
  const local = await downloadAttachment(site, mailId, att)
  const perm = await FileSystem.StorageAccessFramework.requestDirectoryPermissionsAsync()
  if (!perm.granted) return false
  const base64 = await FileSystem.readAsStringAsync(local, {
    encoding: FileSystem.EncodingType.Base64,
  })
  const name = safeLocalName(att.name)
  const dest = await FileSystem.StorageAccessFramework.createFileAsync(
    perm.directoryUri,
    name,
    att.mime || 'application/octet-stream'
  )
  await FileSystem.writeAsStringAsync(dest, base64, {
    encoding: FileSystem.EncodingType.Base64,
  })
  return true
}
