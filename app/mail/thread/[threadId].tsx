import { useCallback, useMemo, useState } from 'react'
import {
  View, Text, ScrollView, StyleSheet, TouchableOpacity, ActivityIndicator, Alert,
} from 'react-native'
import { Feather } from '@expo/vector-icons'
import { router, useFocusEffect, useLocalSearchParams } from 'expo-router'
import { C } from '@/constants/Colors'
import { useStore } from '@/lib/store'
import { fetchMailDetail } from '@/lib/api'
import { getMail, markMailRead, saveMailBody, saveMailHtml, saveMailMeta, setMailBoxLocal } from '@/lib/db'
import { authorLabel, emailOf, threadIdOf } from '@/lib/threads'
import type { MailDetail, MailItem } from '@/lib/types'
import ScreenGradient from '@/components/ScreenGradient'

function formatFullDate(iso: string): string {
  if (!iso) return '—'
  const d = new Date(iso)
  if (isNaN(d.getTime())) return iso
  const now = new Date()
  const sameDay = d.toDateString() === now.toDateString()
  const time = d.toLocaleTimeString('ru', { hour: '2-digit', minute: '2-digit' })
  if (sameDay) return `сегодня, ${time}`
  return d.toLocaleString('ru', {
    day: '2-digit', month: 'short', year: 'numeric', hour: '2-digit', minute: '2-digit',
  })
}

function shortTime(iso: string): string {
  if (!iso) return ''
  const d = new Date(iso)
  if (isNaN(d.getTime())) return ''
  const now = new Date()
  const time = d.toLocaleTimeString('ru', { hour: '2-digit', minute: '2-digit' })
  if (d.toDateString() === now.toDateString()) return time
  return d.toLocaleDateString('ru', { day: '2-digit', month: '2-digit' }) + ', ' + time
}

