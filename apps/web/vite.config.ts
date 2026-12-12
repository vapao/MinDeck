import { isIPv4, isIPv6 } from 'node:net'
import react from '@vitejs/plugin-react'
import { defineConfig, loadEnv, type ServerOptions } from 'vite'
import { VitePWA } from 'vite-plugin-pwa'

// 端口：Vite 开发服务 5180，Hub 默认 8004
// 代理跟随 MINDECK_PORT，否则改了后端端口的本地开发会静默连到生产 Hub
const hub = `127.0.0.1:${process.env.MINDECK_PORT ?? 8004}`

// 只接受一个完整域名。Vite 会把前导点解释为允许所有子域名。
function extraHosts(mode: string) {
  const host = loadEnv(mode, import.meta.dirname, 'MINDECK_ALLOWED_HOST').MINDECK_ALLOWED_HOST
  if (!host || host.length > 253) return []
  const labels = host.split('.')
  if (labels.length < 2 || /^\d+$/.test(labels.at(-1)!)) return []
  const label = /^[a-z0-9](?:[a-z0-9-]{0,61}[a-z0-9])?$/i
  return labels.every(part => label.test(part)) ? [host.toLowerCase()] : []
}

function serverOptions(mode: string): ServerOptions {
  const allowedHosts = extraHosts(mode)
  return {
    port: 5180,
    strictPort: true,
    allowedHosts,
    proxy: {
      '/api': `http://${hub}`,
      '/ws': {
        target: `ws://${hub}`,
        ws: true,
        // 代理的 upgrade 事件不经过 Vite 的 HTTP Host 校验，转发前按相同范围检查。
        bypass(req) {
          const host = (req.headers.host ?? '').replace(/:\d+$/, '')
          if (host === 'localhost' || host.endsWith('.localhost') || allowedHosts.includes(host)) return
          if (isIPv4(host) || (host.startsWith('[') && host.endsWith(']') && isIPv6(host.slice(1, -1)))) return
          return false
        },
      },
    },
  }
}

export default defineConfig(({ mode }) => ({
  plugins: [
    react(),
    VitePWA({
      registerType: 'autoUpdate',
      includeAssets: ['favicon.svg', 'apple-touch-icon.png'],
      manifest: {
        name: 'MinDeck',
        short_name: 'MinDeck',
        description: 'Multi-device console for Claude / Codex',
        lang: 'zh-CN',
        display: 'standalone',
        display_override: ['window-controls-overlay'],
        background_color: '#111214',
        theme_color: '#141518',
        icons: [
          { src: 'icon-192.png', sizes: '192x192', type: 'image/png', purpose: 'any maskable' },
          { src: 'icon-512.png', sizes: '512x512', type: 'image/png', purpose: 'any maskable' },
        ],
      },
      workbox: {
        // 只预缓存静态壳；API / WS / 附件永远回源，会话数据以 Hub 的事件流为准
        navigateFallbackDenylist: [/^\/api\//, /^\/ws/],
        globPatterns: ['**/*.{js,css,html,svg,png,woff2}'],
      },
    }),
  ],
  server: serverOptions(mode),
}))
