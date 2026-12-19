// dsh-session-groups · Host 侧
// 职责：在 DSH Web 服务同源注册 /session-groups-api/*，给「会话分组」页面提供会话清单。
// 数据源（全部只读，不改动任何 DSH 文件）：
//   ① <DSH_HOME>/storages/workspace.json        工作区 → sessionIds、归档/置顶集合
//   ② <DSH_HOME>/storages/session_projcache/sessions/<id>.json
//      每个会话的投影缓存：title / cwd / lastPromptAt / turns / goal / subagent label
// 说明：会话清单只读（不改动任何 DSH 文件）；分组配置在客户端编辑，但会镜像一份到
//   <DSH_HOME>/storages/session-groups/config.json —— 因为浏览器 localStorage 按 origin
//   （含端口）隔离，而 DSH Web 端口每次启动会变，只存 localStorage 会「换个端口分组就没了」。

import { mkdir, readdir, readFile, stat, writeFile } from 'node:fs/promises'
import { execFile } from 'node:child_process'
import os from 'node:os'
import path from 'node:path'
import { createAgentStore } from './agent-store.js'
import { createBackupStore } from './backup.js'
import {
  DEFAULT_WORKSPACE_ROOT,
  LOCAL,
  PIPELINES,
  pipelineById,
  pipelineCatalog,
  normalizePipelineId,
  pipelineIdForGroupName,
  foreignPipelineForPath,
  foreignPipelineForCommand,
  toolTargets,
} from './pipelines.js'

export const name = 'dsh-session-groups'
export const inject = ['webServer', 'systemPrompt', 'tools']

const DSH_HOME =
  process.env.DSH_HOME || process.env.DSH_CONFIG_DIR || path.join(os.homedir(), '.dsh')
const STORAGES = path.join(DSH_HOME, 'storages')
const WORKSPACE_FILE = path.join(STORAGES, 'workspace.json')
const PROJ_DIR = path.join(STORAGES, 'session_projcache', 'sessions')

const TITLE_LIMIT = 300
const GOAL_LIMIT = 200

// 分组配置的「稳定真源」。
// 为什么需要它：DSH Web 的端口每次启动都可能变（13735 → 10173 …），而浏览器的 localStorage
// 是按 origin（协议+主机+端口）隔离的 —— 端口一变，用户在上一个 origin 里攒的分组就全看不见了。
// 所以把配置同时落到 DSH_HOME 下的固定路径（与端口无关），浏览器侧 localStorage 只当快速缓存：
//   启动时 localStorage 为空、Host 有 -> 用 Host 的；两边都有 -> 取 updatedAt 更新的那份。
const GROUPS_DIR = path.join(DSH_HOME, 'storages', 'session-groups')
const GROUPS_FILE = path.join(GROUPS_DIR, 'config.json')
const GROUPS_BACKUP = path.join(GROUPS_DIR, 'config.backup.json')
const STATE_LIMIT = 4 * 1024 * 1024

// 微信通道工作区：该目录（及其子目录）里的未绑定会话默认由「默认 Agent」接管（名字见 local.json）。
// 目的：手机端 /new 新建的会话没有手动 bind 也能带上角色（SOUL/MEMORY）并能用微信回传文件。
// 只作用在未绑定会话上：显式 bind 仍然优先，其他工作区不受影响。
const WECHAT_WORKSPACE_ROOT =
  (process.env.DSH_WECHAT_WORKSPACE || LOCAL.wechatWorkspaceRoot || path.join(DSH_HOME, 'im')).trim()
const WECHAT_DEFAULT_AGENT_NAME =
  (process.env.DSH_WECHAT_DEFAULT_AGENT || LOCAL.wechatDefaultAgentName || 'WeChat Assistant').trim()

// 多 Agent 框架：角色（SOUL.md / MEMORY.md / 绑定 / 收件箱）与备份都落在 GROUPS_DIR 下；
// 不修改 DSH 自身代码，只读写 DSH_HOME 里的数据文件。
const agents = createAgentStore({ home: DSH_HOME, root: GROUPS_DIR })
const backups = createBackupStore({ home: DSH_HOME, root: GROUPS_DIR })
let backupBusy = false

// 自定义集成备份（可选）：调用本机 local.json / 环境变量指定的外部备份脚本，
// 备份 profile 配置、link: 插件源码、被补丁官方包的 .bak+live 文件、home 数据。独立于 profile，DSH 起不来时也能用。
const CUSTOM_BACKUP_CLI =
  process.env.DSH_CUSTOM_BACKUP_CLI ||
  LOCAL.customBackupCli ||
  path.join(os.homedir(), 'dsh-custom-backup', 'dsh-backup.mjs')
const CUSTOM_BACKUP_DIR =
  process.env.DSH_BACKUP_DIR || LOCAL.customBackupDir || path.join(os.homedir(), 'dsh-backups')
function runCustomBackup(args, timeoutMs = 180000) {
  return new Promise((resolve, reject) => {
    execFile(
      process.execPath,
      [CUSTOM_BACKUP_CLI, ...args, '--out', CUSTOM_BACKUP_DIR, '--json'],
      {
        env: { ...process.env, DSH_HOME, DSH_BACKUP_DIR: CUSTOM_BACKUP_DIR, DSH_BACKUP_PROFILE: process.env.DSH_BACKUP_PROFILE || 'desktop' },
        encoding: 'utf8',
        timeout: timeoutMs,
        maxBuffer: 32 * 1024 * 1024,
        windowsHide: true,
      },
      (err, stdout, stderr) => {
        let parsed = null
        try { parsed = JSON.parse(String(stdout || '').trim()) } catch {}
        if (!err && parsed !== null) return resolve(parsed)
        if (parsed && typeof parsed === 'object' && !Array.isArray(parsed)) return resolve({ ...parsed, _code: err && typeof err.code === 'number' ? err.code : 1 })
        reject(new Error(String(stderr || stdout || (err && err.message) || err || '备份命令失败').trim().slice(0, 2000)))
      },
    )
  })
}
function validCustomBackupName(name) {
  const s = String(name || '')
  if (!/^dsh-custom-[\w.-]+\.tar\.gz$/.test(s)) throw new Error('备份文件名不合法')
  return s
}

// DSH webServer 的 handler 是 node:http 风格 (req, res)，必须自己写回响应。
const JSON_HEADERS = {
  'content-type': 'application/json; charset=utf-8',
  'cache-control': 'no-store',
  'access-control-allow-origin': '*',
  'access-control-allow-methods': 'GET, POST, PUT, OPTIONS',
  'access-control-allow-headers': 'content-type',
}

function sendJson(res, status, data) {
  const body = JSON.stringify(data)
  res.writeHead(status, { ...JSON_HEADERS, 'content-length': Buffer.byteLength(body) })
  res.end(body)
}

async function readJson(file, fallback) {
  try {
    return JSON.parse(await readFile(file, 'utf8'))
  } catch {
    return fallback
  }
}

function text(value, limit) {
  if (value == null) return ''
  let s = String(value).replace(/\s+/g, ' ').trim()
  if (limit && s.length > limit) s = s.slice(0, limit) + '…'
  return s
}

function num(value) {
  const n = Number(value)
  return Number.isFinite(n) ? n : null
}

// ------------------------------- workspace.json -------------------------------

async function loadWorkspaces() {
  const doc = await readJson(WORKSPACE_FILE, null)
  if (!doc || !doc.tables) {
    return { workspaces: [], archived: new Set(), pinned: new Set(), error: 'workspace.json 缺失或格式不符' }
  }
  const raw = doc.tables.workspaces
  // tables.workspaces 是以 workspaceId 为键的对象（条目本身不带 id 字段），也兼容数组形式。
  const list = Array.isArray(raw)
    ? raw.map((w) => [text(w && w.id, 80), w])
    : raw && typeof raw === 'object'
      ? Object.entries(raw)
      : []
  const workspaces = []
  const seen = new Set()
  for (const [rowKey, w] of list) {
    if (!w || typeof w !== 'object') continue
    const id = text(w.id, 80) || text(rowKey, 80)
    const p = text(w.path, 500)
    if (!id && !p) continue
    const sessionIds = Array.isArray(w.sessionIds) ? w.sessionIds.map((x) => text(x, 80)).filter(Boolean) : []
    const key = (id || p).toLowerCase()
    if (seen.has(key)) continue
    seen.add(key)
    workspaces.push({
      id,
      title: text(w.title, 200) || path.basename(p || '') || id,
      path: p,
      sessionIds,
      createdAt: num(w.createdAt),
      updatedAt: num(w.updatedAt),
    })
  }
  const global = doc.global && typeof doc.global === 'object' ? doc.global : {}
  const archived = new Set(
    (Array.isArray(global.archivedSessionIds) ? global.archivedSessionIds : []).map((x) => text(x, 80)),
  )
  const pinned = new Set(
    (Array.isArray(global.pinnedSessionIds) ? global.pinnedSessionIds : []).map((x) => text(x, 80)),
  )
  return { workspaces, archived, pinned, error: null }
}

