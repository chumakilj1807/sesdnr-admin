import { useEffect, useRef } from 'react'
import { Stack, router } from 'expo-router'
import { StatusBar } from 'expo-status-bar'
import * as Notifications from 'expo-notifications'
import * as SecureStore from 'expo-secure-store'
import { GestureHandlerRootView } from 'react-native-gesture-handler'
import { LinearGradient } from 'expo-linear-gradient'
import { C } from '@/constants/Colors'
import { useStore } from '@/lib/store'
import { setupNotifications } from '@/lib/notifications'
import { stopChatRing, CHAT_RING_OPEN, CHAT_RING_STOP } from '@/lib/chatRing'
import {
  applyFollowupAction, reconcileFollowups,
  FOLLOWUP_DONE, FOLLOWUP_PROGRESS, FOLLOWUP_CANCEL,
} from '@/lib/bookingFollowup'
import { registerBackgroundSync } from '@/lib/backgroundTask'
import { registerPushTokenEverywhere, debugPing } from '@/lib/api'

const FCM_TOKEN_KEY = 'fcm_token_v1'
const FOLLOWUP_ACTIONS = new Set([FOLLOWUP_DONE, FOLLOWUP_PROGRESS, FOLLOWUP_CANCEL])

// Один и тот же ответ может прийти и через listener, и через getLastNotificationResponseAsync —
// обрабатываем строго один раз.
const handledResponses = new Set<string>()

async function saveFcmToken(token: string) {
  try { await SecureStore.setItemAsync(FCM_TOKEN_KEY, token) } catch {}
}

async function loadFcmToken(): Promise<string | null> {
  try { return await SecureStore.getItemAsync(FCM_TOKEN_KEY) } catch { return null }
}

async function registerOnAllSites(token: string) {
  const sites = useStore.getState().settings.sites
  if (sites.length === 0 || !token) return
  await registerPushTokenEverywhere(sites, token)
}

async function tryGetFcmToken() {
  try {
    await debugPing('fcm_start')
    const tokenData = await Notifications.getDevicePushTokenAsync()
    const tokenStr = tokenData?.data
    await debugPing('fcm_token_ok', tokenStr ? `len=${tokenStr.length} type=${tokenData.type}` : 'empty')
    if (tokenStr) {
      await saveFcmToken(tokenStr)
      await registerOnAllSites(tokenStr)
      await debugPing('fcm_registered_all')
    }
  } catch (e: any) {
    await debugPing('fcm_error', e?.message ?? String(e))
  }
}

/** Кнопка из шторки по заявке: «Выполнил» / «Ещё выполняется» / «Отменить» */
async function handleFollowupResponse(response: Notifications.NotificationResponse) {
  const data = response.notification.request.content.data as any
  const action = response.actionIdentifier
  const key = `${response.notification.request.identifier}:${action}`
  if (handledResponses.has(key)) return
  handledResponses.add(key)

  // Обычный тап по уведомлению (не по кнопке) — просто открываем заявки
  if (!FOLLOWUP_ACTIONS.has(action)) {
    router.push('/(tabs)' as any)
    return
  }

  await applyFollowupAction(action, {
    siteId: data?.siteId,
    bookingId: data?.bookingId,
  })
  router.push('/(tabs)' as any)
}