export default function MailThreadScreen() {
  const { threadId, siteId } = useLocalSearchParams<{ threadId: string; siteId: string }>()
  const siteById = useStore(s => s.siteById)
  const [messages, setMessages] = useState<MailItem[]>([])
  const [expanded, setExpanded] = useState<string | null>(null)
  const [details, setDetails] = useState<Record<string, MailDetail>>({})
  const [loading, setLoading] = useState<string | null>(null)

  const load = useCallback(async () => {
    const all = await getMail()
    const inThread = all
      .filter((m) => threadIdOf(m) === threadId)
      .sort((a, b) => (a.date < b.date ? 1 : a.date > b.date ? -1 : 0))
    setMessages(inThread)
    // самая свежая — раскрыта по умолчанию
    if (inThread.length > 0) {
      const top = inThread[0]
      setExpanded((prev) => prev ?? top.id)
      for (const m of inThread) await markMailRead(m.siteId, m.id)
    }
  }, [threadId])

  useFocusEffect(
    useCallback(() => {
      load()
    }, [load])
  )

  const ensureDetail = useCallback(async (m: MailItem) => {
    if (details[m.id]) return details[m.id]
    const site = siteById(m.siteId)
    if (!site) return null
    setLoading(m.id)
    try {
      const full = await fetchMailDetail(site, m.id)
      if (full.body) await saveMailBody(m.siteId, m.id, full.body)
      if (full.html) await saveMailHtml(m.siteId, m.id, full.html)
      await saveMailMeta(m.siteId, m.id, { date: full.date, attachments: full.attachments })
      setDetails((prev) => ({ ...prev, [m.id]: full }))
      return full
    } catch {
      Alert.alert('Ошибка', 'Не удалось загрузить письмо с сервера')
      return null
    } finally {
      setLoading(null)
    }
  }, [details, siteById])

  const toggle = async (m: MailItem) => {
    if (expanded === m.id) {
      setExpanded(null)
      return
    }
    setExpanded(m.id)
    if (!m.body) await ensureDetail(m)
  }

  const reply = (m: MailItem) => {
    const isSent = (m.box || 'inbox') === 'sent'
    const to = isSent ? (m.to ?? '') : m.from
    const subject = m.subject && /^re:/i.test(m.subject) ? m.subject : `Re: ${m.subject ?? ''}`
    router.push({
      pathname: '/mail/compose',
      params: { siteId: m.siteId, to, subject, inReplyTo: m.id },
    } as any)
  }

  const openFull = (m: MailItem) => {
    router.push({ pathname: '/mail/[id]', params: { id: m.id, siteId: m.siteId } } as any)
  }

  const notSpam = async (m: MailItem) => {
    const site = siteById(m.siteId)
    if (!site) return
    await setMailBoxLocal(m.siteId, m.id, 'inbox')
    load()
  }

  const subject = messages[0]?.subject || '(без темы)'
  const participants = useMemo(() => {
    const set = new Set<string>()
    for (const m of messages) {
      const e = emailOf(m.from)
      if (e.includes('@')) set.add(e)
      const t = emailOf(m.to)
      if (t && t.includes('@')) set.add(t)
    }
    return [...set].slice(0, 4)
  }, [messages])

  return (
    <ScreenGradient style={s.container}>
      <View style={s.header}>
        <TouchableOpacity onPress={() => router.back()} style={s.backBtn} hitSlop={8}>
          <Feather name="arrow-left" size={20} color={C.text} />
        </TouchableOpacity>
        <View style={{ flex: 1, minWidth: 0 }}>
          <Text style={s.headerTitle} numberOfLines={1}>Переписка</Text>
          <Text style={s.headerSub} numberOfLines={1}>
            {messages.length} {messages.length === 1 ? 'письмо' : 'писем'}
            {participants.length ? ` · ${participants.join(', ')}` : ''}
          </Text>
        </View>
      </View>

      <ScrollView contentContainerStyle={s.content}>
        <View style={s.subjectCard}>
          <Text style={s.subject} numberOfLines={3}>{subject}</Text>
        </View>

        {messages.map((m, idx) => {
          const isMine = (m.box || 'inbox') === 'sent'
          const open = expanded === m.id
          const detail = details[m.id]
          const body = detail?.body ?? m.body ?? m.snippet ?? ''
          const attachments = detail?.attachments ?? m.attachments ?? []
          return (
            <View key={`${m.siteId}:${m.id}`} style={[s.msgCard, isMine ? s.msgMine : s.msgTheirs]}>
              <TouchableOpacity onPress={() => toggle(m)} activeOpacity={0.8}>
                <View style={s.msgHead}>
                  <View style={[s.who, isMine ? s.whoMine : s.whoTheirs]}>
                    <Feather name={isMine ? 'corner-up-right' : 'corner-down-left'} size={11} color={isMine ? '#38BDF8' : C.success} />
                    <Text style={[s.whoText, isMine ? { color: '#38BDF8' } : { color: C.success }]} numberOfLines={1}>
                      {authorLabel(m)}
                    </Text>
                  </View>
                  <Text style={s.msgDate}>{shortTime(m.date)}</Text>
                  <Feather name={open ? 'chevron-up' : 'chevron-down'} size={14} color={C.textMuted} />
                </View>

                <View style={s.routeRow}>
                  <Text style={s.routeLabel}>От</Text>
                  <Text style={s.routeValue} numberOfLines={1}>{isMine ? 'Вы' : (emailOf(m.from) || m.from)}</Text>
                  <Feather name="arrow-right" size={10} color={C.textMuted} />
                  <Text style={s.routeLabel}>Кому</Text>
                  <Text style={s.routeValue} numberOfLines={1}>{isMine ? (emailOf(m.to) || m.to || '—') : 'Вы'}</Text>
                </View>

                {!open ? (
                  <Text style={s.preview} numberOfLines={2}>{body || '(пустое письмо)'}</Text>
                ) : null}
              </TouchableOpacity>

              {open ? (
                <View style={{ marginTop: 8 }}>
                  {loading === m.id ? (
                    <ActivityIndicator color="#38BDF8" style={{ marginVertical: 12 }} />
                  ) : (
                    <Text style={s.body}>{body || '(пустое письмо)'}</Text>
                  )}

                  {attachments.length > 0 ? (
                    <View style={s.attachBox}>
                      <View style={s.attachHead}>
                        <Feather name="paperclip" size={12} color={C.textSecondary} />
                        <Text style={s.attachTitle}>Вложения · {attachments.length}</Text>
                      </View>
                      {attachments.map((a) => (
                        <TouchableOpacity
                          key={a.id}
                          style={s.attachRow}
                          onPress={() => openFull(m)}
                          activeOpacity={0.7}
                        >
                          <Feather name="file-text" size={13} color="#38BDF8" />
                          <Text style={s.attachName} numberOfLines={1}>{a.name}</Text>
                          <Feather name="external-link" size={12} color={C.textMuted} />
                        </TouchableOpacity>
                      ))}
                    </View>
                  ) : null}

                  <View style={s.msgActions}>
                    <TouchableOpacity style={s.actBtn} onPress={() => reply(m)} activeOpacity={0.7}>
                      <Feather name="corner-up-left" size={12} color="#38BDF8" />
                      <Text style={[s.actText, { color: '#38BDF8' }]}>Ответить</Text>
                    </TouchableOpacity>
                    <TouchableOpacity style={s.actBtn} onPress={() => openFull(m)} activeOpacity={0.7}>
                      <Feather name="maximize-2" size={12} color={C.textSecondary} />
                      <Text style={s.actText}>Открыть письмо</Text>
                    </TouchableOpacity>
                    {m.box === 'spam' ? (
                      <TouchableOpacity style={s.actBtn} onPress={() => notSpam(m)} activeOpacity={0.7}>
                        <Feather name="check-circle" size={12} color={C.success} />
                        <Text style={[s.actText, { color: C.success }]}>Не спам</Text>
                      </TouchableOpacity>
                    ) : null}
                  </View>
                </View>
              ) : null}
            </View>
          )
        })}

        {messages.length === 0 ? (
          <View style={s.empty}>
            <ActivityIndicator color="#38BDF8" />
          </View>
        ) : null}
      </ScrollView>
    </ScreenGradient>
  )
}

