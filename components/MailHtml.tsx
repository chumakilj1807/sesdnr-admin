import { useCallback, useRef, useState } from 'react'
import { View, StyleSheet, Linking } from 'react-native'
import { WebView } from 'react-native-webview'

// HTML-письмо: показываем как настоящий e-mail — со стилями, картинками,
// ссылками и кнопками. Клик по ссылке открывается в браузере.
// Высота WebView подгоняется под содержимое, чтобы скроллился внешний ScrollView.

interface Props {
  html: string
  baseUrl: string
}

// Меряем высоту документа и отдаём её в RN
const MEASURE_JS = `
(function () {
  function send() {
    try {
      var h = Math.max(
        document.body ? document.body.scrollHeight : 0,
        document.documentElement ? document.documentElement.scrollHeight : 0
      );
      if (window.ReactNativeWebView) window.ReactNativeWebView.postMessage(String(h));
    } catch (e) {}
  }
  window.addEventListener('load', function () { setTimeout(send, 60); setTimeout(send, 400); });
  // Картинки грузятся позже — пересчитываем высоту после каждой
  try {
    Array.prototype.forEach.call(document.images || [], function (img) {
      img.addEventListener('load', send);
      img.addEventListener('error', send);
    });
  } catch (e) {}
  setTimeout(send, 120);
  setTimeout(send, 900);
  setTimeout(send, 2500);
  // Письма с таблицами/шрифтами «дорастают» постепенно — опрашиваем ещё ~8 секунд
  var n = 0;
  var iv = setInterval(function () { send(); if (++n > 14) clearInterval(iv); }, 600);
  try {
    new MutationObserver(send).observe(document.body, { subtree: true, childList: true, attributes: true });
  } catch (e) {}
  true;
})();
`

const WRAP_STYLE = `
  html, body {
    margin: 0; padding: 0;
    background: #ffffff;
    color: #111111; font-size: 15px; line-height: 1.55;
    font-family: -apple-system, Roboto, "Segoe UI", Arial, sans-serif;
    word-wrap: break-word; overflow-wrap: break-word;
  }
  body { padding: 12px; }
  a { color: #0b6bcb; text-decoration: underline; }
  img { max-width: 100% !important; height: auto !important; border: 0; }
  table { max-width: 100% !important; border-collapse: collapse; }
  td, th { max-width: 100% !important; }
  * { max-width: 100% !important; box-sizing: border-box; }
  blockquote { border-left: 3px solid #d0d7e2; margin: 8px 0; padding-left: 10px; color: #555; }
  h1, h2, h3 { font-size: 1.15em; margin: 12px 0 6px; color: #111; }
  pre { white-space: pre-wrap; }
`

/**
 * Письмо часто приходит целым документом (<html><head>…<body>…).
 * Разворачиваем его в содержимое, чтобы наша обёртка (шрифт, цвет, отступы)
 * реально применялась, но сохраняем <style> из письма.
 */
function unwrapDocument(html: string): string {
  return String(html || '')
    .replace(/<!doctype[^>]*>/gi, '')
    .replace(/<head[^>]*>([\s\S]*?)<\/head>/gi, (_m, inner) => {
      const styles = String(inner).match(/<style[\s\S]*?<\/style>/gi) || []
      return styles.join('\n')
    })
    .replace(/<\/?html[^>]*>/gi, '')
    .replace(/<\/?body[^>]*>/gi, '')
    .trim()
}

export default function MailHtml({ html, baseUrl }: Props) {
  const [height, setHeight] = useState(400)
  const lastHeight = useRef(0)
  const webRef = useRef<WebView>(null)
  // Пока документ письма не загрузился — разрешаем навигацию (это сама загрузка).
  // После первой загрузки любой переход — это клик по ссылке/кнопке в письме.
  const loadedOnce = useRef(false)

  const doc = `<!DOCTYPE html><html><head>
    <meta charset="utf-8">
    <meta name="viewport" content="width=device-width, initial-scale=1, maximum-scale=1">
    <style>${WRAP_STYLE}</style>
  </head><body>${unwrapDocument(html)}</body></html>`

  const measure = useCallback(() => {
    try { webRef.current?.injectJavaScript(MEASURE_JS) } catch {}
  }, [])

  const onMessage = useCallback((event: any) => {
    const h = parseInt(String(event?.nativeEvent?.data ?? ''), 10)
    if (!Number.isFinite(h) || h < 40) return
    // Небольшие колебания игнорируем, чтобы не было «дрожания» высоты
    if (Math.abs(h - lastHeight.current) > 6) {
      lastHeight.current = h
      setHeight(Math.min(h + 4, 30000))
    }
  }, [])

  const onLoadEnd = useCallback(() => {
    loadedOnce.current = true
    measure()
  }, [measure])

  const onShouldStartLoadWithRequest = useCallback((request: any) => {
    const url: string = request?.url ?? ''
    if (!loadedOnce.current) return true // первичная загрузка самого письма
    if (!url || url.startsWith('about:') || url.startsWith('data:') || url.startsWith('file:')) return true
    // Ссылки и кнопки в письме — во внешний браузер / почту / телефон
    if (/^(https?:|mailto:|tel:)/i.test(url)) {
      Linking.openURL(url).catch(() => {})
    }
    return false
  }, [])

  return (
    <View style={[s.wrap, { height, backgroundColor: '#ffffff' }]}>
      <WebView
        ref={webRef}
        originWhitelist={['*']}
        source={{ html: doc, baseUrl }}
        style={s.web}
        containerStyle={s.web}
        scrollEnabled={false}
        javaScriptEnabled
        domStorageEnabled
        setSupportMultipleWindows={false}
        onMessage={onMessage}
        injectedJavaScript={MEASURE_JS}
        onLoadEnd={onLoadEnd}
        onShouldStartLoadWithRequest={onShouldStartLoadWithRequest}
        allowFileAccess={false}
        allowFileAccessFromFileURLs={false}
        allowUniversalAccessFromFileURLs={false}
      />
    </View>
  )
}

const s = StyleSheet.create({
  wrap: { width: '100%', overflow: 'hidden', borderRadius: 12 },
  web: { flex: 1, backgroundColor: '#ffffff' },
})