export default function RootLayout() {
  const { initSettings, initialized, settings } = useStore()
  const notifListener = useRef<Notifications.EventSubscription>()
  const responseListener = useRef<Notifications.EventSubscription>()
  const tokenListener = useRef<Notifications.EventSubscription>()

  useEffect(() => {
    // Token listener — срабатывает когда Firebase обновил токен
    tokenListener.current = Notifications.addPushTokenListener((tokenData) => {
      if (tokenData?.data) {
        debugPing('token_listener_fired', `type=${tokenData.type} len=${tokenData.data.length}`)
        saveFcmToken(tokenData.data)
        registerOnAllSites(tokenData.data).catch(() => {})
      }
    })

    // Init settings, then setup notifications
    initSettings()
      .then(async () => {
        await debugPing('init_done')
        // Сразу зарегистрировать сохранённый токен на ВСЕХ подключённых сайтах
        const saved = await loadFcmToken()
        if (saved) {
          await registerOnAllSites(saved)
          await debugPing('fcm_registered_from_cache')
        }
        // Досрочные напоминания по заявкам «в работе» (если локальное потерялось)
        const sites = useStore.getState().settings.sites
        if (sites.length > 0) reconcileFollowups(sites).catch(() => {})
      })
      .catch((e) => debugPing('init_error', e?.message))

    setupNotifications()
      .then((ok) => debugPing('notif_done', String(ok)))
      .catch((e) => debugPing('notif_error', e?.message))

    try { registerBackgroundSync() } catch {}

    // Через 3 секунды получаем свежий fcm-токен (даём Firebase инициализироваться)
    setTimeout(() => { tryGetFcmToken() }, 3000)

    notifListener.current = Notifications.addNotificationReceivedListener(() => {})
    responseListener.current = Notifications.addNotificationResponseReceivedListener((response) => {
      const data = response.notification.request.content.data as any
      const action = response.actionIdentifier

      if (data?.type === 'booking_followup') {
        handleFollowupResponse(response).catch((e) => debugPing('followup_error', e?.message))
        return
      }

      // Режим «входящий звонок»: «✕ Отключить» — глушим рингтон, приложение не открываем
      if (action === CHAT_RING_STOP) {
        stopChatRing()
        return
      }
      // «Открыть чат» или обычный тап по sticky-уведомлению — глушим рингтон и идём в чат
      if (action === CHAT_RING_OPEN || data?.chatRing) {
        stopChatRing()
        if (data?.sessionId) router.push(`/chat/${data.sessionId}` as any)
        else router.push('/(tabs)/chats' as any)
        return
      }

      if (data?.screen === 'chats' && data?.sessionId) {
        router.push(`/chat/${data.sessionId}` as any)
      } else if (data?.screen === 'mail') {
        router.push('/(tabs)/mail' as any)
      } else if (data?.screen === 'calls') {
        router.push('/(tabs)/calls' as any)
      }
    })

    // Холодный старт: если приложение убили, кнопку из шторки приносит getLastNotificationResponseAsync
    ;(async () => {
      try {
        const last = await Notifications.getLastNotificationResponseAsync()
        const data = last?.notification?.request?.content?.data as any
        if (!last || data?.type !== 'booking_followup') return
        await handleFollowupResponse(last)
        await Notifications.clearLastNotificationResponseAsync().catch(() => {})
      } catch {}
    })()

    return () => {
      tokenListener.current?.remove()
      notifListener.current?.remove()
      responseListener.current?.remove()
    }
  }, [])

  // При добавлении/удалении сайта — перерегистрировать токен на новом сайте
  useEffect(() => {
    if (!initialized) return
    ;(async () => {
      const saved = await loadFcmToken()
      if (saved && settings.sites.length > 0) {
        await registerOnAllSites(saved)
      }
      if (settings.sites.length > 0) {
        reconcileFollowups(settings.sites).catch(() => {})
      }
    })()
  }, [settings.sites.length, initialized])

  if (!initialized) return null

  return (
    <GestureHandlerRootView style={{ flex: 1 }}>
      {/* Монотонный тёмный фон с плавным вертикальным переходом */}
      <LinearGradient
        colors={[C.bgTop, C.bgBottom]}
        start={{ x: 0.5, y: 0 }}
        end={{ x: 0.5, y: 1 }}
        style={{ position: 'absolute', top: 0, left: 0, right: 0, bottom: 0 }}
      />
      <StatusBar style="light" backgroundColor={C.bgTop} />
      <Stack screenOptions={{ headerShown: false, contentStyle: { backgroundColor: C.bgTop } }}>
        {!settings.setupDone ? (
          <Stack.Screen name="setup" />
        ) : (
          <>
            <Stack.Screen name="(tabs)" />
            <Stack.Screen
              name="chat/[sessionId]"
              options={{ headerShown: false, presentation: 'card' }}
            />
            <Stack.Screen
              name="mail/[id]"
              options={{ headerShown: false, presentation: 'card' }}
            />
            <Stack.Screen
              name="mail/thread/[threadId]"
              options={{ headerShown: false, presentation: 'card' }}
            />
            <Stack.Screen
              name="mail/compose"
              options={{ headerShown: false, presentation: 'card' }}
            />
          </>
        )}
      </Stack>
    </GestureHandlerRootView>
  )
}