const s = StyleSheet.create({
  container: { flex: 1, backgroundColor: 'transparent' },
  header: {
    flexDirection: 'row', alignItems: 'center', gap: 12,
    paddingHorizontal: 16, paddingTop: 52, paddingBottom: 12,
  },
  backBtn: {
    width: 36, height: 36, borderRadius: 12,
    backgroundColor: C.card, borderWidth: 1, borderColor: C.border,
    alignItems: 'center', justifyContent: 'center',
  },
  headerTitle: { fontSize: 17, fontWeight: '700', color: C.text },
  headerSub: { fontSize: 11, color: C.textMuted, marginTop: 2 },

  content: { padding: 16, paddingBottom: 40 },
  subjectCard: {
    backgroundColor: C.card, borderWidth: 1, borderColor: C.border,
    borderRadius: 14, padding: 14, marginBottom: 14,
  },
  subject: { fontSize: 17, fontWeight: '800', color: C.text, lineHeight: 22 },

  msgCard: {
    borderWidth: 1, borderRadius: 16, padding: 12, marginBottom: 10,
    backgroundColor: C.card,
  },
  msgMine: { borderColor: 'rgba(56,189,248,0.35)', backgroundColor: '#12203c' },
  msgTheirs: { borderColor: C.border },

  msgHead: { flexDirection: 'row', alignItems: 'center', gap: 8 },
  who: {
    flexDirection: 'row', alignItems: 'center', gap: 5, flex: 1, minWidth: 0,
    borderRadius: 8, paddingHorizontal: 8, paddingVertical: 4,
  },
  whoMine: { backgroundColor: 'rgba(56,189,248,0.12)' },
  whoTheirs: { backgroundColor: 'rgba(52,211,153,0.12)' },
  whoText: { fontSize: 12, fontWeight: '800', flexShrink: 1 },
  msgDate: { fontSize: 11, color: C.textMuted },

  routeRow: { flexDirection: 'row', alignItems: 'center', gap: 5, marginTop: 8, flexWrap: 'wrap' },
  routeLabel: { fontSize: 10, color: C.textMuted, textTransform: 'uppercase', letterSpacing: 0.3 },
  routeValue: { fontSize: 12, color: C.textSecondary, fontWeight: '600', flexShrink: 1, maxWidth: 170 },

  preview: { fontSize: 13, color: C.textMuted, marginTop: 8, lineHeight: 18 },
  body: { fontSize: 14, color: C.text, lineHeight: 21 },

  attachBox: {
    marginTop: 10, borderTopWidth: 1, borderTopColor: C.border, paddingTop: 8, gap: 6,
  },
  attachHead: { flexDirection: 'row', alignItems: 'center', gap: 5 },
  attachTitle: { fontSize: 11, color: C.textSecondary, fontWeight: '700' },
  attachRow: {
    flexDirection: 'row', alignItems: 'center', gap: 8,
    backgroundColor: 'rgba(0,0,0,0.22)', borderRadius: 9, paddingHorizontal: 10, paddingVertical: 8,
  },
  attachName: { flex: 1, fontSize: 12, color: C.text },

  msgActions: { flexDirection: 'row', gap: 6, marginTop: 12, flexWrap: 'wrap' },
  actBtn: {
    flexDirection: 'row', alignItems: 'center', gap: 5,
    borderWidth: 1, borderColor: C.border, borderRadius: 10,
    paddingHorizontal: 10, paddingVertical: 7,
  },
  actText: { fontSize: 11, fontWeight: '700', color: C.textSecondary },

  empty: { alignItems: 'center', paddingTop: 40 },
})
