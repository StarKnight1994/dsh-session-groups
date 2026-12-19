// dsh-session-groups · 备份/恢复（Host 侧）
// 用系统自带 tar（Windows 为 bsdtar）把 DSH 的会话清单相关数据打成 tar.gz：
//   quick：workspace.json + session_projcache + session-groups（含 agents/配置）+ schedule.json
//   full ：quick + sessions（全部会话原始日志，体积大）
// 备份落 <DSH_HOME>/storages/session-groups/backups/，恢复前自动再做一份 quick 兜底。
// 不修改 DSH 自身代码，只打包/还原数据文件。

import fs from 'node:fs'
import os from 'node:os'
import path from 'node:path'
import { execFileSync } from 'node:child_process'

const KEEP = { quick: 6, full: 2 }

function stampOf(date = new Date()) {
  const p = (n, w = 2) => String(n).padStart(w, '0')
  return `${date.getFullYear()}${p(date.getMonth() + 1)}${p(date.getDate())}-${p(date.getHours())}${p(date.getMinutes())}${p(date.getSeconds())}`
}

export function createBackupStore(options = {}) {
  const home =
    options.home || process.env.DSH_HOME || process.env.DSH_CONFIG_DIR || path.join(os.homedir(), '.dsh')
  const base = options.root || path.join(home, 'storages', 'session-groups')
  const backupDir = path.join(base, 'backups')

  const QUICK_PATHS = [
    'storages/workspace.json',
    'storages/session_projcache',
    'storages/session-groups',
    'storages/schedule.json',
  ]
  const FULL_PATHS = ['sessions', ...QUICK_PATHS]

  function ensureDir() {
    fs.mkdirSync(backupDir, { recursive: true })
  }

  function runTar(args) {
    // 统一用 bsdtar 的 GNU 风格参数；Windows 上也能直接跑（PATH 里有 tar.exe）。
    return execFileSync('tar', args, { cwd: home, windowsHide: true, maxBuffer: 16 * 1024 * 1024 })
  }

  function parseName(file) {
    const m = /^backup-(\d{8}-\d{6})-(quick|full)(?:-[a-z0-9]+)?\.tar\.gz$/.exec(file)
    return m ? { at: m[1], kind: m[2] } : null
  }

  function list() {
    let names = []
    try {
      names = fs.readdirSync(backupDir)
    } catch {
      return []
    }
    const out = []
    for (const name of names) {
      if (!/\.tar\.gz$/.test(name)) continue
      const parsed = parseName(name)
      if (!parsed) continue
      const full = path.join(backupDir, name)
      let st = null
      try {
        st = fs.statSync(full)
      } catch {
        continue
      }
      let meta = null
      try {
        meta = JSON.parse(fs.readFileSync(`${full}.json`, 'utf8'))
      } catch {
        meta = null
      }
      out.push({
        file: name,
        kind: (meta && meta.kind) || parsed.kind,
        at: (meta && meta.at) || parsed.at,
        note: (meta && meta.note) || '',
        bytes: st.size,
        mtime: st.mtimeMs,
      })
    }
    out.sort((a, b) => b.mtime - a.mtime)
    return out
  }

  function prune(kind) {
    const keep = KEEP[kind] ?? 3
    const list_ = list().filter((b) => b.kind === kind)
    for (const b of list_.slice(keep)) {
      for (const f of [b.file, `${b.file}.json`]) {
        try {
          fs.unlinkSync(path.join(backupDir, f))
        } catch {
          /* ignore */
        }
      }
    }
  }

  function createBackup(opts = {}) {
    const kind = opts.kind === 'full' ? 'full' : 'quick'
    const note = String(opts.note || '').trim().slice(0, 200)
    ensureDir()
    const stamp = stampOf()
    const file = `backup-${stamp}-${kind}.tar.gz`
    const out = path.join(backupDir, file)
    const paths = (kind === 'full' ? FULL_PATHS : QUICK_PATHS).filter((p) => fs.existsSync(path.join(home, p)))
    if (!paths.length) {
      throw new Error(`没有可备份的 DSH 数据：HOME 里找不到 ${QUICK_PATHS.join(' / ')}（请确认 DSH_HOME 是否正确）`)
    }
    const args = ['-czf', out, '--exclude=storages/session-groups/backups', '-C', home, ...paths]
    runTar(args)
    const st = fs.statSync(out)
    const meta = { kind, at: stamp, note, bytes: st.size, createdAt: Date.now() }
    fs.writeFileSync(`${out}.json`, JSON.stringify(meta), 'utf8')
    prune(kind)
    return { file, ...meta }
  }

  function restoreBackup(file, opts = {}) {
    const name = String(file || '').trim()
    if (!/^backup-[\w.-]+\.tar\.gz$/.test(name)) return { ok: false, error: '备份文件名不合法' }
    const full = path.join(backupDir, name)
    if (!fs.existsSync(full)) return { ok: false, error: '备份文件不存在' }
    const parsed = parseName(name)
    let safety = null
    if (opts.safety !== false) {
      try {
        safety = createBackup({ kind: 'quick', note: `恢复 ${name} 前的自动兜底` })
      } catch (error) {
        return { ok: false, error: `兜底备份失败：${String(error && error.message ? error.message : error)}` }
      }
    }
    // 先解到临时目录确认 tar 可读，再覆盖还原，避免半途失败把数据弄坏。
    const tmp = path.join(backupDir, `.restore-${Date.now()}`)
    fs.mkdirSync(tmp, { recursive: true })
    try {
      runTar(['-xzf', full, '-C', tmp])
      // 用解出来的内容覆盖回 DSH_HOME；不删除 DSH_HOME 里多出来的文件（更安全）。
      for (const entry of fs.readdirSync(tmp)) {
        const src = path.join(tmp, entry)
        const dst = path.join(home, entry)
        fs.mkdirSync(dst, { recursive: true })
        fs.cpSync(src, dst, { recursive: true, force: true })
      }
      fs.rmSync(tmp, { recursive: true, force: true })
    } catch (error) {
      try {
        fs.rmSync(tmp, { recursive: true, force: true })
      } catch {
        /* ignore */
      }
      return { ok: false, error: String(error && error.message ? error.message : error) }
    }
    return {
      ok: true,
      restored: name,
      kind: parsed ? parsed.kind : 'unknown',
      safetyBackup: safety ? safety.file : null,
      restartHint: '恢复已覆盖 workspace.json / 会话投影缓存 / 分组与 Agent 数据（full 还含 sessions）。刷新页面或重启 DSH 后生效。',
    }
  }

  function diskInfo() {
    try {
      const st = fs.statfsSync(home)
      return { freeBytes: Number(st.bavail) * Number(st.bsize), totalBytes: Number(st.blocks) * Number(st.bsize) }
    } catch {
      return null
    }
  }

  return { mode: 'tar', backupDir, home, list, createBackup, restoreBackup, diskInfo }
}
