// Creates stub resources so compile-only checks succeed before the engine
// worker, bun, uv, icons, and web-app dist are built.
// Specialized for Linux x86_64 (HP Victus 15-fa1xxx).
import { execFileSync } from 'node:child_process'
import {
  copyFileSync,
  existsSync,
  mkdirSync,
  readdirSync,
  writeFileSync,
} from 'node:fs'
import { join } from 'node:path'
import { fileURLToPath } from 'node:url'

const repoRoot = fileURLToPath(new URL('..', import.meta.url))
const path = (...parts) => join(repoRoot, ...parts)

function touch(target) {
  if (!existsSync(target)) writeFileSync(target, '')
}

const triple = execFileSync('rustc', ['-vV'], { encoding: 'utf8' })
  .split('\n')
  .find((line) => line.startsWith('host:'))
  .slice('host:'.length)
  .trim()

for (const dir of [
  'src-tauri/resources/bin',
  'src-tauri/icons',
  'src-tauri/icons-macos',
  'src-tauri/icons-windows',
  'web-app/dist',
]) {
  mkdirSync(path(dir), { recursive: true })
}

touch(path('src-tauri/resources/LICENSE'))
touch(path('web-app/dist/index.html'))

const lib = 'libggml-base.so'

for (const bin of ['uv', 'bun']) {
  touch(path('src-tauri/resources/bin', `${bin}-${triple}`))
}

touch(path('src-tauri/resources/bin', 'jan-llama-worker'))

const haveRuntime = readdirSync(path('src-tauri/resources/bin')).some((name) => {
  const ggml = name.indexOf('ggml')
  return ggml !== -1 && name.indexOf('.so', ggml) !== -1
})
if (!haveRuntime) touch(path('src-tauri/resources/bin', lib))

// Icons are gitignored; generate_context!() requires them at compile time.
for (const icon of ['32x32.png', '128x128.png', '128x128@2x.png']) {
  const target = path('src-tauri/icons', icon)
  if (!existsSync(target)) copyFileSync(path('src-tauri/icons/icon.png'), target)
}
