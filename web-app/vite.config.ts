import { defineConfig, loadEnv } from 'vite'
import react from '@vitejs/plugin-react'
import tailwindcss from '@tailwindcss/vite'
import path from 'path'
import { TanStackRouterVite } from '@tanstack/router-plugin/vite'
import { nodePolyfills } from 'vite-plugin-node-polyfills'
import packageJson from './package.json'

const host = process.env.TAURI_DEV_HOST

// https://vite.dev/config/
export default defineConfig(({ mode }) => {
  const env = loadEnv(mode, process.cwd(), '')
  const localOnly =
    process.env.VITE_LOCAL_ONLY === 'true' || env.VITE_LOCAL_ONLY === 'true'
  const emptyAiSdkStub = path.resolve(
    __dirname,
    './src/lib/empty-ai-sdk-stub.ts'
  )

  return {
    plugins: [
      TanStackRouterVite({
        target: 'react',
        autoCodeSplitting: true,
        routeFileIgnorePattern: '.((test).ts)|test-page',
      }),
      react(),
      tailwindcss(),
      nodePolyfills({
        include: ['path'],
      }),
    ],
    resolve: {
      alias: {
        '@': path.resolve(__dirname, './src'),
        '@janhq/assistant-extension': path.resolve(
          __dirname,
          '../extensions/assistant-extension/dist/index.js'
        ),
        '@janhq/download-extension': path.resolve(
          __dirname,
          '../extensions/download-extension/dist/index.js'
        ),
        '@janhq/llamacpp-extension': path.resolve(
          __dirname,
          '../extensions/llamacpp-extension/dist/index.js'
        ),
        '@janhq/rag-extension': path.resolve(
          __dirname,
          '../extensions/rag-extension/dist/index.js'
        ),
        '@janhq/vector-db-extension': path.resolve(
          __dirname,
          '../extensions/vector-db-extension/dist/index.js'
        ),
        // In Mode 1 (local-only), alias every cloud AI SDK to an empty stub so
        // zero cloud provider bytes enter the production bundle.
        ...(localOnly
          ? {
              '@ai-sdk/anthropic': emptyAiSdkStub,
              '@ai-sdk/google': emptyAiSdkStub,
              '@ai-sdk/mistral': emptyAiSdkStub,
              '@ai-sdk/openai': emptyAiSdkStub,
              '@ai-sdk/xai': emptyAiSdkStub,
            }
          : {}),
      },
    },
    optimizeDeps: {
      exclude: [
        '@janhq/assistant-extension',
        '@janhq/download-extension',
        '@janhq/llamacpp-extension',
        '@janhq/rag-extension',
        '@janhq/vector-db-extension',
      ],
    },
    build: {
      rollupOptions: {
        output: {
          manualChunks(id) {
            if (id.includes('node_modules/shiki') || id.includes('node_modules/@shikijs')) {
              return 'vendor-shiki'
            }
            if (id.includes('node_modules/katex') || id.includes('node_modules/rehype-katex')) {
              return 'vendor-katex'
            }
            if (id.includes('node_modules/mermaid') || id.includes('node_modules/@streamdown/mermaid')) {
              return 'vendor-mermaid'
            }
            if (id.includes('node_modules/emoji-picker-react')) {
              return 'vendor-emoji-picker'
            }
          },
        },
      },
    },
    define: {
      IS_TAURI: JSON.stringify(process.env.IS_TAURI),
      IS_DEV: JSON.stringify(process.env.IS_DEV),
      IS_WEB_APP: JSON.stringify(false),
      IS_MACOS: JSON.stringify(false),
      IS_WINDOWS: JSON.stringify(false),
      IS_LINUX: JSON.stringify(true),
      IS_IOS: JSON.stringify(false),
      IS_ANDROID: JSON.stringify(false),
      IS_VICTUS: JSON.stringify(true),
      LOCAL_ONLY: JSON.stringify(localOnly),
      PLATFORM: JSON.stringify('linux'),
      VERSION: JSON.stringify(packageJson.version),
      MODEL_CATALOG_URL: JSON.stringify(
        'https://raw.githubusercontent.com/janhq/model-catalog/main/model_catalog_v2.json'
      ),
      LATEST_JAN_MODEL_URL: JSON.stringify(
        'https://raw.githubusercontent.com/janhq/model-catalog/main/latest_jan_model.json'
      ),
      AUTO_UPDATER_DISABLED: JSON.stringify(true),
      UPDATE_CHECK_INTERVAL_MS: JSON.stringify(60 * 60 * 1000),
    },
    clearScreen: false,
    server: {
      port: 1420,
      strictPort: true,
      host: host || false,
      hmr: host
        ? {
            protocol: 'ws',
            host,
            port: 1421,
          }
        : undefined,
      watch: {
        ignored: ['**/src-tauri/**'],
        usePolling: true,
      },
    },
  }
})
