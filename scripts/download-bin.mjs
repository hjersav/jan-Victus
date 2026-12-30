// Downloads Linux x86_64 bundled binaries (bun, uv, optional sqlite-vec.so)
// for HP Victus 15-fa1xxx into src-tauri/resources/bin.
import https from 'https'
import fs, { copyFileSync, mkdirSync } from 'fs'
import path from 'path'
import unzipper from 'unzipper'
import * as tar from 'tar'

const BUN_PLATFORM = 'linux-x64'
const UV_PLATFORM = 'x86_64-unknown-linux-gnu'
const BIN_DIR = 'src-tauri/resources/bin'
const TEMP_DIR = 'scripts/dist'

function download(url, dest) {
  return new Promise((resolve, reject) => {
    console.log(`Downloading ${url} to ${dest}`)
    const file = fs.createWriteStream(dest)
    https
      .get(url, (response) => {
        if (
          response.statusCode >= 300 &&
          response.statusCode < 400 &&
          response.headers.location
        ) {
          file.close()
          fs.unlink(dest, () => {})
          download(response.headers.location, dest).then(resolve, reject)
          return
        }
        if (response.statusCode !== 200) {
          file.close()
          fs.unlink(dest, () => {})
          reject(new Error(`Failed to get '${url}' (${response.statusCode})`))
          return
        }
        response.pipe(file)
        file.on('finish', () => file.close(resolve))
      })
      .on('error', (err) => {
        fs.unlink(dest, () => reject(err))
      })
  })
}

async function decompress(filePath, targetDir) {
  console.log(`Decompressing ${filePath} to ${targetDir}`)
  if (filePath.endsWith('.zip')) {
    await fs
      .createReadStream(filePath)
      .pipe(unzipper.Extract({ path: targetDir }))
      .promise()
  } else if (filePath.endsWith('.tar.gz')) {
    await tar.x({ file: filePath, cwd: targetDir })
  } else {
    throw new Error(`Unsupported archive format: ${filePath}`)
  }
}

function getJson(url) {
  return new Promise((resolve, reject) => {
    const opts = new URL(url)
    opts.headers = {
      'User-Agent': 'jan-victus',
      Accept: 'application/vnd.github+json',
    }
    https
      .get(opts, (res) => {
        if (
          res.statusCode &&
          res.statusCode >= 300 &&
          res.statusCode < 400 &&
          res.headers.location
        ) {
          resolve(getJson(res.headers.location))
          return
        }
        if (res.statusCode !== 200) {
          reject(new Error(`GET ${url} failed with status ${res.statusCode}`))
          return
        }
        let data = ''
        res.on('data', (chunk) => (data += chunk))
        res.on('end', () => {
          try {
            resolve(JSON.parse(data))
          } catch (e) {
            reject(e)
          }
        })
      })
      .on('error', reject)
  })
}

async function fetchSqliteVecUrl() {
  try {
    const rel = await getJson(
      'https://api.github.com/repos/asg017/sqlite-vec/releases/latest'
    )
    const assets = (rel.assets || [])
      .filter((a) => a && a.browser_download_url && a.name)
      .map((a) => ({ name: a.name.toLowerCase(), url: a.browser_download_url }))
      .filter(
        (c) =>
          c.name.includes('linux') &&
          !c.name.includes('arm64') &&
          !c.name.includes('aarch64') &&
          (c.name.endsWith('.tar.gz') || c.name.endsWith('.zip'))
      )
    const exact = assets.find(
      (c) =>
        c.name.includes('x86_64') ||
        c.name.includes('x64') ||
        c.name.includes('amd64')
    )
    return exact?.url ?? assets[0]?.url ?? null
  } catch (e) {
    console.log('Failed to query sqlite-vec latest release:', e.message)
    return null
  }
}