// ------------------------------ projection cache ------------------------------

function pickSession(id, doc) {
  const record = doc && doc.record && typeof doc.record === 'object' ? doc.record : {}
  const rows = record.rows && typeof record.rows === 'object' ? record.rows : {}
  const identity = record.identity && typeof record.identity === 'object' ? record.identity : {}
  const val = (row) => {
    const r = rows[row]
    return r && typeof r === 'object' && 'val' in r ? r.val : undefined
  }

  const titleInput = val('titleInput')
  const title = text(val('title'), TITLE_LIMIT) || text(titleInput && titleInput.first && titleInput.first.text, TITLE_LIMIT)
  const sessionListMeta = val('sessionListMetadata')
  const timeContext = val('timeContext')
  const sessionStats = val('sessionStats')
  const goal = val('goal')
  const subagent = val('subagent')
  const agentTeam = val('agentTeam')
  const userQuestions = val('userQuestions')

  const questions = userQuestions && userQuestions.questions && Array.isArray(userQuestions.questions.active)
    ? userQuestions.questions.active
    : []

  return {
    id,
    title: title || '(未命名会话)',
    cwd: text(identity.cwd, 500),
    createdAt: num(identity.createdAt),
    updatedAt:
      num(sessionListMeta && sessionListMeta.lastPromptAt) ||
      num(timeContext && timeContext.lastMessageTime) ||
      num(identity.createdAt),
    turns: num(sessionStats && sessionStats.turns),
    goal: text(goal && goal.current && goal.current.objective, GOAL_LIMIT),
    subagentLabel: text(subagent && subagent.identity && subagent.identity.label, 120),
    teamId: text(agentTeam && agentTeam.id, 80),
    // 运行中：会话有一个正在执行的 step（turn 未收尾）
    running: Boolean(sessionStats && sessionStats.openStep),
    // 等待回答：用户问题仍处于 active
    waitingAnswer: questions.length > 0,
    // 分叉（fork）：DSH 的普通 fork 不写 parentSessionId，只在身份里留 isSeeded 与继承事件数。
    // 客户端据此 + 标题里的「(N)」后缀推断血缘，把分叉和母会话归到同一组。
    seeded: identity.isSeeded === true,
    inherited: num(identity.inheritedEventCount),
  }
}

let cache = { at: 0, dirMtime: 0, sessions: new Map() }

async function loadSessions(force) {
  let entries = []
  let dirMtime = 0
  try {
    const st = await stat(PROJ_DIR)
    dirMtime = st.mtimeMs
    entries = await readdir(PROJ_DIR)
  } catch {
    return { sessions: [], missing: true }
  }

  const fresh = !force && cache.at && cache.dirMtime === dirMtime && Date.now() - cache.at < 15000
  if (fresh) return { sessions: [...cache.sessions.values()], missing: false }

  const sessions = new Map()
  const files = entries.filter((f) => f.toLowerCase().endsWith('.json'))
  // 并发读，切片避免一次性打开过多句柄
  for (let i = 0; i < files.length; i += 64) {
    const slice = files.slice(i, i + 64)
    const docs = await Promise.all(slice.map((f) => readJson(path.join(PROJ_DIR, f), null)))
    for (let j = 0; j < slice.length; j++) {
      const doc = docs[j]
      if (!doc) continue
      const id = slice[j].replace(/\.json$/i, '')
      try {
        sessions.set(id, pickSession(id, doc))
      } catch {
        /* 单条坏了不影响整批 */
      }
    }
  }

  cache = { at: Date.now(), dirMtime, sessions }
  return { sessions: [...sessions.values()], missing: false }
}

// ---------------------------------- aggregate ---------------------------------

async function buildSessions(force) {
  const [{ workspaces, archived, pinned, error }, loaded] = await Promise.all([
    loadWorkspaces(),
    loadSessions(force),
  ])

  const byId = new Map()
  for (const s of loaded.sessions) byId.set(s.id, s)

  const knownWorkspace = new Map()
  for (const w of workspaces) {
    for (const sid of w.sessionIds) knownWorkspace.set(sid, w.id)
  }

  const sessions = []
  const pushed = new Set()
  for (const w of workspaces) {
    for (const sid of w.sessionIds) {
      if (pushed.has(sid)) continue
      pushed.add(sid)
      const base = byId.get(sid)
      sessions.push({
        id: sid,
        title: (base && base.title) || '(空会话)',
        cwd: (base && base.cwd) || w.path,
        workspaceId: w.id,
        workspaceTitle: w.title,
        createdAt: base ? base.createdAt : null,
        updatedAt: base ? base.updatedAt : w.updatedAt,
        turns: base ? base.turns : null,
        goal: base ? base.goal : '',
        subagentLabel: base ? base.subagentLabel : '',
        archived: archived.has(sid),
        pinned: pinned.has(sid),
        indexed: Boolean(base),
        running: Boolean(base && base.running),
        waitingAnswer: Boolean(base && base.waitingAnswer),
        seeded: Boolean(base && base.seeded),
        inherited: (base && base.inherited) || 0,
      })
    }
  }

  // 缓存里存在但不在任何工作区清单里的会话（异常/被移出），单独补上
  for (const s of loaded.sessions) {
    if (knownWorkspace.has(s.id)) continue
    sessions.push({
      id: s.id,
      title: s.title,
      cwd: s.cwd,
      workspaceId: '',
      workspaceTitle: '',
      createdAt: s.createdAt,
      updatedAt: s.updatedAt,
      turns: s.turns,
      goal: s.goal,
      subagentLabel: s.subagentLabel,
      archived: archived.has(s.id),
      pinned: pinned.has(s.id),
      indexed: true,
      running: Boolean(s.running),
      waitingAnswer: Boolean(s.waitingAnswer),
      seeded: Boolean(s.seeded),
      inherited: s.inherited || 0,
    })
  }

  const withCounts = workspaces.map((w) => ({
    id: w.id,
    title: w.title,
    path: w.path,
    count: sessions.filter((s) => s.workspaceId === w.id).length,
  }))

  return {
    ok: true,
    version: '0.1.0',
    generatedAt: Date.now(),
    dshHome: DSH_HOME,
    warning: error || (loaded.missing ? `会话投影缓存目录不存在：${PROJ_DIR}` : null),
    counts: {
      sessions: sessions.length,
      grouped: sessions.filter((s) => s.indexed).length,
      archived: sessions.filter((s) => s.archived).length,
    },
    workspaces: withCounts,
    sessions,
  }
}

// --------------------------------- live status --------------------------------// 运行态只能从投影缓存里现读（openStep / active userQuestions），缓存 4s 防止轮询打爆磁盘。
let liveCache = { at: 0, sessions: null }

async function buildLiveStatus(force) {
  if (!force && liveCache.sessions && Date.now() - liveCache.at < 4000) return liveCache.sessions

  let entries = []
  try {
    entries = await readdir(PROJ_DIR)
  } catch {
    return { ok: true, at: Date.now(), sessions: {} }
  }

  const out = {}
  const files = entries.filter((f) => f.toLowerCase().endsWith('.json'))
  for (let i = 0; i < files.length; i += 64) {
    const slice = files.slice(i, i + 64)
    const docs = await Promise.all(slice.map((f) => readJson(path.join(PROJ_DIR, f), null)))
    for (let j = 0; j < slice.length; j++) {
      const doc = docs[j]
      if (!doc) continue
      const id = slice[j].replace(/\.json$/i, '')
      try {
        const s = pickSession(id, doc)
        if (!s.running && !s.waitingAnswer) continue
        out[id] = {
          running: s.running,
          waitingAnswer: s.waitingAnswer,
          pendingInteraction: s.waitingAnswer ? 'question' : null,
          completed: false,
          runningSubagents: 0,
        }
      } catch {
        /* 单条坏了不影响整批 */
      }
    }
  }

  const payload = { ok: true, at: Date.now(), sessions: out }
  liveCache = { at: Date.now(), sessions: payload }
  return payload
}

// 诊断：看 Host 侧到底能拿到哪些服务（用来判断能否直接读官方会话状态）
let hostCtx = null

