import * as Notifications from 'expo-notifications'
import { Platform, ToastAndroid } from 'react-native'
import { useStore } from './store'
import { patchBookingFor, fetchAllFollowup } from './api'
import { getBookings, getSetting, setSetting, upsertBooking, updateBookingLocal } from './db'
import type { Booking, Site } from './types'

// «Вы выполнили заявку?» — напоминание через неделю после перевода заявки
// в работу. Кнопки прямо в шторке: Выполнил / Ещё выполняется / Отменить.

export const FOLLOWUP_CATEGORY = 'booking-followup'
export const FOLLOWUP_DONE = 'booking-followup-done'
export const FOLLOWUP_PROGRESS = 'booking-followup-progress'
export const FOLLOWUP_CANCEL = 'booking-followup-cancel'
export const FOLLOWUP_DELAY_DAYS = 7

const DAY_MS = 24 * 60 * 60 * 1000
const NOTIF_PREFIX = 'followup-'
// Не больше 3 напоминаний за одну сверку и не больше 3 в шторке одновременно —
// иначе у старого аккаунта прилетит пачка из десятка уведомлений
const MAX_PER_RUN = 3
const MAX_PRESENTED_FOLLOWUPS = 3
// Не показывать напоминание раньше, чем через 10 секунд после планирования —
// иначе Android может отбросить уведомление с прошедшей датой
const MIN_DELAY_MS = 10 * 1000

export function followupNotifId(siteId: string, bookingId: string): string {
  return `${NOTIF_PREFIX}${siteId}-${bookingId}`.slice(0, 100)
}

function markerOf(b: Booking): string {
  return String(b.statusChangedAt || b.createdAt || '')
}

function markerKey(siteId: string, bookingId: string): string {
  return `followup_notified:${siteId}:${bookingId}`
}

/** Категорию с кнопками нужно зарегистрировать до показа уведомления */
export async function setupFollowupCategory(): Promise<void> {
  try {
    await Notifications.setNotificationCategoryAsync(FOLLOWUP_CATEGORY, [
      {
        identifier: FOLLOWUP_DONE,
        buttonTitle: '✅ Выполнил',
        options: { opensAppToForeground: true },
      },
      {
        identifier: FOLLOWUP_PROGRESS,
        buttonTitle: '⏳ Ещё выполняется',
        options: { opensAppToForeground: true },
      },
      {
        identifier: FOLLOWUP_CANCEL,
        buttonTitle: '✕ Отменить',
        options: { opensAppToForeground: true, isDestructive: true },
      },
    ])
  } catch (e) {
    console.warn('setupFollowupCategory failed:', e)
  }
}

export async function cancelFollowup(booking: { id: string; siteId: string }): Promise<void> {
  try {
    await Notifications.cancelScheduledNotificationAsync(
      followupNotifId(booking.siteId, booking.id)
    )
  } catch {}
}

/**
 * Запланировать напоминание для заявки «в работе».
 * baseMs — от какой точки отсчитывать неделю (по умолчанию — statusChangedAt).
 */
export async function scheduleFollowup(
  b: Booking,
  opts: { baseMs?: number; deliverInMs?: number } = {}
): Promise<void> {
  if (b.status !== 'processing') {
    await cancelFollowup(b)
    return
  }
  if (!useStore.getState().settings.notify?.followup) return

  await cancelFollowup(b)

  const base = opts.baseMs ?? (b.statusChangedAt ? Date.parse(b.statusChangedAt) : Date.now())
  const due = (Number.isFinite(base) ? base : Date.now()) + FOLLOWUP_DELAY_DAYS * DAY_MS
  const when = Math.max(
    opts.deliverInMs != null ? Date.now() + opts.deliverInMs : due,
    Date.now() + MIN_DELAY_MS
  )

  const title = 'Вы выполнили заявку?'
  const parts = [b.name || 'Клиент', b.phone, b.siteName].filter(Boolean)
  const body = `${parts.join(' · ')} — в работе уже неделю. Отметьте статус кнопкой ниже.`

  try {
    await Notifications.scheduleNotificationAsync({
      identifier: followupNotifId(b.siteId, b.id),
      content: {
        title,
        body,
        sound: true,
        priority: 'max',
        categoryIdentifier: FOLLOWUP_CATEGORY,
        data: {
          type: 'booking_followup',
          siteId: b.siteId,
          bookingId: b.id,
        },
        ...(Platform.OS === 'android' ? { autoCancel: true } : {}),
      } as any,
      trigger: { type: 'date', date: new Date(when), channelId: 'followups' } as any,
    })
    await setSetting(markerKey(b.siteId, b.id), markerOf(b))
  } catch (e) {
    console.warn('scheduleFollowup failed:', e)
  }
}

