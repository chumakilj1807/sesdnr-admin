import { useCallback, useState } from 'react'
import {
  View, Text, ScrollView, StyleSheet, TouchableOpacity, ActivityIndicator, Alert,
  Image, Modal, Dimensions,
} from 'react-native'
import { Feather } from '@expo/vector-icons'
import { router, useFocusEffect, useLocalSearchParams } from 'expo-router'
import { C } from '@/constants/Colors'
import { useStore } from '@/lib/store'
import { fetchMailDetail, mailAttachmentUrl, moveMail, setMailBlock } from '@/lib/api'
import { getMailById, markMailRead, saveMailBody, saveMailHtml, saveMailMeta, setMailBoxLocal } from '@/lib/db'
import { attachmentKind, formatBytes, isImageAttachment, openAttachment, saveAttachmentToDevice } from '@/lib/mailFiles'
import { threadIdOf } from '@/lib/threads'
import type { MailAttachment, MailBox, MailDetail } from '@/lib/types'
import ScreenGradient from '@/components/ScreenGradient'
import MailHtml from '@/components/MailHtml'

const SCREEN_W = Dimensions.get('window').width

// Извлечь email из "Имя <email@site.ru>" → email@site.ru
function extractEmail(from: string): string {
  const m = from.match(/<([^>]+)>/)
  return (m ? m[1] : from).trim()
}

function formatFullDate(iso: string): string {
  if (!iso) return '—'
  const d = new Date(iso)
  if (isNaN(d.getTime())) return iso
  const now = new Date()
  const sameDay = d.toDateString() === now.toDateString()
  const yesterday = new Date(now.getTime() - 24 * 3600 * 1000).toDateString() === d.toDateString()
  const time = d.toLocaleTimeString('ru', { hour: '2-digit', minute: '2-digit' })
  if (sameDay) return `сегодня, ${time}`
  if (yesterday) return `вчера, ${time}`
  return d.toLocaleString('ru', {
    day: '2-digit', month: 'long', year: 'numeric', hour: '2-digit', minute: '2-digit',
  })
}

function kindIcon(kind: ReturnType<typeof attachmentKind>): any {
  switch (kind) {
    case 'image': return 'image'
    case 'pdf': return 'file-text'
    case 'word': return 'file-text'
    case 'excel': return 'grid'
    case 'powerpoint': return 'monitor'
    case 'text': return 'align-left'
    case 'archive': return 'archive'
    default: return 'paperclip'
  }
}

function kindColor(kind: ReturnType<typeof attachmentKind>): string {
  switch (kind) {
    case 'image': return '#38BDF8'
    case 'pdf': return '#F87171'
    case 'word': return '#60A5FA'
    case 'excel': return '#34D399'
    case 'powerpoint': return '#FB923C'
    default: return C.textSecondary
  }
}