function probeServices() {
  const names = ['sessions', 'session', 'workspaceView', 'layouts', 'schedule', 'slots', 'remote', 'storage', 'workspace']
  const out = {}
  for (const name of names) {
    let ok = false
    try {
      ok = Boolean(hostCtx && typeof hostCtx.get === 'function' && hostCtx.get(name))
    } catch {
      ok = false
    }
    out[name] = ok
  }
  return out
}

function shapeOf(name) {
  try {
    const svc = hostCtx && typeof hostCtx.get === 'function' ? hostCtx.get(name) : null
    if (!svc) return null
    const keys = new Set()
    let cur = svc
    for (let depth = 0; depth < 3 && cur && cur !== Object.prototype; depth += 1) {
      for (const k of Object.getOwnPropertyNames(cur)) keys.add(k)
      cur = Object.getPrototypeOf(cur)
    }
    const out = {}
    for (const k of keys) {
      if (k === 'constructor') continue
      let t = 'unknown'
      try {
        t = typeof svc[k]
      } catch {
        t = 'unreadable'
      }
      out[k] = t
    }
    return out
  } catch (error) {
    return { error: String(error && error.message ? error.message : error) }
  }
}

// --------------------------- 分组配置（稳定真源） ---------------------------

async function readState() {
  const main = await readJson(GROUPS_FILE, null)
  if (main && typeof main === 'object' && main.config) return main
  const backup = await readJson(GROUPS_BACKUP, null)
  if (backup && typeof backup === 'object' && backup.config) return { ...backup, recoveredFromBackup: true }
  return null
}

async function writeState(config, updatedAt) {
  const payload = {
    ok: true,
    version: 1,
    updatedAt: Number.isFinite(updatedAt) ? updatedAt : Date.now(),
    config,
  }
  await mkdir(GROUPS_DIR, { recursive: true })
  // 先留一份旧文件做备份，再原子覆盖（写临时文件 + rename 由 writeFile 的顺序保证可接受）
  const prev = await readJson(GROUPS_FILE, null)
  if (prev) {
    try {
      await writeFile(GROUPS_BACKUP, JSON.stringify(prev), 'utf8')
    } catch {
      /* 备份失败不影响主流程 */
    }
  }
  await writeFile(GROUPS_FILE, JSON.stringify(payload), 'utf8')
  return payload
}

function readBody(req) {
  return new Promise((resolve, reject) => {
    const chunks = []
    let size = 0
    req.on('data', (chunk) => {
      size += chunk.length
      if (size > STATE_LIMIT) {
        reject(new Error('配置过大（上限 4MB）'))
        req.destroy()
        return
      }
      chunks.push(chunk)
    })
    req.on('end', () => resolve(Buffer.concat(chunks).toString('utf8')))
    req.on('error', reject)
  })
}

// --------------------------- Agent：会话 ←→ 角色 ---------------------------
// 一个 Agent = 一份可固化角色：SOUL.md（固化逻辑）+ MEMORY.md（跨会话长期记忆）。
// 会话绑定到 Agent 后：系统提示词注入该角色；未绑定的子会话沿 parentSession 继承绑定。
// 写入由 Agent 自己通过工具 agent_memory / agent_soul 完成，用户也可在面板里编辑。

function serviceOf(name) {
  try {
    return hostCtx && typeof hostCtx.get === 'function' ? hostCtx.get(name) || null : null
  } catch {
    return null
  }
}

function sessionById(sessionId) {
  const svc = serviceOf('sessions')
  if (!svc || typeof svc.get !== 'function') return null
  try {
    return svc.get(String(sessionId || '')) || null
  } catch {
    return null
  }
}

function parentSessionId(sessionId, hint) {
  const session = hint && hint.header ? hint : sessionById(sessionId)
  const parent = session && session.header ? session.header.parentSession : null
  return parent ? String(parent) : null
}

function sessionCwd(sessionId, hint) {
  const direct = hint && hint.header ? hint.header.cwd : hint && hint.cwd
  if (direct) return String(direct)
  const session = sessionById(sessionId)
  const cwd = session && session.header ? session.header.cwd : session && session.cwd
  return cwd ? String(cwd) : ''
}

function isUnderDir(cwd, root) {
  if (!cwd || !root) return false
  const norm = (p) => String(p).replace(/[\\/]+$/, '').toLowerCase()
  const c = norm(cwd)
  const r = norm(root)
  return c === r || c.startsWith(`${r}\\`) || c.startsWith(`${r}/`)
}

function workspaceDefaultAgent(sessionId, hint) {
  if (!isUnderDir(sessionCwd(sessionId, hint), WECHAT_WORKSPACE_ROOT)) return null
  const row = agents.list().find((a) => a.name === WECHAT_DEFAULT_AGENT_NAME)
  if (!row) return null
  // agents.list() 只带摘要字段（无 soul/memory）；提示词注入必须用完整记录。
  return agents.get(row.id) || row
}

function resolveAgentForSession(sessionId, hint) {
  const id = String(sessionId || '').trim()
  if (!id) return null
  const found = agents.agentForSession(id, (cur) => parentSessionId(cur, cur === id ? hint : null))
  if (found) {
    const agent = agents.get(found.agentId)
    if (agent) return { agent, via: found.via }
  }
      // 兜底：微信通道工作区里的未绑定会话 → 默认 Agent（名称由 local.json 的 wechatDefaultAgentName 配置）。
  const fallback = workspaceDefaultAgent(id, hint)
  return fallback ? { agent: fallback, via: 'workspace-default' } : null
}

// 未绑定会话的管线归属：看它（或它的父会话）落在哪个侧栏分组里，按分组名映射管线。
        // 这样「把 A 管线的 Agent 绑到一个 B 管线分组里的未绑定会话」也会被当成跨管线绑定点拦掉。
async function inferSessionPipeline(sessionId, depth = 0) {
  const id = String(sessionId || '').trim()
  if (!id || depth > 8) return ''
  try {
    const state = await readState()
    const groups = state && state.config && Array.isArray(state.config.groups) ? state.config.groups : []
    const hit = (g) => {
      if (!g || typeof g !== 'object') return ''
      const ids = Array.isArray(g.sessionIds) ? g.sessionIds.map((x) => String(x)) : []
      if (ids.includes(id)) return pipelineIdForGroupName(g.name)
      for (const child of Array.isArray(g.children) ? g.children : []) {
        const r = hit(child)
        if (r) return r
      }
      return ''
    }
    for (const g of groups) {
      const r = hit(g)
      if (r) return r
    }
  } catch {
    /* 推断失败按无管线处理 */
  }
  const parent = parentSessionId(id)
  return parent ? inferSessionPipeline(parent, depth + 1) : ''
}

function resolveAgentRef(ref) {
  const key = String(ref || '').trim()
  if (!key) return null
  const byId = agents.get(key)
  if (byId) return byId
  const lower = key.toLowerCase()
  return agents.list().find((a) => a.name === key || a.name.toLowerCase() === lower) || null
}

// 供 agent_admin bind 使用：按「完整 id / id 前缀 / 标题片段」找会话（含归档会话）。
async function resolveSessionRefLoose(ref) {
  const key = String(ref || '').trim()
  if (!key) return null
  const { sessions } = await buildSessions()
  const rows = sessions || []
  const variants = new Set([key, key.replace(/^session-/, ''), `session-${key.replace(/^session-/, '')}`])
  const exact = rows.find((r) => variants.has(r.id))
  if (exact) return { session: exact }
  const pref = rows.filter((r) => [...variants].some((v) => r.id === v || r.id.startsWith(v)))
  if (pref.length === 1) return { session: pref[0] }
  const lower = key.toLowerCase()
  const byTitle = rows.filter((r) => String(r.title || '').toLowerCase().includes(lower))
  const candidates = pref.length > 1 ? pref : byTitle
  if (candidates.length === 1) return { session: candidates[0] }
  if (candidates.length > 1) {
    return { ambiguous: candidates.slice(0, 8).map((r) => `${r.id} · ${r.title || '(未命名)'}`) }
  }
  return null
}