/**
 * Сверка с сервером: если заявка в работе больше недели, а уведомления нет —
 * показываем его сразу. Также убираем напоминания по заявкам, которые уже
 * закрыты или отменены.
 *
 * Показываем не больше 3 штук за раз и не больше 3 в шторке одновременно:
 * у старого аккаунта может быть десяток «зависших» заявок, и заваливать
 * пользователя пачкой уведомлений нельзя.
 */
export async function reconcileFollowups(sites: Site[]): Promise<void> {
  if (!useStore.getState().settings.notify?.followup) return
  try {
    const scheduled = await Notifications.getAllScheduledNotificationsAsync()
    const scheduledIds = new Set(scheduled.map((r) => r.identifier))

    // 1) снять напоминания по заявкам, которые уже не «в работе»
    try {
      const local = await getBookings()
      const byKey = new Map(local.map((b) => [`${b.siteId}:${b.id}`, b]))
      for (const req of scheduled) {
        if (!req.identifier.startsWith(NOTIF_PREFIX)) continue
        const data = req.content?.data as any
        const key = `${data?.siteId}:${data?.bookingId}`
        const b = byKey.get(key)
        if (data?.bookingId && (!b || b.status !== 'processing')) {
          await Notifications.cancelScheduledNotificationAsync(req.identifier).catch(() => {})
        }
      }
    } catch {}

    if (sites.length === 0) return

    // Если в шторке уже висят напоминания — новых не добавляем
    let presented = 0
    try {
      const shown = await Notifications.getPresentedNotificationsAsync()
      presented = shown.filter(
        (n) => (n.request.content.data as any)?.type === 'booking_followup'
      ).length
    } catch {}
    if (presented >= MAX_PRESENTED_FOLLOWUPS) return

    // 2) спросить сервер, по каким заявкам пора напомнить
    const { bookings } = await fetchAllFollowup(sites)
    let shownNow = 0
    for (const b of bookings) {
      if (b.status !== 'processing') continue
      const id = followupNotifId(b.siteId, b.id)
      if (scheduledIds.has(id)) continue
      // уже показывали для этой версии статуса — не дублируем при каждом запуске
      const shown = await getSetting(markerKey(b.siteId, b.id))
      if (shown && shown === markerOf(b)) continue
      if (shownNow >= MAX_PER_RUN) break
      // разносим по времени, чтобы не прилетело пачкой
      await scheduleFollowup(b, { deliverInMs: 3000 + shownNow * 20000 })
      shownNow++
    }
  } catch (e) {
    console.warn('reconcileFollowups failed:', e)
  }
}

function toast(message: string) {
  if (Platform.OS === 'android') ToastAndroid.show(message, ToastAndroid.SHORT)
}

/**
 * Нажатие на кнопку в шторке. Возвращает новый статус (или null при ошибке),
 * чтобы вызывающий код мог показать результат.
 */
export async function applyFollowupAction(
  actionIdentifier: string,
  data: { siteId?: string; bookingId?: string }
): Promise<'done' | 'cancelled' | 'processing' | null> {
  const bookingId = data?.bookingId
  const siteId = data?.siteId
  if (!bookingId || !siteId) return null

  const status: 'done' | 'cancelled' | 'processing' =
    actionIdentifier === FOLLOWUP_DONE
      ? 'done'
      : actionIdentifier === FOLLOWUP_CANCEL
        ? 'cancelled'
        : 'processing'

  const store = useStore.getState()
  if (!store.initialized) await store.initSettings()

  const site = useStore.getState().siteById(siteId)
  const local = useStore.getState().bookings.find((b) => b.id === bookingId)
    || (await getBookings()).find((b) => b.id === bookingId)

  if (!site) {
    toast('Заявка не найдена в настройках приложения')
    return null
  }

  try {
    const updated = await patchBookingFor(site, bookingId, status, undefined, status === 'processing')
    const merged: Booking = {
      ...(local ?? (updated as Booking)),
      ...updated,
      siteId,
      siteName: local?.siteName ?? site.name,
    }
    await upsertBooking(merged)
    useStore.getState().updateBooking(bookingId, status)
    await cancelFollowup({ id: bookingId, siteId })
    // Убираем уведомление из шторки — вопрос уже отвечен
    await Notifications.dismissNotificationAsync(followupNotifId(siteId, bookingId)).catch(() => {})

    if (status === 'processing') {
      // «Ещё выполняется» — сервер уже сбросил отсчёт, переносим вопрос на неделю
      await scheduleFollowup({ ...merged, status: 'processing' })
      toast('Напомним ещё через неделю')
    } else {
      await updateBookingLocal(bookingId, status)
      toast(status === 'done' ? 'Заявка выполнена' : 'Заявка отменена')
    }
    return status
  } catch (e) {
    console.warn('applyFollowupAction failed:', e)
    toast('Не удалось обновить заявку — проверьте связь')
    return null
  }
}