export default function MailDetailScreen() {
  const { id, siteId } = useLocalSearchParams<{ id: string; siteId: string }>()
  const siteById = useStore(s => s.siteById)
  const [mail, setMail] = useState<(MailDetail) | null>(null)
  const [box, setBox] = useState<MailBox>('inbox')
  const [loadingBody, setLoadingBody] = useState(false)
  const [acting, setActing] = useState(false)
  const [busyAtt, setBusyAtt] = useState<string | null>(null)
  const [preview, setPreview] = useState<MailAttachment | null>(null)
  const [view, setView] = useState<'html' | 'text'>('html')
  const [error, setError] = useState('')

  useFocusEffect(
    useCallback(() => {
      if (!id || !siteId) return
      let cancelled = false
      ;(async () => {
        // 1) мгновенно из кэша
        const cached = await getMailById(siteId, id)
        if (cancelled) return
        if (cached) {
          setMail(cached as MailDetail)
          if (cached.box) setBox(cached.box)
        }
        await markMailRead(siteId, id)

        // 2) тело письма, настоящая дата и вложения — с сервера
        const site = siteById(siteId)
        if (!site) return
        setLoadingBody(true)
        try {
          const full = await fetchMailDetail(site, id)
          if (cancelled) return
          setMail({ ...(cached as MailDetail), ...full })
          if (full.body) await saveMailBody(siteId, id, full.body)
          if (full.html) await saveMailHtml(siteId, id, full.html)
          await saveMailMeta(siteId, id, { date: full.date, attachments: full.attachments })
          if (!full.html) setView('text')
          setError('')
        } catch {
          if (!cancelled) setError(cached?.body ? '' : 'Не удалось загрузить письмо с сервера')
        } finally {
          if (!cancelled) setLoadingBody(false)
        }
      })()
      return () => { cancelled = true }
    }, [id, siteId])
  )

  const reply = () => {
    if (!mail) return
    const subject = mail.subject && /^re:/i.test(mail.subject) ? mail.subject : `Re: ${mail.subject ?? ''}`
    router.push({
      pathname: '/mail/compose',
      params: { siteId: mail.siteId, to: mail.from, subject, inReplyTo: mail.id },
    } as any)
  }

  const openAtt = async (att: MailAttachment) => {
    if (!mail || busyAtt) return
    const site = siteById(mail.siteId)
    if (!site) return
    setBusyAtt(att.id)
    try {
      await openAttachment(site, mail.id, att)
    } catch (e) {
      Alert.alert(
        'Не удалось открыть',
        'На устройстве нет приложения для этого типа файла. Сохранить файл, чтобы открыть позже?',
        [
          { text: 'Отмена', style: 'cancel' },
          { text: 'Сохранить', onPress: () => { void saveAtt(att) } },
        ]
      )
    } finally {
      setBusyAtt(null)
    }
  }

  const saveAtt = async (att: MailAttachment) => {
    if (!mail || busyAtt) return
    const site = siteById(mail.siteId)
    if (!site) return
    setBusyAtt(att.id)
    try {
      const ok = await saveAttachmentToDevice(site, mail.id, att)
      if (ok) Alert.alert('Готово', `Файл «${att.name}» сохранён`)
    } catch (e) {
      Alert.alert('Ошибка', 'Не удалось сохранить файл. Проверьте связь и свободное место.')
    } finally {
      setBusyAtt(null)
    }
  }

  // Перемещение письма между папками (+ блокировка отправителя для спама)
  const moveTo = async (target: MailBox, blockSender?: boolean) => {
    if (!mail || acting) return
    const site = siteById(mail.siteId)
    if (!site) return
    setActing(true)
    // оптимистично: локально переносим сразу и уходим назад
    await setMailBoxLocal(mail.siteId, mail.id, target)
    try {
      await moveMail(site, mail.id, target)
      if (blockSender !== undefined && mail.from) {
        await setMailBlock(site, extractEmail(mail.from), blockSender)
      }
    } catch {
      Alert.alert(
        'Ошибка',
        'Команда не дошла до сервера — состояние папки восстановится при следующей синхронизации'
      )
    } finally {
      setActing(false)
      router.back()
    }
  }

  const confirmMove = (target: MailBox, title: string, blockSender?: boolean) => {
    Alert.alert(title, undefined, [
      { text: 'Отмена', style: 'cancel' },
      { text: 'Подтвердить', onPress: () => moveTo(target, blockSender) },
    ])
  }

  const site = mail ? siteById(mail.siteId) : null
  const attachments = mail?.attachments ?? []
  const imageAtts = attachments.filter(isImageAttachment)
  const fileAtts = attachments.filter((a) => !isImageAttachment(a))

  return (
    <ScreenGradient style={s.container}>
      <View style={s.header}>
        <TouchableOpacity onPress={() => router.back()} style={s.backBtn} hitSlop={8}>
          <Feather name="arrow-left" size={20} color={C.text} />
        </TouchableOpacity>
        <Text style={s.headerTitle} numberOfLines={1}>Письмо</Text>
        {mail ? (
          <TouchableOpacity onPress={reply} style={s.replyBtn} hitSlop={8} activeOpacity={0.8}>
            <Feather name="corner-up-left" size={14} color="#fff" />
            <Text style={s.replyBtnText}>Ответить</Text>
          </TouchableOpacity>
        ) : null}
      </View>

      {error ? (
        <View style={s.errorBanner}>
          <Feather name="wifi-off" size={14} color={C.error} />
          <Text style={s.errorText}>{error}</Text>
        </View>
      ) : null}

      <ScrollView contentContainerStyle={s.content}>
        {mail ? (
          <>
            <Text style={s.subject}>{mail.subject || '(без темы)'}</Text>
            <View style={s.metaCard}>
              <View style={s.metaRow}>
                <Text style={s.metaLbl}>От</Text>
                <Text style={s.metaVal} numberOfLines={1}>{mail.from}</Text>
              </View>
              {mail.to ? (
                <View style={s.metaRow}>
                  <Text style={s.metaLbl}>Кому</Text>
                  <Text style={s.metaVal} numberOfLines={1}>{mail.to}</Text>
                </View>
              ) : null}
              <View style={s.metaRow}>
                <Text style={s.metaLbl}>Сайт</Text>
                <View style={s.siteTag}>
                  <Feather name="globe" size={10} color={C.textSecondary} />
                  <Text style={s.siteText}>{mail.siteName}</Text>
                </View>
              </View>
              <View style={s.metaRow}>
                <Text style={s.metaLbl}>Дата</Text>
                <Text style={s.metaVal}>{formatFullDate(mail.date)}</Text>
              </View>
            </View>

            {loadingBody && !mail.body && !mail.html ? (
              <View style={s.loadingWrap}>
                <ActivityIndicator color="#38BDF8" />
                <Text style={s.loadingText}>Загружаем письмо…</Text>
              </View>
            ) : mail.html && view === 'html' ? (
              <>
                <MailHtml html={mail.html} baseUrl={site?.serverUrl ?? 'https://sesdnr.ru'} />
                <TouchableOpacity
                  style={s.viewToggle}
                  onPress={() => setView('text')}
                  activeOpacity={0.7}
                >
                  <Feather name="align-left" size={12} color={C.textMuted} />
                  <Text style={s.viewToggleText}>Показать текстом</Text>
                </TouchableOpacity>
              </>
            ) : (
              <>
                <Text style={s.body}>{mail.body || mail.snippet || '(пустое письмо)'}</Text>
                {mail.html ? (
                  <TouchableOpacity
                    style={s.viewToggle}
                    onPress={() => setView('html')}
                    activeOpacity={0.7}
                  >
                    <Feather name="layout" size={12} color={C.textMuted} />
                    <Text style={s.viewToggleText}>Показать как письмо</Text>
                  </TouchableOpacity>
                ) : null}
              </>
            )}

            {attachments.length > 0 ? (
              <View style={s.attachSection}>
                <View style={s.attachHeader}>
                  <Feather name="paperclip" size={13} color={C.textSecondary} />
                  <Text style={s.attachTitle}>
                    Вложения · {attachments.length}
                  </Text>
                </View>

                {/* Картинки показываем сразу — их видно прямо в письме */}
                {imageAtts.map((att) => {
                  const uri = site ? mailAttachmentUrl(site, mail.id, att.id, true) : ''
                  return (
                    <TouchableOpacity
                      key={att.id}
                      style={s.imageCard}
                      activeOpacity={0.85}
                      onPress={() => setPreview(att)}
                    >
                      {site ? (
                        <Image
                          source={{ uri, headers: { Authorization: `Bearer ${site.token}` } }}
                          style={s.attachImage}
                          resizeMode="contain"
                        />
                      ) : null}
                      <View style={s.imageOverlay}>
                        <Text style={s.imageName} numberOfLines={1}>{att.name}</Text>
                        <Text style={s.imageSize}>{formatBytes(att.size)}</Text>
                      </View>
                      {busyAtt === att.id ? (
                        <View style={s.imageBusy}><ActivityIndicator color="#fff" /></View>
                      ) : null}
                    </TouchableOpacity>
                  )
                })}

                {/* PDF / Word / Excel / прочее — карточка с «Открыть» и «Сохранить» */}
                {fileAtts.map((att) => {
                  const kind = attachmentKind(att)
                  const color = kindColor(kind)
                  const busy = busyAtt === att.id
                  return (
                    <View key={att.id} style={s.fileCard}>
                      <View style={[s.fileIcon, { backgroundColor: `${color}1f`, borderColor: `${color}55` }]}>
                        <Feather name={kindIcon(kind)} size={18} color={color} />
                      </View>
                      <View style={{ flex: 1 }}>
                        <Text style={s.fileName} numberOfLines={2}>{att.name}</Text>
                        <Text style={s.fileMeta}>
                          {kind.toUpperCase()} · {formatBytes(att.size)}
                        </Text>
                      </View>
                      <View style={s.fileActions}>
                        <TouchableOpacity
                          style={s.fileBtn}
                          onPress={() => openAtt(att)}
                          disabled={busy}
                          activeOpacity={0.7}
                        >
                          {busy ? <ActivityIndicator size="small" color="#38BDF8" /> : (
                            <>
                              <Feather name="eye" size={13} color="#38BDF8" />
                              <Text style={s.fileBtnText}>Открыть</Text>
                            </>
                          )}
                        </TouchableOpacity>
                        <TouchableOpacity
                          style={s.fileBtn}
                          onPress={() => saveAtt(att)}
                          disabled={busy}
                          activeOpacity={0.7}
                        >
                          <Feather name="download" size={13} color={C.success} />
                          <Text style={[s.fileBtnText, { color: C.success }]}>Сохранить</Text>
                        </TouchableOpacity>
                      </View>
                    </View>
                  )
                })}
              </View>
            ) : null}

            {/* Действия с письмом — зависят от текущей папки */}
            <View style={s.actions}>
              <TouchableOpacity
                style={[s.actionBtn, { borderColor: `${C.primary}aa`, backgroundColor: C.primaryDim }]}
                onPress={() =>
                  router.push({
                    pathname: '/mail/thread/[threadId]',
                    params: { threadId: threadIdOf(mail), siteId: mail.siteId },
                  } as any)
                }
                activeOpacity={0.7}
              >
                <Feather name="message-square" size={13} color={C.primary} />
                <Text style={[s.actionText, { color: C.primary }]}>Вся переписка</Text>
              </TouchableOpacity>
              {box === 'inbox' && (
                <TouchableOpacity
                  style={[s.actionBtn, { borderColor: `${C.warning}aa`, backgroundColor: `${C.warning}15` }]}
                  onPress={() => confirmMove('spam', 'В спам и заблокировать отправителя?', true)}
                  activeOpacity={0.7}
                  disabled={acting}
                >
                  <Feather name="slash" size={13} color={C.warning} />
                  <Text style={[s.actionText, { color: C.warning }]}>В спам</Text>
                </TouchableOpacity>
              )}
              {box === 'spam' && (
                <TouchableOpacity
                  style={[s.actionBtn, { borderColor: `${C.success}aa`, backgroundColor: `${C.success}15` }]}
                  onPress={() => moveTo('inbox', false)}
                  activeOpacity={0.7}
                  disabled={acting}
                >
                  <Feather name="check-circle" size={13} color={C.success} />
                  <Text style={[s.actionText, { color: C.success }]}>Не спам</Text>
                </TouchableOpacity>
              )}
              {(box === 'inbox' || box === 'spam' || box === 'sent') && (
                <TouchableOpacity
                  style={[s.actionBtn, { borderColor: `${C.error}aa`, backgroundColor: `${C.error}15` }]}
                  onPress={() => confirmMove('trash', 'Переместить в удалённые?')}
                  activeOpacity={0.7}
                  disabled={acting}
                >
                  <Feather name="trash-2" size={13} color={C.error} />
                  <Text style={[s.actionText, { color: C.error }]}>В удалённые</Text>
                </TouchableOpacity>
              )}
              {box === 'trash' && (
                <TouchableOpacity
                  style={[s.actionBtn, { borderColor: `${C.primary}aa`, backgroundColor: C.primaryDim }]}
                  onPress={() => moveTo('inbox')}
                  activeOpacity={0.7}
                  disabled={acting}
                >
                  <Feather name="rotate-ccw" size={13} color={C.primary} />
                  <Text style={[s.actionText, { color: C.primary }]}>Восстановить</Text>
                </TouchableOpacity>
              )}
            </View>
          </>
        ) : (
          <View style={s.loadingWrap}>
            <ActivityIndicator color="#38BDF8" />
          </View>
        )}
      </ScrollView>

      {/* Полноэкранный просмотр картинки */}
      <Modal
        visible={!!preview}
        transparent
        animationType="fade"
        onRequestClose={() => setPreview(null)}
      >
        <View style={s.previewBackdrop}>
          <TouchableOpacity style={s.previewClose} onPress={() => setPreview(null)} hitSlop={12}>
            <Feather name="x" size={24} color="#fff" />
          </TouchableOpacity>
          {preview && site && mail ? (
            <>
              <Image
                source={{
                  uri: mailAttachmentUrl(site, mail.id, preview.id, true),
                  headers: { Authorization: `Bearer ${site.token}` },
                }}
                style={s.previewImage}
                resizeMode="contain"
              />
              <View style={s.previewBar}>
                <Text style={s.previewName} numberOfLines={1}>{preview.name}</Text>
                <TouchableOpacity style={s.previewSaveBtn} onPress={() => saveAtt(preview)} activeOpacity={0.8}>
                  <Feather name="download" size={14} color="#fff" />
                  <Text style={s.previewSaveText}>Сохранить</Text>
                </TouchableOpacity>
              </View>
            </>
          ) : null}
        </View>
      </Modal>
    </ScreenGradient>
  )
}