function agentPromptText(session) {
  const sessionId = session ? session.id || (session.header && session.header.id) : ''
  const found = resolveAgentForSession(sessionId, session)
  if (!found) return ''
  const a = found.agent
  const parts = [`# 当前 Agent：${a.emoji ? `${a.emoji} ` : ''}${a.name}`]
  if (a.description) parts.push('', a.description)
  const pipe = pipelineById(a.pipeline)
  if (pipe) {
    parts.push(
      '',
      `> 管线：${pipe.emoji ? `${pipe.emoji} ` : ''}${pipe.name}（${pipe.id}）—— 本 Agent 只能操作该管线的数据目录与同管线 Agent；` +
        `跨管线的写文件 / 改文件 / 命令引用 / Agent 通信会被工具层直接拦截。共享目录（不属于任何管线数据根的路径，由 local.json 的管线根配置决定）仍可读写。`,
    )
  }
  parts.push('', '## SOUL.md（固化逻辑：职责 / 固定流程 / 红线）', '', String(a.soul || '').trim())
  parts.push('', '## MEMORY.md（长期记忆：跨会话共享）', '', String(a.memory || '').trim())
  parts.push(
    '',
    `> 该角色${found.via === 'bind' ? '由本会话直接绑定' : found.via === 'workspace-default' ? '由所在工作区（微信通道工作区）默认接管' : '继承自父会话的绑定'}。`,
    '> 与本角色相关的长期结论用 `agent_memory`（action=append/set）写入 MEMORY.md；稳定流程/红线用 `agent_soul` 更新 SOUL.md；',
    '> 需要其他 Agent 配合时用 `agent_message` 发消息（`action:"inbox"` 查收件、`action:"ack"` 标记已读）；`agent_admin` 可 list/create/update/bind 角色。',
    '> 写记忆前先 read 一遍，避免覆盖；不要为了写记忆而打断当前任务。',
  )
  return parts.join('\n')
}

const AGENT_SECTION_NAME = 'session-groups:agent-role'
const AGENT_SECTION_ORDER = 450

function toolOutput() {
  return {
    schema: {
      type: 'object',
      properties: { ok: { type: 'boolean' }, text: { type: 'string' } },
      required: ['ok', 'text'],
      additionalProperties: false,
    },
    render: (_args, value) => [{ type: 'text', text: value && typeof value.text === 'string' ? value.text : '' }],
  }
}

function currentAgentFromExec(exec) {
  const sessionId = exec && exec.agent && exec.agent.id ? String(exec.agent.id) : ''
  return { sessionId, found: sessionId ? resolveAgentForSession(sessionId) : null }
}

function errText(error) {
  return String(error && error.message ? error.message : error)
}

// --------------------------- 管线边界（防跨管线污染） ---------------------------
// 一个 Agent 可标记所属管线；绑定该 Agent 的会话在工具层被拦截，禁止写/改/命令/通信
// 到其他管线的数据根（见 pipelines.js 的 PIPELINES 注册表）。共享目录（批次 / 参考 / KB /
// 工具 / 文档等）不归属任何管线，所有管线都可读写。
function workspaceRoot() {
  return process.env.DSH_WORKSPACE_ROOT || DEFAULT_WORKSPACE_ROOT
}

function pipelineName(id) {
  const p = pipelineById(id)
  return p ? `${p.emoji ? p.emoji + ' ' : ''}${p.name}` : String(id || '')
}

function agentPipelineId(agent) {
  return agent ? normalizePipelineId(agent.pipeline) : ''
}

function crossPipelineText(agent, mine, other, what) {
  return (
    `跨管线操作被拦截：当前 Agent「${agent.name}」属于「${pipelineName(mine)}」管线，` +
    `但${what}指向「${pipelineName(other)}」管线的数据。` +
    `请改由「${pipelineName(other)}」管线的 Agent 处理；确需跨管线时由用户显式换绑或新建会话，不要自行混用两条管线的目录。`
  )
}

function pipelineToolGuard(exec) {
  try {
    if (!exec || !exec.agent) return undefined
    const sessionId = String(exec.agent.id || '')
    if (!sessionId) return undefined
    const found = resolveAgentForSession(sessionId)
    if (!found) return undefined
    const mine = agentPipelineId(found.agent)
    if (!mine) return undefined
    const root = workspaceRoot()
    const { files, commands } = toolTargets(exec.name, exec.arguments)
    for (const f of files) {
      const hit = foreignPipelineForPath(f, mine, { workspaceRoot: root })
      if (hit) return crossPipelineText(found.agent, mine, hit.pipeline, `文件操作（${f}）`)
    }
    for (const c of commands) {
      const hit = foreignPipelineForCommand(c, mine, { workspaceRoot: root })
      if (hit) return crossPipelineText(found.agent, mine, hit.pipeline, `命令（命中 ${hit.marker}）`)
    }
  } catch {
    /* 守卫自身失败不应影响工具调用 */
  }
  return undefined
}