async function main() {
  if (process.env.SKIP_BINARIES) {
    console.log('Skipping binaries download.')
    return
  }

  mkdirSync(TEMP_DIR, { recursive: true })
  mkdirSync(BIN_DIR, { recursive: true })

  // 1. Bun (Linux x86_64)
  const bunArchive = path.join(TEMP_DIR, `bun-${BUN_PLATFORM}.zip`)
  const bunUrl = `https://github.com/oven-sh/bun/releases/latest/download/bun-${BUN_PLATFORM}.zip`
  if (!fs.existsSync(bunArchive)) {
    await download(bunUrl, bunArchive)
    await decompress(bunArchive, TEMP_DIR)
  }
  const bunSrc = path.join(TEMP_DIR, `bun-${BUN_PLATFORM}`, 'bun')
  const bunDest = path.join(BIN_DIR, 'bun')
  copyFileSync(bunSrc, bunDest)
  fs.chmodSync(bunDest, 0o755)
  copyFileSync(bunDest, path.join(BIN_DIR, `bun-${UV_PLATFORM}`))
  fs.chmodSync(path.join(BIN_DIR, `bun-${UV_PLATFORM}`), 0o755)
  console.log('Bun (linux-x64) ready.')

  // 2. uv (Linux x86_64)
  const uvArchive = path.join(TEMP_DIR, `uv-${UV_PLATFORM}.tar.gz`)
  const uvUrl = `https://github.com/astral-sh/uv/releases/latest/download/uv-${UV_PLATFORM}.tar.gz`
  if (!fs.existsSync(uvArchive)) {
    await download(uvUrl, uvArchive)
    await decompress(uvArchive, TEMP_DIR)
  }
  const uvSrc = path.join(TEMP_DIR, `uv-${UV_PLATFORM}`, 'uv')
  const uvDest = path.join(BIN_DIR, 'uv')
  copyFileSync(uvSrc, uvDest)
  fs.chmodSync(uvDest, 0o755)
  copyFileSync(uvDest, path.join(BIN_DIR, `uv-${UV_PLATFORM}`))
  fs.chmodSync(path.join(BIN_DIR, `uv-${UV_PLATFORM}`), 0o755)
  console.log('uv (x86_64-unknown-linux-gnu) ready.')

  // 3. sqlite-vec.so (optional ANN acceleration)
  const sqlvecDest = path.join(BIN_DIR, 'sqlite-vec.so')
  if (fs.existsSync(sqlvecDest)) {
    console.log(`sqlite-vec already present at ${sqlvecDest}`)
    return
  }
  try {
    const sqlvecUrl =
      (await fetchSqliteVecUrl()) ||
      process.env.SQLVEC_URL ||
      process.env.JAN_SQLITE_VEC_URL
    if (!sqlvecUrl) {
      console.log('Could not determine sqlite-vec URL; skipping (linear fallback enabled).')
      return
    }
    const ext = sqlvecUrl.endsWith('.zip') ? '.zip' : '.tar.gz'
    const archivePath = path.join(TEMP_DIR, `sqlite-vec-linux-x86_64${ext}`)
    await download(sqlvecUrl, archivePath)
    await decompress(archivePath, TEMP_DIR)
    const found = []
    const walk = (dir) => {
      for (const entry of fs.readdirSync(dir)) {
        const full = path.join(dir, entry)
        const stat = fs.statSync(full)
        if (stat.isDirectory()) walk(full)
        else if (full.endsWith('.so')) found.push(full)
      }
    }
    walk(TEMP_DIR)
    if (found.length > 0 && fs.statSync(found[0]).isFile()) {
      copyFileSync(found[0], sqlvecDest)
      console.log(`sqlite-vec installed at ${sqlvecDest}`)
    }
  } catch (err) {
    console.log('sqlite-vec download failed (non-fatal):', err.message)
  }

  console.log('Linux x86_64 binary downloads completed.')
}

main().catch((err) => {
  console.error('Error:', err)
  process.exit(1)
})