const s = StyleSheet.create({
  container: { flex: 1, backgroundColor: 'transparent' },
  header: {
    flexDirection: 'row', alignItems: 'center', gap: 12,
    paddingHorizontal: 16, paddingTop: 52, paddingBottom: 14,
  },
  backBtn: {
    width: 36, height: 36, borderRadius: 12,
    backgroundColor: C.card, borderWidth: 1, borderColor: C.border,
    alignItems: 'center', justifyContent: 'center',
  },
  headerTitle: { flex: 1, fontSize: 17, fontWeight: '700', color: C.text },
  replyBtn: {
    flexDirection: 'row', alignItems: 'center', gap: 6,
    backgroundColor: '#38BDF8', borderRadius: 12,
    paddingHorizontal: 12, paddingVertical: 8,
  },
  replyBtnText: { color: '#fff', fontSize: 13, fontWeight: '700' },

  errorBanner: {
    flexDirection: 'row', alignItems: 'center', gap: 8,
    backgroundColor: C.errorDim, marginHorizontal: 16, borderRadius: 12,
    paddingHorizontal: 12, paddingVertical: 10, marginBottom: 8,
    borderWidth: 1, borderColor: `${C.error}33`,
  },
  errorText: { color: C.error, fontSize: 13, flex: 1 },

  content: { padding: 20, paddingBottom: 40 },
  subject: { fontSize: 20, fontWeight: '800', color: C.text, marginBottom: 14, letterSpacing: -0.3 },

  metaCard: {
    backgroundColor: C.card, borderRadius: 14, borderWidth: 1, borderColor: C.border,
    padding: 14, marginBottom: 16, gap: 8,
  },
  metaRow: { flexDirection: 'row', alignItems: 'center', gap: 10 },
  metaLbl: { width: 44, fontSize: 12, color: C.textMuted },
  metaVal: { flex: 1, fontSize: 13, color: C.text, fontWeight: '500' },
  siteTag: {
    flexDirection: 'row', alignItems: 'center', gap: 5,
    backgroundColor: 'rgba(0,0,0,0.25)', borderRadius: 6,
    paddingHorizontal: 8, paddingVertical: 3,
    borderWidth: 1, borderColor: 'rgba(255,255,255,0.1)',
  },
  siteText: { color: C.textSecondary, fontSize: 11, fontWeight: '600' },

  body: { fontSize: 15, color: C.text, lineHeight: 23 },
  viewToggle: {
    flexDirection: 'row', alignItems: 'center', gap: 5,
    alignSelf: 'flex-start', marginTop: 12,
    borderWidth: 1, borderColor: C.border, borderRadius: 8,
    paddingHorizontal: 10, paddingVertical: 6,
  },
  viewToggleText: { fontSize: 11, color: C.textMuted, fontWeight: '600' },
  loadingWrap: { alignItems: 'center', paddingTop: 40, gap: 10 },
  loadingText: { color: C.textMuted, fontSize: 13 },

  // ── вложения ──
  attachSection: { marginTop: 22, gap: 10 },
  attachHeader: { flexDirection: 'row', alignItems: 'center', gap: 6, marginBottom: 2 },
  attachTitle: { fontSize: 12, color: C.textSecondary, fontWeight: '700', letterSpacing: 0.4 },

  imageCard: {
    borderRadius: 14, overflow: 'hidden', borderWidth: 1, borderColor: C.border,
    backgroundColor: '#0b1120',
  },
  attachImage: { width: '100%', height: Math.min(280, Math.round((SCREEN_W - 40) * 0.62)) },
  imageOverlay: {
    flexDirection: 'row', alignItems: 'center', gap: 8,
    paddingHorizontal: 12, paddingVertical: 8,
    backgroundColor: 'rgba(0,0,0,0.35)',
  },
  imageName: { flex: 1, fontSize: 12, color: C.text, fontWeight: '600' },
  imageSize: { fontSize: 11, color: C.textMuted },
  imageBusy: {
    ...StyleSheet.absoluteFillObject,
    alignItems: 'center', justifyContent: 'center',
    backgroundColor: 'rgba(0,0,0,0.35)',
  },

  fileCard: {
    flexDirection: 'row', alignItems: 'center', gap: 12,
    backgroundColor: C.card, borderRadius: 14, borderWidth: 1, borderColor: C.border,
    padding: 12,
  },
  fileIcon: {
    width: 40, height: 40, borderRadius: 10, borderWidth: 1,
    alignItems: 'center', justifyContent: 'center',
  },
  fileName: { fontSize: 13, color: C.text, fontWeight: '600' },
  fileMeta: { fontSize: 11, color: C.textMuted, marginTop: 2 },
  fileActions: { gap: 6 },
  fileBtn: {
    flexDirection: 'row', alignItems: 'center', gap: 4,
    borderWidth: 1, borderColor: C.border, borderRadius: 8,
    paddingHorizontal: 8, paddingVertical: 5, minWidth: 92,
  },
  fileBtnText: { fontSize: 11, fontWeight: '700', color: '#38BDF8' },

  actions: { flexDirection: 'row', gap: 8, marginTop: 24, flexWrap: 'wrap' },
  actionBtn: {
    flexDirection: 'row', alignItems: 'center', gap: 5,
    borderWidth: 1, borderRadius: 12,
    paddingHorizontal: 14, paddingVertical: 9,
  },
  actionText: { fontSize: 13, fontWeight: '700' },

  // ── просмотр картинки ──
  previewBackdrop: {
    flex: 1, backgroundColor: 'rgba(0,0,0,0.94)',
    alignItems: 'center', justifyContent: 'center', padding: 16,
  },
  previewClose: { position: 'absolute', top: 48, right: 20, zIndex: 2 },
  previewImage: { width: '100%', height: '75%' },
  previewBar: {
    position: 'absolute', left: 16, right: 16, bottom: 32,
    flexDirection: 'row', alignItems: 'center', gap: 12,
  },
  previewName: { flex: 1, color: '#fff', fontSize: 13, fontWeight: '600' },
  previewSaveBtn: {
    flexDirection: 'row', alignItems: 'center', gap: 6,
    backgroundColor: '#38BDF8', borderRadius: 10,
    paddingHorizontal: 12, paddingVertical: 8,
  },
  previewSaveText: { color: '#fff', fontSize: 12, fontWeight: '700' },
})