// 工具：写入/读取 MEMORY.md（长期记忆）与 SOUL.md（固化逻辑），以及 Agent 间消息与角色管理。
const AGENT_TOOLS = [
  {
    name: 'agent_memory',
    description:
      '读取或更新当前会话所绑定 Agent 的长期记忆（MEMORY.md，跨会话共享）。action=read 读取；append 追加一段 text；set 用 text 整体覆盖。未绑定 Agent 时返回提示。',
    parameters: {
      type: 'object',
      properties: {
        action: { type: 'string', enum: ['read', 'append', 'set'], description: 'read / append / set' },
        text: { type: 'string', description: '要追加或覆盖写入的 Markdown 文本' },
      },
      required: ['action'],
      additionalProperties: false,
    },
    host: 'independent',
    output: toolOutput(),
    execute: async (args, exec) => {
      try {
        const { found } = currentAgentFromExec(exec)
        if (!found) {
          return {
            ok: false,
            text: '当前会话没有绑定 Agent，无法读写角色记忆。请先在会话分组的 Agent 面板绑定角色（或用 agent_admin action:"bind"）。',
          }
        }
        const a = found.agent
        const action = String((args && args.action) || 'read')
        const input = typeof (args && args.text) === 'string' ? args.text : ''
        if (action === 'read') return { ok: true, text: `# ${a.name} · MEMORY.md\n\n${a.memory || ''}` }
        if (action === 'append') {
          if (!input.trim()) return { ok: false, text: 'append 需要非空的 text。' }
          const next = agents.appendMemory(a.id, input)
          return { ok: true, text: `已追加到 ${a.name} 的 MEMORY.md（当前 ${String((next && next.memory) || '').length} 字符）。` }
        }
        if (action === 'set') {
          const next = agents.writeMemory(a.id, input)
          return { ok: true, text: `已覆盖 ${a.name} 的 MEMORY.md（当前 ${String((next && next.memory) || '').length} 字符）。` }
        }
        return { ok: false, text: `未知 action：${action}（支持 read / append / set）` }
      } catch (error) {
        return { ok: false, text: errText(error) }
      }
    },
  },
  {
    name: 'agent_soul',
    description:
      '读取或更新当前会话所绑定 Agent 的固化逻辑（SOUL.md：职责 / 固定流程 / 红线，跨会话注入系统提示词）。action=read 读取；append 追加一段 text；set 整体覆盖。',
    parameters: {
      type: 'object',
      properties: {
        action: { type: 'string', enum: ['read', 'append', 'set'], description: 'read / append / set' },
        text: { type: 'string', description: '要追加或覆盖写入的 Markdown 文本' },
      },
      required: ['action'],
      additionalProperties: false,
    },
    host: 'independent',
    output: toolOutput(),
    execute: async (args, exec) => {
      try {
        const { found } = currentAgentFromExec(exec)
        if (!found) {
          return {
            ok: false,
            text: '当前会话没有绑定 Agent，无法读取或更新固化逻辑。请先在会话分组的 Agent 面板绑定角色。',
          }
        }
        const a = found.agent
        const action = String((args && args.action) || 'read')
        const input = typeof (args && args.text) === 'string' ? args.text : ''
        if (action === 'read') return { ok: true, text: `# ${a.name} · SOUL.md\n\n${a.soul || ''}` }
        if (action === 'append') {
          if (!input.trim()) return { ok: false, text: 'append 需要非空的 text。' }
          const next = agents.appendSoul(a.id, input)
          return { ok: true, text: `已追加到 ${a.name} 的 SOUL.md（当前 ${String((next && next.soul) || '').length} 字符）。新会话/下一轮起生效。` }
        }
        if (action === 'set') {
          const next = agents.writeSoul(a.id, input)
          return { ok: true, text: `已覆盖 ${a.name} 的 SOUL.md（当前 ${String((next && next.soul) || '').length} 字符）。新会话/下一轮起生效。` }
        }
        return { ok: false, text: `未知 action：${action}（支持 read / append / set）` }
      } catch (error) {
        return { ok: false, text: errText(error) }
      }
    },
  },
  {
    name: 'agent_message',
    description:
      'Agent 之间沟通。action=send 向 to（Agent 名称或 ag- 开头 id）发送 text；action=inbox 查看当前 Agent 的收件（含未读）；action=ack 标记已读（id 省略=全部）。',
    parameters: {
      type: 'object',
      properties: {
        action: { type: 'string', enum: ['send', 'inbox', 'ack'], description: 'send / inbox / ack' },
        to: { type: 'string', description: '接收方 Agent 名称或 id（send 必填）' },
        text: { type: 'string', description: '消息正文（send 必填，≤8000 字）' },
        id: { type: 'string', description: 'ack 时可指定消息 id；省略=全部标记已读' },
      },
      required: ['action'],
      additionalProperties: false,
    },
    host: 'independent',
    output: toolOutput(),
    execute: async (args, exec) => {
      try {
        const { sessionId, found } = currentAgentFromExec(exec)
        const me = found ? found.agent : null
        const action = String((args && args.action) || 'inbox')
        if (action === 'send') {
          const target = resolveAgentRef(args && args.to)
          if (!target) {
            return { ok: false, text: `找不到目标 Agent：${String((args && args.to) || '(空)')}。可先用 agent_admin action:"list" 查看。` }
          }
          if (me && target.id === me.id) return { ok: false, text: '不能给自己发消息。' }
          const mine = agentPipelineId(me)
          const theirs = agentPipelineId(target)
          if (mine && theirs && mine !== theirs) {
            return {
              ok: false,
              text: `跨管线通信被拒绝：当前 Agent「${me.name}」属于「${pipelineName(mine)}」管线，目标「${target.name}」属于「${pipelineName(theirs)}」管线。请发给同管线 Agent，或让用户先确认跨管线协作方式。`,
            }
          }
          const msg = agents.send({ to: target.id, from: me ? me.name : '外部', fromSession: sessionId || null, text: (args && args.text) || '' })
          return {
            ok: true,
            text: `已发送给 ${target.name}（${msg.id}）。对方可在下次运行时用 agent_message action:"inbox" 查看。`,
          }
        }
        if (!me) return { ok: false, text: '当前会话没有绑定 Agent，无法查看收件箱。' }
        if (action === 'inbox') {
          const list = agents.inbox(me.id)
          if (!list.length) return { ok: true, text: `${me.name} 的收件箱为空。` }
          const unread = list.filter((m) => !m.read).length
          const lines = list
            .slice(-30)
            .map((m) => `[${m.read ? '已读' : '未读'}] ${m.id} · 来自 ${m.from} · ${new Date(m.at).toLocaleString()}：${m.text}`)
          return { ok: true, text: `${me.name} 的收件箱（共 ${list.length} 条，未读 ${unread} 条）：\n${lines.join('\n')}` }
        }
        if (action === 'ack') {
          const r = agents.ack(me.id, (args && args.id) || 'all')
          return { ok: true, text: `已标记已读（剩余未读 ${r.remaining} 条）。` }
        }
        return { ok: false, text: `未知 action：${action}（支持 send / inbox / ack）` }
      } catch (error) {
        return { ok: false, text: errText(error) }
      }
    },
  },
  {
    name: 'agent_admin',
    description:
      `管理 Agent 角色。action=list 列出全部 Agent 与当前会话绑定；action=create 新建（name 必填，可带 description/soul/memory/parentId/pipeline）；action=update 修改（id + 可改 name/description/emoji/soul/memory/pipeline）；action=bind 把会话绑定到 agentId（传空=解绑；默认当前会话，可带 session 指定其它会话——会话写完整 id / id 前缀 / 标题片段）；action=pipelines 查看管线注册表。pipeline 取值：${PIPELINES.map((p) => p.id).join(' / ')}，空=通用（不限制管线）。`,
    parameters: {
      type: 'object',
      properties: {
        action: { type: 'string', enum: ['list', 'create', 'update', 'bind', 'pipelines'], description: 'list / create / update / bind / pipelines' },
        id: { type: 'string', description: 'update 时的 Agent id（或 bind 时的 agentId 别名）' },
        name: { type: 'string', description: 'Agent 名称（create 必填 / update 可改）' },
        description: { type: 'string', description: '一句话描述' },
        emoji: { type: 'string', description: '可选 emoji 标记' },
        soul: { type: 'string', description: 'SOUL.md 全文（create/update）' },
        memory: { type: 'string', description: 'MEMORY.md 全文（create/update）' },
        parentId: { type: 'string', description: '上级 Agent 名称或 id（create 可选）' },
        agentId: { type: 'string', description: 'bind 时目标 Agent 名称或 id；空字符串 = 解绑' },
        session: { type: 'string', description: 'bind 时目标会话（可选；默认当前会话）：完整 session id / id 前缀 / 标题片段' },
        force: { type: 'boolean', description: 'bind 时强制跨管线改绑（仅限用户明确要求；默认拒绝）' },
        pipeline: { type: 'string', description: `所属管线 id（create/update 可选）：${PIPELINES.map((p) => p.id).join(' / ')}，空=通用` },
      },
      required: ['action'],
      additionalProperties: false,
    },
    host: 'independent',
    output: toolOutput(),
    execute: async (args, exec) => {
      try {
        const { sessionId, found } = currentAgentFromExec(exec)
        const action = String((args && args.action) || 'list')
        const cur = found ? found.agent : null
        const myPipeline = agentPipelineId(cur)
        if (action === 'pipelines') {
          const rows = pipelineCatalog().map((p) => `- ${p.id} · ${p.name}：${p.description}`)
          return { ok: true, text: `管线注册表（${rows.length}）：\n${rows.join('\n')}` }
        }
        if (action === 'list') {
          const list = agents.list()
          const head = cur
            ? `当前会话绑定：${cur.name}（${cur.id}${found.via === 'inherit' ? '，继承自父会话' : ''}${myPipeline ? `，管线 ${pipelineName(myPipeline)}` : ''}）`
            : '当前会话未绑定 Agent'
          if (!list.length) return { ok: true, text: `${head}。\n\n还没有任何 Agent，可用 action:"create" 创建。` }
          const lines = list.map((a) => {
            const bits = [`- ${a.id} · ${a.name}`]
            if (a.description) bits.push(`— ${a.description}`)
            if (cur && a.id === cur.id) bits.push('← 当前会话')
            if (a.parentAgentId) bits.push(`（上级 ${a.parentAgentId}）`)
            if (a.pipeline) bits.push(`[${pipelineName(a.pipeline)}]`)
            return bits.join(' ')
          })
          return { ok: true, text: `${head}\n\n现有 Agent（${list.length}）：\n${lines.join('\n')}` }
        }
        if (action === 'create') {
          const parent = args && args.parentId ? resolveAgentRef(args.parentId) : null
          const rawPipe = args && args.pipeline != null ? String(args.pipeline).trim() : ''
          const pipe = rawPipe ? normalizePipelineId(rawPipe) : ''
          if (rawPipe && !pipe) return { ok: false, text: `未知管线：${rawPipe}。可用 action:"pipelines" 查看。` }
          if (myPipeline && pipe && pipe !== myPipeline) {
            return { ok: false, text: `跨管线创建被拒绝：当前 Agent 属于「${pipelineName(myPipeline)}」管线，不能创建其他管线的 Agent。` }
          }
          const agent = agents.create({
            name: args && args.name,
            description: args && args.description,
            emoji: args && args.emoji,
            soul: args && args.soul,
            memory: args && args.memory,
            pipeline: pipe || myPipeline || '',
            parentAgentId: parent ? parent.id : null,
          })
          return { ok: true, text: `已创建 Agent：${agent.id} · ${agent.name}${agent.pipeline ? `（管线 ${pipelineName(agent.pipeline)}）` : ''}` }
        }
        if (action === 'update') {
          const target = resolveAgentRef((args && (args.id || args.agentId)) || '')
          if (!target) return { ok: false, text: '找不到要修改的 Agent（请传 id）。' }
          const targetPipe = agentPipelineId(target)
          if (myPipeline && targetPipe && myPipeline !== targetPipe) {
            return { ok: false, text: `跨管线修改被拒绝：当前 Agent 属于「${pipelineName(myPipeline)}」管线，目标「${target.name}」属于「${pipelineName(targetPipe)}」管线。` }
          }
          const patch = {}
          for (const k of ['name', 'description', 'emoji', 'soul', 'memory']) {
            if (args && typeof args[k] === 'string') patch[k] = args[k]
          }
          if (args && typeof args.pipeline === 'string') {
            const rawPipe = args.pipeline.trim()
            if (rawPipe && !normalizePipelineId(rawPipe)) {
              return { ok: false, text: `未知管线：${rawPipe}。可用 action:"pipelines" 查看。` }
            }
            patch.pipeline = normalizePipelineId(rawPipe)
          }
          const next = agents.update(target.id, patch)
          return { ok: true, text: `已更新 Agent：${next.id} · ${next.name}。新会话/下一轮起生效。` }
        }
        if (action === 'bind') {
          let targetSessionId = sessionId
          let targetTitle = ''
          const sessRef = args ? (args.session || args.sessionId) : ''
          if (sessRef) {
            const foundSess = await resolveSessionRefLoose(sessRef)
            if (!foundSess) return { ok: false, text: `找不到会话：${String(sessRef)}（写完整 session id / id 前缀 / 标题片段）。` }
            if (foundSess.ambiguous) {
              return { ok: false, text: `会话匹配到多个，请写完整 session id：\n${foundSess.ambiguous.join('\n')}` }
            }
            targetSessionId = foundSess.session.id
            targetTitle = foundSess.session.title || ''
          }
          if (!targetSessionId) return { ok: false, text: '当前会话 id 不可用。' }
          const isSelf = targetSessionId === sessionId
          const where = isSelf ? '当前会话' : `会话 ${targetSessionId}${targetTitle ? `（${targetTitle}）` : ''}`
          const ref = args ? (args.agentId != null ? args.agentId : args.id) : ''
          if (!String(ref || '').trim()) {
            agents.bind(targetSessionId, null)
            return { ok: true, text: `已解除${where}的 Agent 绑定。` }
          }
          const target = resolveAgentRef(ref)
          if (!target) return { ok: false, text: `找不到 Agent：${String(ref)}` }
          const theirs = agentPipelineId(target)
          // 目标会话当前生效的管线：已绑定的 Agent（含继承）优先；未绑定则按它所在分组名推断。
          const myEffectivePipe = myPipeline || (await inferSessionPipeline(sessionId))
          let curPipe = myPipeline
          if (!isSelf) {
            const curForTarget = resolveAgentForSession(targetSessionId)
            curPipe = curForTarget ? agentPipelineId(curForTarget.agent) : ''
          }
          if (!curPipe) curPipe = await inferSessionPipeline(targetSessionId)
          const force = Boolean(args && args.force)
          if (theirs && curPipe && theirs !== curPipe && !force) {
            return {
              ok: false,
              text: isSelf
                ? `跨管线绑定被拒绝：当前会话属于「${pipelineName(curPipe)}」管线，不能改绑到「${pipelineName(theirs)}」管线的 Agent「${target.name}」。请新建会话再绑定。`
                : `跨管线绑定被拒绝：${where}当前属于「${pipelineName(curPipe)}」管线，不能改绑到「${pipelineName(theirs)}」管线的 Agent「${target.name}」。确需强制请加 force:true。`,
            }
          }
          if (!isSelf && myEffectivePipe && theirs && myEffectivePipe !== theirs && !force) {
            return {
              ok: false,
              text: `跨管线操作被拒绝：当前会话所在管线是「${pipelineName(myEffectivePipe)}」，不能把其它会话绑定到「${pipelineName(theirs)}」管线的 Agent「${target.name}」。`,
            }
          }
          agents.bind(targetSessionId, target.id)
          return { ok: true, text: `已把${where}绑定到 Agent：${target.name}（${target.id}）。下一轮/新会话起注入该角色。` }
        }
        return { ok: false, text: `未知 action：${action}（支持 list / create / update / bind / pipelines）` }
      } catch (error) {
        return { ok: false, text: errText(error) }
      }
    },
  },
]

