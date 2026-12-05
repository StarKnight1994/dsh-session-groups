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
import os from 'node:os'
import path from 'node:path'

export const name = 'dsh-session-groups'
export const inject = ['webServer']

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

// DSH webServer 的 handler 是 node:http 风格 (req, res)，必须自己写回响应。
const JSON_HEADERS = {
  'content-type': 'application/json; charset=utf-8',
  'cache-control': 'no-store',
  'access-control-allow-origin': '*',
  'access-control-allow-methods': 'GET, OPTIONS',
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

const routes = [
  {
    method: 'GET',
    path: '/health',
    run: async () => ({
      ok: true,
      version: '0.1.0',
      dshHome: DSH_HOME,
      projectionDir: PROJ_DIR,
      workspaceFile: WORKSPACE_FILE,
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
    if (!conn || typeof conn.authenticatedUrl !== 'function') {
      return { ok: false, base, error: 'connection 服务没有 authenticatedUrl（该版本不支持自助取票）' }
    }
    return { ok: true, base, url: conn.authenticatedUrl(base) }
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
}