async function parseJsonBody(ctx) {
  const raw = await readBody(ctx.req)
  if (!raw) return {}
  const parsed = JSON.parse(raw)
  if (!parsed || typeof parsed !== 'object' || Array.isArray(parsed)) throw new Error('请求体必须是 JSON 对象')
  return parsed
}

const routes = [
  {
    method: 'GET',
    path: '/health',
    run: async () => ({
      ok: true,
      version: '1.19.0',
      wxFallbackAgent: WECHAT_DEFAULT_AGENT_NAME,
      wxWorkspaceRoot: WECHAT_WORKSPACE_ROOT,
      customBackupCli: CUSTOM_BACKUP_CLI,
      customBackupDir: CUSTOM_BACKUP_DIR,
      takeover: LOCAL.takeover,
      dshHome: DSH_HOME,
      projectionDir: PROJ_DIR,
      workspaceFile: WORKSPACE_FILE,
      workspaceRoot: workspaceRoot(),
      pipelines: pipelineCatalog().map((p) => p.id),
      services: probeServices(),
      sessionShape: shapeOf('sessions'),
      scheduleShape: shapeOf('schedule'),
    }),
  },
  {
    method: 'GET',
    path: '/sessions',
    run: async (ctx) => {
      const force = ctx.request.query.get('force') === '1'
      return buildSessions(force)
    },
  },
  {
    method: 'GET',
    path: '/live-status',
    run: async (ctx) => buildLiveStatus(ctx.request.query.get('force') === '1'),
  },
  {
    // 分组配置的稳定真源（与端口/origin 无关）。GET 读，PUT/POST 写。
    method: 'GET',
    path: '/state',
    run: async () => {
      const state = await readState()
      if (!state) return { ok: true, empty: true, config: null, updatedAt: 0 }
      return { ok: true, empty: false, config: state.config, updatedAt: state.updatedAt || 0 }
    },
  },
  {
    method: 'PUT',
    path: '/state',
    run: async (ctx) => saveStateFromRequest(ctx),
  },
  {
    method: 'POST',
    path: '/state',
    run: async (ctx) => saveStateFromRequest(ctx),
  },
  {
    // 401 自救：DSH 的 index 页有认证闸（cookie 绑定 host:port，换端口就失效），
    // 而插件路由不过闸。这里直接问同进程的 connection 服务要「带 launch token 的地址」。
    method: 'GET',
    path: '/auth-url',
    run: async () => authUrlInfo(),
  },
  {
    // 同源落地页：DSH 的 session cookie 是 SameSite=Strict，从 file:// 之类「跨站」页
    // 直接跳 ?token= 时，303 种下的 cookie 在后续请求里不会被带上（链式跳转仍算跨站），
    // 于是停在 401。这里先在本源打开一个空壳页，再由它同源跳 token 地址，cookie 就能生效。
    method: 'GET',
    path: '/landing',
    run: async (_ctx, res) => {
      const info = authUrlInfo()
      if (!info.ok) {
        res.writeHead(500, JSON_HEADERS)
        res.end(JSON.stringify({ ok: false, error: info.error }))
        return null
      }
      const target = info.url.replace(/&/g, '&amp;').replace(/"/g, '&quot;').replace(/</g, '&lt;')
      const targetJs = JSON.stringify(info.url)
      const body = [
        '<!doctype html><html lang="zh-CN"><head><meta charset="utf-8">',
        '<title>正在进入 DeepSeek Harness…</title>',
        '<style>body{font:14px/1.6 system-ui,"Segoe UI",sans-serif;margin:0;display:flex;',
        'align-items:center;justify-content:center;height:100vh;color:#2b2f36;background:#fafbfc}',
        'a{color:#4061f2}</style></head><body><div>',
        '<p id="msg">正在重新登录 DeepSeek Harness…</p>',
        '<p><a id="manual" href="', target, '">如果没自动跳转，点这里</a></p>',
        '</div><script>',
        'var target = ', targetJs, ';',
        // 同源 fetch 先把 token 换成 cookie（fetch 与页面同源，cookie 一定被接受），
        // 成功就跳到干净的 /；失败再退回直接跳 token 地址。
        'fetch(target, { cache: "no-store", redirect: "follow", credentials: "same-origin" })',
        '.then(function (r) { location.replace(r.status === 401 ? target : "/"); })',
        '.catch(function () { location.replace(target); });',
        '</script></body></html>',
      ].join('')
      res.writeHead(200, {
        'content-type': 'text/html; charset=utf-8',
        'cache-control': 'no-store',
        'referrer-policy': 'no-referrer',
      })
      res.end(body)
      return null
    },
  },
  {
    // 可收藏的「重新登录」入口：直接 303 到带 token 的地址，浏览器会种下 cookie。
    method: 'GET',
    path: '/reenter',
    run: async (_ctx, res) => {
      const info = authUrlInfo()
      if (!info.ok) return { ok: false, status: 500, error: info.error }
      res.writeHead(303, { location: info.url, 'cache-control': 'no-store', 'referrer-policy': 'no-referrer' })
      res.end()
      return null
    },
  },
  {
    // Agent 列表（含直接绑定关系与未读消息数）
    method: 'GET',
    path: '/agents',
    run: async () => {
      const list = agents.list()
      const unread = {}
      for (const a of list) {
        try {
          unread[a.id] = agents.inbox(a.id).filter((m) => !m.read).length
        } catch {
          unread[a.id] = 0
        }
      }
      return { ok: true, agents: list, bindings: agents.bindings(), unread, dir: agents.base }
    },
  },
  {
    // 管线注册表（Agent 可绑定到某条管线；跨管线操作会被工具守卫拦截）
    method: 'GET',
    path: '/pipelines',
    run: async () => ({ ok: true, workspaceRoot: workspaceRoot(), pipelines: pipelineCatalog() }),
  },
  {
    // 单个 Agent 详情（含 SOUL.md / MEMORY.md 全文）
    method: 'GET',
    path: '/agents/detail',
    run: async ({ request }) => {
      const id = request.query.get('id') || ''
      const agent = id ? agents.get(id) : null
      if (!agent) return { ok: false, status: 404, error: `Agent 不存在：${id}` }
      return { ok: true, agent, sessions: agents.sessionsOf(agent.id) }
    },
  },
  {
    // 解析某会话当前归属的 Agent（含沿父会话继承）
    method: 'GET',
    path: '/agents/resolve',
    run: async ({ request }) => {
      const sessionId = request.query.get('sessionId') || ''
      const found = resolveAgentForSession(sessionId)
      return {
        ok: true,
        sessionId,
        agent: found ? agents.get(found.agent.id) : null,
        via: found ? found.via : null,
      }
    },
  },
  {
    method: 'POST',
    path: '/agents/create',
    run: async ({ req }) => {
      const body = await parseJsonBody({ req })
      const parent = body.parentId ? resolveAgentRef(body.parentId) : null
      const rawPipe = body.pipeline != null ? String(body.pipeline).trim() : ''
      if (rawPipe && !normalizePipelineId(rawPipe)) {
        return { ok: false, status: 400, error: `未知管线：${rawPipe}` }
      }
      const agent = agents.create({
        name: body.name,
        description: body.description,
        emoji: body.emoji,
        soul: typeof body.soul === 'string' ? body.soul : undefined,
        memory: typeof body.memory === 'string' ? body.memory : undefined,
        pipeline: normalizePipelineId(rawPipe),
        parentAgentId: parent ? parent.id : null,
      })
      return { ok: true, agent }
    },
  },
  {
    method: 'POST',
    path: '/agents/update',
    run: async ({ req }) => {
      const body = await parseJsonBody({ req })
      const id = String(body.id || '').trim()
      if (!id || !agents.get(id)) return { ok: false, status: 404, error: `Agent 不存在：${id}` }
      const patch = body.patch && typeof body.patch === 'object' ? body.patch : body
      if (patch && patch.pipeline !== undefined) {
        const rawPipe = String(patch.pipeline || '').trim()
        if (rawPipe && !normalizePipelineId(rawPipe)) {
          return { ok: false, status: 400, error: `未知管线：${rawPipe}` }
        }
        patch.pipeline = normalizePipelineId(rawPipe)
      }
      const next = agents.update(id, patch)
      return { ok: true, agent: next }
    },
  },
  {
    method: 'POST',
    path: '/agents/remove',
    run: async ({ req }) => {
      const body = await parseJsonBody({ req })
      const id = String(body.id || '').trim()
      const removed = agents.remove(id)
      if (!removed) return { ok: false, status: 404, error: `Agent 不存在或删除失败：${id}` }
      return { ok: true, removed: id }
    },
  },
  {
    // 把会话绑定到 Agent；agentId 为空 = 解绑
    method: 'POST',
    path: '/agents/bind',
    run: async ({ req }) => {
      const body = await parseJsonBody({ req })
      const sessionId = String(body.sessionId || '').trim()
      if (!sessionId) return { ok: false, status: 400, error: 'sessionId 缺失' }
      const ref = String(body.agentId || '').trim()
      if (!ref) {
        agents.bind(sessionId, null)
        return { ok: true, sessionId, agentId: null, bindings: agents.bindings() }
      }
      const target = resolveAgentRef(ref)
      if (!target) return { ok: false, status: 404, error: `Agent 不存在：${ref}` }
      const cur = resolveAgentForSession(sessionId)
      const curPipe = cur ? agentPipelineId(cur.agent) : await inferSessionPipeline(sessionId)
      const targetPipe = agentPipelineId(target)
      if (curPipe && targetPipe && curPipe !== targetPipe) {
        return {
          ok: false,
          status: 409,
          error: `跨管线绑定被拒绝：该会话当前属于「${pipelineName(curPipe)}」管线，不能改绑到「${pipelineName(targetPipe)}」管线的 Agent「${target.name}」。请新建会话再绑定。`,
        }
      }
      agents.bind(sessionId, target.id)
      return { ok: true, sessionId, agentId: target.id, bindings: agents.bindings() }
    },
  },
  {
    method: 'POST',
    path: '/agents/message',
    run: async ({ req }) => {
      const body = await parseJsonBody({ req })
      const target = resolveAgentRef(body.to)
      if (!target) return { ok: false, status: 404, error: `Agent 不存在：${String(body.to || '(空)')}` }
      const sender = body.fromAgentId ? resolveAgentRef(body.fromAgentId) : null
      const fromPipe = sender ? agentPipelineId(sender) : ''
      const toPipe = agentPipelineId(target)
      if (fromPipe && toPipe && fromPipe !== toPipe) {
        return {
          ok: false,
          status: 409,
          error: `跨管线通信被拒绝：「${sender.name}」（${pipelineName(fromPipe)}）不能给「${target.name}」（${pipelineName(toPipe)}）发消息。`,
        }
      }
      const msg = agents.send({
        to: target.id,
        from: sender ? sender.name : String(body.from || '用户'),
        fromSession: body.fromSession || null,
        text: body.text,
      })
      return { ok: true, message: msg, to: { id: target.id, name: target.name } }
    },
  },
  {
    method: 'POST',
    path: '/agents/inbox',
    run: async ({ req }) => {
      const body = await parseJsonBody({ req })
      const target = resolveAgentRef(body.agentId)
      if (!target) return { ok: false, status: 404, error: `Agent 不存在：${String(body.agentId || '(空)')}` }
      return { ok: true, agent: { id: target.id, name: target.name }, messages: agents.inbox(target.id) }
    },
  },
  {
    method: 'POST',
    path: '/agents/ack',
    run: async ({ req }) => {
      const body = await parseJsonBody({ req })
      const target = resolveAgentRef(body.agentId)
      if (!target) return { ok: false, status: 404, error: `Agent 不存在：${String(body.agentId || '(空)')}` }
      const r = agents.ack(target.id, body.id || 'all')
      return { ok: true, remaining: r.remaining }
    },
  },
  {
    method: 'GET',
    path: '/backups',
    run: async () => ({
      ok: true,
      backups: backups.list(),
      disk: backups.diskInfo(),
      dir: backups.backupDir,
      home: backups.home,
    }),
  },
  {
    method: 'POST',
    path: '/backups/create',
    run: async ({ req }) => {
      const body = await parseJsonBody({ req })
      if (backupBusy) return { ok: false, status: 409, error: '已有备份/恢复任务在进行，请稍候' }
      backupBusy = true
      try {
        const result = await Promise.resolve().then(() => backups.createBackup({ kind: body.kind, note: body.note }))
        return { ok: true, backup: result, backups: backups.list() }
      } catch (error) {
        return { ok: false, status: 500, error: `备份失败：${errText(error)}` }
      } finally {
        backupBusy = false
      }
    },
  },
  {
    method: 'POST',
    path: '/backups/restore',
    run: async ({ req }) => {
      const body = await parseJsonBody({ req })
      if (backupBusy) return { ok: false, status: 409, error: '已有备份/恢复任务在进行，请稍候' }
      backupBusy = true
      try {
        const result = await Promise.resolve().then(() => backups.restoreBackup(body.file, { safety: body.safety !== false }))
        if (result && result.ok === false) return { ok: false, status: 400, error: result.error || '恢复失败' }
        return { ok: true, result }
      } catch (error) {
        return { ok: false, status: 500, error: `恢复失败：${errText(error)}` }
      } finally {
        backupBusy = false
      }
    },
  },
  {
    method: 'GET',
    path: '/custom-backups',
    run: async () => ({
      ok: true,
      dir: CUSTOM_BACKUP_DIR,
      backups: await runCustomBackup(['list']),
    }),
  },
  {
    method: 'POST',
    path: '/custom-backups/create',
    run: async ({ req }) => {
      const body = await parseJsonBody({ req })
      if (backupBusy) return { ok: false, status: 409, error: '已有备份/恢复任务在进行，请稍候' }
      backupBusy = true
      try {
        const kind = body.kind === 'full' ? 'full' : 'quick'
        const note = String(body.note || '').slice(0, 80)
        const result = await runCustomBackup(['create', '--kind', kind, '--note', note])
        return { ok: true, result, backups: await runCustomBackup(['list']) }
      } catch (error) {
        return { ok: false, status: 500, error: '集成备份失败：' + errText(error) }
      } finally {
        backupBusy = false
      }
    },
  },
  {
    method: 'POST',
    path: '/custom-backups/restore',
    run: async ({ req }) => {
      const body = await parseJsonBody({ req })
      if (backupBusy) return { ok: false, status: 409, error: '已有备份/恢复任务在进行，请稍候' }
      backupBusy = true
      try {
        const file = validCustomBackupName(body.file)
        const allowed = new Set(['profile', 'plugins', 'overlays', 'home'])
        const only = String(body.only || '').split(',').map((s) => s.trim()).filter((s) => allowed.has(s))
        const args = ['restore', file, '--yes']
        if (body.safety === false) args.push('--no-safety')
        if (only.length) args.push('--only', only.join(','))
        const result = await runCustomBackup(args)
        if (result && result.ok === false) return { ok: false, status: 400, error: String(result.error || '恢复失败') }
        return { ok: true, result, backups: await runCustomBackup(['list']) }
      } catch (error) {
        return { ok: false, status: 500, error: '集成备份恢复失败：' + errText(error) }
      } finally {
        backupBusy = false
      }
    },
  },
  {
    method: 'GET',
    path: '/custom-backups/check',
    run: async ({ request }) => {
      let file = request.query.get('file') || ''
      if (!file) {
        const list = await runCustomBackup(['list'])
        file = list && list[0] ? list[0].file : ''
      }
      if (!file) return { ok: true, file: '', empty: true }
      const result = await runCustomBackup(['check', validCustomBackupName(file)])
      const critical = (result.missing || []).length + (result.overlayStatus || []).filter((o) => !o.present).length + (result.links || []).filter((l) => !l.exists || !l.targetOk).length
      return { ok: true, file, critical, result }
    },
  },
]

async function saveStateFromRequest(ctx) {
  let body = ''
  try {
    body = await readBody(ctx.req)
  } catch (error) {
    return { ok: false, status: 413, error: String(error && error.message ? error.message : error) }
  }
  let parsed = null
  try {
    parsed = body ? JSON.parse(body) : null
  } catch {
    return { ok: false, status: 400, error: '请求体不是合法 JSON' }
  }
  const config = parsed && typeof parsed === 'object' ? parsed.config || parsed : null
  if (!config || typeof config !== 'object' || !Array.isArray(config.groups)) {
    return { ok: false, status: 400, error: 'config.groups 缺失' }
  }
  const updatedAt = parsed && Number.isFinite(parsed.updatedAt) ? parsed.updatedAt : Date.now()
  try {
    const saved = await writeState(config, updatedAt)
    return { ok: true, saved: true, updatedAt: saved.updatedAt, file: GROUPS_FILE }
  } catch (error) {
    return { ok: false, status: 500, error: String(error && error.message ? error.message : error) }
  }
}

function authUrlInfo() {
  try {
    const ws = hostCtx && typeof hostCtx.get === 'function' ? hostCtx.get('webServer') : null
    const conn = hostCtx && typeof hostCtx.get === 'function' ? hostCtx.get('connection') : null
    const protocol = (ws && ws.protocol) || 'http:'
    const port = ws && ws.port
    const host = (ws && ws.host) || '127.0.0.1'
    const base = `${protocol}//${host === '0.0.0.0' ? '127.0.0.1' : host}:${String(port)}`
    if (conn && typeof conn.authenticatedUrl === 'function') {
      return { ok: true, base, url: conn.authenticatedUrl(base) }
    }
    // 新版 DSH：没有 connection.authenticatedUrl，token 入口由 authentication provider
    // 在 `webserver/entry-url` 事件里贡献（dsh-host-authentication-token 的 addEntry）。
    try {
      const root = ws && typeof ws.getOrigin === 'function' ? ws.getOrigin() : base
      if (hostCtx && ws && typeof hostCtx.emit === 'function') {
        const entries = []
        hostCtx.emit(ws, 'webserver/entry-url', root, entries)
        const entry = entries.find((e) => e && typeof e.url === 'string')
        if (entry) return { ok: true, base: root, url: entry.url, via: 'entry-url' }
      }
    } catch (error) {
      /* fall through to the error below */
    }
    return { ok: false, base, error: '该版本 DSH 没有可用的自助取票入口（authenticatedUrl / entry-url 均不可用）' }
  } catch (error) {
    return { ok: false, error: String(error && error.message ? error.message : error) }
  }
}

function matchRoute(method, pathname) {
  return routes.find((r) => r.path === pathname && r.method === method) || null
}

export function apply(ctx) {
  hostCtx = ctx
  const dispose = ctx.webServer.register({
    kind: 'prefix',
    path: '/session-groups-api',
    // 新版本 DSH 的 webServer 路由默认 auth:'required'（旧版插件路由默认放行）。
    // 这些接口只在本机回环提供、给「自定义分组」面板自己用，显式声明匿名即可恢复。
    auth: 'anonymous',
    async handler(req, res) {
      const url = new URL(req.url ?? '/', 'http://localhost')
      const p = url.pathname.replace(/^\/session-groups-api/, '') || '/'
      const method = String(req.method || 'GET').toUpperCase()

      if (method === 'OPTIONS') {
        res.writeHead(204, JSON_HEADERS)
        res.end()
        return
      }

      const route = matchRoute(method, p)
      if (!route) return sendJson(res, 404, { ok: false, error: `not found: ${method} ${p}` })

      const request = { method, url, query: url.searchParams }
      try {
        const result = await route.run({ request, req, res }, res)
        // 路由自己写了响应（例如 /reenter 的 303 跳转）就到此为止
        if (result === null || result === undefined) return
        const status = result && result.ok === false && result.status ? result.status : 200
        return sendJson(res, status, result)
      } catch (error) {
        return sendJson(res, 500, {
          ok: false,
          error: String(error && error.message ? error.message : error),
        })
      }
    },
  })
  ctx.effect(() => () => {
    try {
      if (typeof dispose === 'function') dispose()
    } catch {
      /* ignore */
    }
  })

  // 角色提示词注入：仅当会话（或其 DSH 父会话）绑定了 Agent 时输出，其他会话零影响。
  // order 450：位于 persona(0) 之后、tools(1000) 之前，属于「会话上下文」区。
  try {
    const promptSvc = ctx.systemPrompt
    if (promptSvc && typeof promptSvc.section === 'function') {
      const disposeSection = promptSvc.section({
        name: AGENT_SECTION_NAME,
        order: AGENT_SECTION_ORDER,
        interpolate: false,
        text: (context) => agentPromptText(context && context.session),
      })
      ctx.effect(() => () => {
        try {
          if (typeof disposeSection === 'function') disposeSection()
        } catch {
          /* ignore */
        }
      })
    }
  } catch (error) {
    console.warn('[session-groups] systemPrompt section 注册失败：', error)
  }

  // 管线边界守卫：绑定到「带管线」Agent 的会话，工具层禁止操作其他管线的数据根。
  // 说明：只拦写/改文件与命令里出现的其他管线路径；读共享目录、读本管线目录不受影响。
  try {
    const toolsSvc = ctx.tools
    if (toolsSvc && typeof toolsSvc.guard === 'function') {
      const disposeGuard = toolsSvc.guard((exec) => pipelineToolGuard(exec))
      if (typeof disposeGuard === 'function') {
        ctx.effect(() => () => {
          try {
            disposeGuard()
          } catch {
            /* ignore */
          }
        })
      }
    } else {
      console.warn('[session-groups] 当前 DSH 的 tools 服务没有 guard()，跨管线写操作不会被拦截（仅 Agent 通信/绑定的管线校验生效）。')
    }
  } catch (error) {
    console.warn('[session-groups] tools.guard 注册失败：', error)
  }

  // Agent 工具：记忆 / 固化逻辑 / 互发消息 / 角色管理
  try {
    const toolsSvc = ctx.tools
    if (toolsSvc && typeof toolsSvc.register === 'function') {
      for (const tool of AGENT_TOOLS) {
        try {
          const disposeTool = toolsSvc.register(tool)
          if (typeof disposeTool === 'function') {
            ctx.effect(() => () => {
              try {
                disposeTool()
              } catch {
                /* ignore */
              }
            })
          }
        } catch (error) {
          console.warn(`[session-groups] 工具注册失败（${tool.name}）：`, error)
        }
      }
    }
  } catch (error) {
    console.warn('[session-groups] tools 注册失败：', error)
  }
}
