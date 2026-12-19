#!/usr/bin/env node
// dsh-session-groups · Agent CLI
// 给「其它会话 / 脚本」用的 Agent 定义与绑定接口：不用打开 UI、也不依赖 GUI 端口。
// 直接读写 ~/.dsh/storages/session-groups/ 下的 agents/、bindings.json（与插件 Host 共用同一份数据）。
//
// 用法（在任意目录）：
//   node "~/dsh-plugins/dsh-session-groups/agent-cli.mjs" <command> [options]
//
// 命令：
//   pipelines                                   管线注册表（id / 名称 / 数据根）
//   list [--pipeline <id>] [--json]             列出全部 Agent
//   show <id|名称> [--json]                     查看某个 Agent（含 SOUL.md / MEMORY.md 全文）
//   create --name <名> [--emoji X] [--description D] [--pipeline <id>] [--parent <id|名称>]
//          [--soul-file <路径>] [--memory-file <路径>] [--soul <文本>] [--memory <文本>]
//   update <id|名称> [--name ...] [--emoji ...] [--description ...] [--pipeline ...]
//          [--soul-file <路径>] [--memory-file <路径>] [--soul <文本>] [--memory <文本>]
//   remove <id|名称>                            删除 Agent（同时解除它的所有会话绑定）
//   bind --session <会话> --agent <id|名称|none> [--force]
//                                               把任意会话绑定到某个 Agent（--agent none = 解绑）
//                                               会话可写：完整 session id / id 前缀 / 标题片段
//   resolve --session <会话> [--json]           查看某会话当前生效的 Agent（含父会话继承）
//   sessions [--agent <id|名称>] [--pipeline <id>] [--limit N] [--all] [--json]
//                                               列出会话及其绑定的 Agent
//
// 说明：
//   - 想「给当前会话绑定」最省事的方式是在会话里调用 agent_admin 工具（action=bind）；
//     本 CLI 的 bind 额外支持指定**其它会话**（跨会话绑定、给新会话挂角色）。
//   - 管线边界：带 pipeline 的 Agent 只能被绑定到「当前未绑定/当前 Agent 同管线」的会话；
//     跨管线会拒绝（--force 可强制，仅限用户明确要求时）。
//   - 用 `--json` 输出机器可读结果；退出码 0 成功 / 2 参数或业务错误。

import fs from 'node:fs'
import os from 'node:os'
import path from 'node:path'
import zlib from 'node:zlib'
import { createAgentStore } from './agent-store.js'
import { PIPELINES, SELECTION_LABEL, normalizePipelineId, pipelineById, pipelineIdForGroupName } from './pipelines.js'

const DSH_HOME = process.env.DSH_HOME || process.env.DSH_CONFIG_DIR || path.join(os.homedir(), '.dsh')
const STORAGES = path.join(DSH_HOME, 'storages')
const GROUPS_DIR = path.join(STORAGES, 'session-groups')
const PROJ_DIR = path.join(STORAGES, 'session_projcache', 'sessions')
const WORKSPACE_FILE = path.join(STORAGES, 'workspace.json')
const SESSIONS_DIR = path.join(DSH_HOME, 'sessions')

const store = createAgentStore({ home: DSH_HOME, root: GROUPS_DIR })

// ---------------------------------- 参数解析 ----------------------------------

function parseArgv(argv) {
  const positional = []
  const flags = {}
  for (let i = 0; i < argv.length; i++) {
    const a = argv[i]
    if (a === '--json') {
      flags.json = true
    } else if (a === '--force' || a === '--all' || a === '--yes' || a === '-f' || a === '-y') {
      flags[a.replace(/^-+/, '')] = true
    } else if (a.startsWith('--')) {
      const eq = a.indexOf('=')
      if (eq > 0) {
        flags[a.slice(2, eq)] = a.slice(eq + 1)
      } else {
        const key = a.slice(2)
        const next = argv[i + 1]
        if (next !== undefined && !next.startsWith('--')) {
          flags[key] = next
          i++
        } else {
          flags[key] = true
        }
      }
    } else {
      positional.push(a)
    }
  }
  return { positional, flags }
}

function fail(message, code = 2) {
  console.error(`错误：${message}`)
  process.exit(code)
}

function readTextFile(p) {
  const abs = path.resolve(process.cwd(), String(p))
  try {
    return fs.readFileSync(abs, 'utf8')
  } catch {
    fail(`读不到文件：${abs}`)
  }
}

// ---------------------------------- Agent 解析 ----------------------------------

function resolveAgentRef(ref) {
  const key = String(ref || '').trim()
  if (!key) return null
  const byId = store.get(key)
  if (byId) return byId
  const lower = key.toLowerCase()
  const byName = store.list().find((a) => a.name === key || a.name.toLowerCase() === lower)
  if (!byName) return null
  // list() 只带元数据；按名称命中后要重读全文（SOUL / MEMORY）
  return store.get(byName.id) || byName
}

function requireAgent(ref, what = 'Agent') {
  if (!String(ref || '').trim()) fail(`缺少${what}（传 id 或名称）`)
  const a = resolveAgentRef(ref)
  if (!a) fail(`找不到${what}：${ref}（用 list 查看现有 Agent）`)
  return a
}

function pipeLabel(id) {
  const p = pipelineById(id)
  return p ? `${p.emoji ? p.emoji + ' ' : ''}${p.name}（${p.id}）` : String(id || '')
}

// ---------------------------------- 会话读取 ----------------------------------

function readJsonFile(file, fallback) {
  try {
    return JSON.parse(fs.readFileSync(file, 'utf8'))
  } catch {
    return fallback
  }
}

function pickProj(id) {
  const doc = readJsonFile(path.join(PROJ_DIR, `${id}.json`), null)
  if (!doc || !doc.record) return null
  const record = doc.record
  const rows = record.rows && typeof record.rows === 'object' ? record.rows : {}
  const identity = record.identity && typeof record.identity === 'object' ? record.identity : {}
  const val = (name) => {
    const r = rows[name]
    return r && typeof r === 'object' && 'val' in r ? r.val : undefined
  }
  const titleInput = val('titleInput')
  const sessionListMeta = val('sessionListMetadata')
  const timeContext = val('timeContext')
  const title =
    String(val('title') || '').trim() ||
    String((titleInput && titleInput.first && titleInput.first.text) || '').trim() ||
    '(未命名会话)'
  const updatedAt =
    Number(sessionListMeta && sessionListMeta.lastPromptAt) ||
    Number(timeContext && timeContext.lastMessageTime) ||
    Number(identity.createdAt) ||
    0
  return { id, title, cwd: String(identity.cwd || ''), updatedAt }
}

let sessionRowsCache = null
function allSessionRows() {
  if (sessionRowsCache) return sessionRowsCache
  const rows = []
  try {
    for (const f of fs.readdirSync(PROJ_DIR)) {
      if (!f.toLowerCase().endsWith('.json')) continue
      const id = f.replace(/\.json$/i, '')
      const row = pickProj(id)
      if (row) rows.push(row)
    }
  } catch {
    /* 没有投影缓存时返回空列表 */
  }
  rows.sort((a, b) => b.updatedAt - a.updatedAt)
  sessionRowsCache = rows
  return rows
}

function archivedSet() {
  const doc = readJsonFile(WORKSPACE_FILE, null)
  const ids = doc && doc.global && Array.isArray(doc.global.archivedSessionIds) ? doc.global.archivedSessionIds : []
  return new Set(ids.map(String))
}

// 会话在 projcache 里的 id 可能带/不带 session- 前缀，这里做双向变体。
function idVariants(id) {
  const s = String(id || '').trim()
  const out = new Set([s])
  if (s.startsWith('session-')) out.add(s.slice('session-'.length))
  else out.add(`session-${s}`)
  return [...out].filter(Boolean)
}

// 读会话文件头（zstd 流式，只解首行）：拿到 parentSession 等血缘信息。
let sessionDirMap = null
function sessionDirOf(id) {
  if (!sessionDirMap) {
    sessionDirMap = new Map()
    try {
      for (const cwdKey of fs.readdirSync(SESSIONS_DIR)) {
        const cwdPath = path.join(SESSIONS_DIR, cwdKey)
        let entries = []
        try {
          entries = fs.readdirSync(cwdPath, { withFileTypes: true })
        } catch {
          continue
        }
        for (const ent of entries) {
          if (!ent.isDirectory()) continue
          const file = path.join(cwdPath, ent.name, 'session.v4.jsonl.zstd')
          if (!fs.existsSync(file)) continue
          for (const v of idVariants(ent.name)) {
            if (!sessionDirMap.has(v)) sessionDirMap.set(v, file)
          }
        }
      }
    } catch {
      /* ignore */
    }
  }
  for (const v of idVariants(id)) {
    const hit = sessionDirMap.get(v)
    if (hit) return hit
  }
  return null
}

const headerCache = new Map()
function readSessionHeader(id) {
  for (const v of idVariants(id)) {
    if (headerCache.has(v)) return headerCache.get(v)
  }
  const file = sessionDirOf(id)
  if (!file) return null
  const header = readHeaderSync(file)
  if (header) {
    for (const v of idVariants(header.id || id)) headerCache.set(v, header)
    return header
  }
  return null
}

function readHeaderSync(file) {
  let out = ''
  try {
    const fd = fs.openSync(file, 'r')
    const buf = Buffer.alloc(16384)
    const n = fs.readSync(fd, buf, 0, buf.length, 0)
    fs.closeSync(fd)
    const d = zlib.createZstdDecompress()
    return decompressUntilNewline(d, buf.subarray(0, n))
  } catch {
    return null
  }
  function decompressUntilNewline(stream, chunk) {
    let done = false
    let text = ''
    const finish = () => {
      if (done) return null
      done = true
      try {
        stream.destroy()
      } catch {
        /* ignore */
      }
      const line = text.split('\n')[0]
      try {
        return JSON.parse(line)
      } catch {
        return null
      }
    }
    try {
      stream.on('data', (c) => {
        text += c.toString('utf8')
        if (text.includes('\n')) finish()
      })
      stream.on('error', () => {
        finish()
      })
      stream.on('end', () => {
        finish()
      })
      stream.write(chunk)
      stream.end()
    } catch {
      return null
    }
    return null
  }
}

function listSessionRows() {
  return allSessionRows()
}

function resolveSessionRef(ref) {
  const key = String(ref || '').trim()
  if (!key) fail('缺少 --session（会话 id / id 前缀 / 标题片段）')
  const rows = listSessionRows()
  // 1) 精确 id
  let hit = rows.find((r) => r.id === key)
  if (hit) return hit
  // 2) id 前缀（含/不含 session- 前缀）
  const keys = new Set(idVariants(key))
  const pref = rows.filter((r) => [...keys].some((k) => r.id === k || r.id.startsWith(k)))
  if (pref.length === 1) return pref[0]
  // 3) 标题精确 / 片段
  const lower = key.toLowerCase()
  const exactTitle = rows.filter((r) => r.title.toLowerCase() === lower)
  if (exactTitle.length === 1) return exactTitle[0]
  const byTitle = rows.filter((r) => r.title.toLowerCase().includes(lower))
  const candidates = (pref.length > 1 ? pref : byTitle)
  if (candidates.length === 1) return candidates[0]
  if (candidates.length > 1) {
    const lines = candidates.slice(0, 10).map((r) => `  - ${r.id} · ${r.title}`)
    fail(`会话匹配到 ${candidates.length} 个，请用完整 session id 指定：\n${lines.join('\n')}`)
  }
  fail(`找不到会话：${key}（用 sessions 命令查看会话列表）`)
}

// 会话当前生效的 Agent：直接绑定 → 沿 parentSession 向上继承（读 session 文件头）。
function resolveSessionAgent(sessionId) {
  const b = store.bindings()
  let cur = String(sessionId || '').trim()
  const seen = new Set()
  let depth = 0
  while (cur && !seen.has(cur) && depth < 12) {
    seen.add(cur)
    let boundAgentId = ''
    for (const v of idVariants(cur)) {
      if (b[v]) {
        boundAgentId = b[v]
        break
      }
    }
    if (boundAgentId) {
      const meta = store.get(boundAgentId)
      if (meta) return { agent: meta, via: depth === 0 ? 'bind' : 'inherit', boundSession: cur }
    }
    const header = depth === 0 ? readSessionHeader(cur) : readSessionHeader(cur)
    const parent = header && header.parentSession ? String(header.parentSession) : ''
    if (!parent) break
    cur = parent
    depth += 1
  }
  return null
}

// ---------------------------------- 命令实现 ----------------------------------

// 未绑定会话的管线归属：看它（或父会话）落在哪个侧栏分组里，按分组名映射管线。
function sessionGroupPipeline(sessionId, depth = 0) {
  const id = String(sessionId || '').trim()
  if (!id || depth > 8) return ''
  let groups = []
  try {
    const j = JSON.parse(fs.readFileSync(path.join(GROUPS_DIR, 'config.json'), 'utf8'))
    const cfg = (j && j.config) || j || {}
    groups = Array.isArray(cfg.groups) ? cfg.groups : []
  } catch {
    return ''
  }
  const ids = new Set(idVariants(id))
  const hit = (g) => {
    if (!g || typeof g !== 'object') return ''
    if (Array.isArray(g.sessionIds) && g.sessionIds.some((s) => ids.has(String(s)))) return pipelineIdForGroupName(g.name)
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
  try {
    const header = readSessionHeader(id)
    const parent = header && header.parentSession ? String(header.parentSession) : ''
    return parent ? sessionGroupPipeline(parent, depth + 1) : ''
  } catch {
    return ''
  }
}

function groupNameOf(sessionId) {
  const id = String(sessionId || '').trim()
  if (!id) return ''
  try {
    const j = JSON.parse(fs.readFileSync(path.join(GROUPS_DIR, 'config.json'), 'utf8'))
    const cfg = (j && j.config) || j || {}
    const ids = new Set(idVariants(id))
    const hit = (g) => {
      if (!g || typeof g !== 'object') return ''
      if (Array.isArray(g.sessionIds) && g.sessionIds.some((s) => ids.has(String(s)))) return String(g.name || '')
      for (const child of Array.isArray(g.children) ? g.children : []) {
        const r = hit(child)
        if (r) return r
      }
      return ''
    }
    for (const g of Array.isArray(cfg.groups) ? cfg.groups : []) {
      const r = hit(g)
      if (r) return r
    }
  } catch {
    /* ignore */
  }
  return ''
}

function cmdPipelines(flags) {
  const rows = PIPELINES.map((p) => ({
    id: p.id,
    name: p.name,
    emoji: p.emoji,
    description: p.description,
    roots: p.roots.map((r) => (r.base === 'sel' ? `${SELECTION_LABEL}\\${r.rel}` : r.rel)),
  }))
  if (flags.json) return printJson(rows)
  console.log('管线注册表（Agent 的 pipeline 字段取值；空=通用不限制）：')
  for (const p of rows) {
    console.log(`- ${p.id} · ${p.emoji} ${p.name}`)
    console.log(`    ${p.description}`)
    console.log(`    数据根：${p.roots.join('；')}`)
  }
}

function cmdList(flags) {
  const pipe = flags.pipeline !== undefined ? normalizePipelineId(flags.pipeline) : ''
  if (flags.pipeline !== undefined && String(flags.pipeline).trim() && !pipe) fail(`未知管线：${flags.pipeline}`)
  const all = store.list()
  const list = pipe ? all.filter((a) => a.pipeline === pipe) : all
  const bindings = store.bindings()
  const counts = {}
  for (const aid of Object.values(bindings)) counts[aid] = (counts[aid] || 0) + 1
  if (flags.json) {
    return printJson(list.map((a) => ({ ...a, boundSessions: counts[a.id] || 0 })))
  }
  if (!list.length) {
    console.log('还没有任何 Agent。用 create 新建，或让用户/会话调用 agent_admin create。')
    return
  }
  console.log(`现有 Agent（${list.length}）：`)
  for (const a of list) {
    const bits = [`- ${a.id} · ${a.emoji ? a.emoji + ' ' : ''}${a.name}`]
    if (a.description) bits.push(`— ${a.description}`)
    if (a.pipeline) bits.push(`[管线 ${pipeLabel(a.pipeline)}]`)
    if (a.parentAgentId) bits.push(`（上级 ${a.parentAgentId}）`)
    if (counts[a.id]) bits.push(`（${counts[a.id]} 个会话绑定）`)
    console.log(bits.join(' '))
  }
}

function cmdShow(ref, flags) {
  const a = requireAgent(ref)
  if (flags.json) return printJson(a)
  console.log(`# ${a.emoji ? a.emoji + ' ' : ''}${a.name}（${a.id}）`)
  console.log(`简介：${a.description || '（无）'}`)
  console.log(`管线：${a.pipeline ? pipeLabel(a.pipeline) : '通用（不限制）'}`)
  console.log(`上级：${a.parentAgentId || '（无）'}`)
  const b = store.bindings()
  const bound = Object.keys(b).filter((sid) => b[sid] === a.id)
  console.log(`绑定会话（${bound.length}）：${bound.length ? bound.join(', ') : '（无）'}`)
  console.log(`\n----- SOUL.md -----\n${a.soul}\n----- MEMORY.md -----\n${a.memory}`)
}

function textFromFlags(flags, kind) {
  // kind: 'soul' | 'memory'
  const fileKey = kind === 'soul' ? 'soul-file' : 'memory-file'
  const textKey = kind
  if (typeof flags[fileKey] === 'string') return readTextFile(flags[fileKey])
  if (typeof flags[textKey] === 'string') return flags[textKey]
  return undefined
}

function cmdCreate(positional, flags) {
  const name = typeof flags.name === 'string' ? flags.name : positional[1]
  if (!name || !String(name).trim()) fail('create 需要 --name <名称>')
  let pipeline = ''
  if (flags.pipeline !== undefined) {
    const raw = String(flags.pipeline || '').trim()
    pipeline = normalizePipelineId(raw)
    if (raw && !pipeline) fail(`未知管线：${raw}（用 pipelines 查看）`)
  }
  const parent = flags.parent ? requireAgent(flags.parent, '上级 Agent') : null
  const soul = textFromFlags(flags, 'soul')
  const memory = textFromFlags(flags, 'memory')
  let agent
  try {
    agent = store.create({
      name,
      description: typeof flags.description === 'string' ? flags.description : '',
      emoji: typeof flags.emoji === 'string' ? flags.emoji : '',
      pipeline,
      parentAgentId: parent ? parent.id : null,
      soul,
      memory,
    })
  } catch (error) {
    fail(String(error && error.message ? error.message : error))
  }
  if (flags.json) return printJson(agent)
  console.log(`已创建 Agent：${agent.id} · ${agent.name}${agent.pipeline ? `（管线 ${pipeLabel(agent.pipeline)}）` : ''}`)
  console.log('下一步：用 bind --session <会话> --agent <id|名称> 绑定会话；或让会话内调用 agent_admin list 确认。')
}

function cmdUpdate(positional, flags) {
  const ref = positional[1] || (typeof flags.id === 'string' ? flags.id : '')
  const target = requireAgent(ref, '要修改的 Agent')
  const patch = {}
  for (const k of ['name', 'description', 'emoji']) {
    if (typeof flags[k] === 'string') patch[k] = flags[k]
  }
  if (flags.pipeline !== undefined) {
    const raw = String(flags.pipeline || '').trim()
    const pipe = normalizePipelineId(raw)
    if (raw && !pipe) fail(`未知管线：${raw}（用 pipelines 查看）`)
    patch.pipeline = pipe
  }
  if (flags.parent !== undefined) {
    patch.parentAgentId = flags.parent && flags.parent !== 'none' && flags.parent !== '' ? requireAgent(flags.parent, '上级 Agent').id : null
  }
  const soul = textFromFlags(flags, 'soul')
  if (soul !== undefined) patch.soul = soul
  const memory = textFromFlags(flags, 'memory')
  if (memory !== undefined) patch.memory = memory
  if (!Object.keys(patch).length) fail('没有要改的字段（可传 --name / --description / --emoji / --pipeline / --soul-file / --memory-file）')
  let next
  try {
    next = store.update(target.id, patch)
  } catch (error) {
    fail(String(error && error.message ? error.message : error))
  }
  if (!next) fail(`更新失败：${target.id}`)
  if (flags.json) return printJson(next)
  console.log(`已更新 Agent：${next.id} · ${next.name}。已绑定会话的下一轮起生效。`)
}

function cmdRemove(positional, flags) {
  const target = requireAgent(positional[1], '要删除的 Agent')
  const bound = store.sessionsOf(target.id)
  const ok = store.remove(target.id)
  if (!ok) fail(`删除失败：${target.id}`)
  if (flags.json) return printJson({ ok: true, removed: target.id, unboundSessions: bound })
  console.log(`已删除 Agent：${target.id} · ${target.name}`)
  if (bound.length) console.log(`同时解除了 ${bound.length} 个会话的绑定：${bound.join(', ')}`)
}

function cmdBind(positional, flags) {
  const ref = typeof flags.session === 'string' ? flags.session : positional[1]
  const sess = resolveSessionRef(ref)
  const rawAgent = flags.agent !== undefined ? flags.agent : flags.agentId !== undefined ? flags.agentId : positional[2]
  const agentRef = rawAgent === undefined ? '' : String(rawAgent || '').trim()
  const bindings = store.bindings()
  if (!agentRef || agentRef === 'none' || agentRef === '-' || agentRef === 'null') {
    for (const v of idVariants(sess.id)) delete bindings[v]
    store.bind(sess.id, null)
    if (flags.json) return printJson({ ok: true, sessionId: sess.id, agentId: null })
    console.log(`已解除会话 ${sess.id}（${sess.title}）的 Agent 绑定。`)
    return
  }
  const target = requireAgent(agentRef, '要绑定的 Agent')
  const targetPipe = normalizePipelineId(target.pipeline)
  // 目标会话当前生效的管线：已绑定 Agent（含父会话继承）优先；未绑定则按会话所在分组名推断。
  const cur = resolveSessionAgent(sess.id)
  const curPipe = cur ? normalizePipelineId(cur.agent.pipeline) : ''
  const hintPipe = curPipe ? '' : sessionGroupPipeline(sess.id)
  const effectivePipe = curPipe || hintPipe
  if (effectivePipe && targetPipe && effectivePipe !== targetPipe && !flags.force) {
    const why = cur
      ? `（Agent「${cur.agent.name}」${cur.via === 'inherit' ? '，继承自父会话' : ''}）`
      : `（按所在分组「${groupNameOf(sess.id) || '未知'}」推断）`
    fail(
      `跨管线绑定被拒绝：会话 ${sess.id}（${sess.title}）当前属于「${pipeLabel(effectivePipe)}」管线` +
        `${why}，` +
        `不能改绑到「${pipeLabel(targetPipe)}」管线的 Agent「${target.name}」。` +
        `确需强制时加 --force（请先征得用户同意）。`,
    )
  }
  store.bind(sess.id, target.id)
  if (flags.json) {
    return printJson({ ok: true, sessionId: sess.id, title: sess.title, agentId: target.id, agentName: target.name, forced: Boolean(effectivePipe && targetPipe && effectivePipe !== targetPipe) })
  }
  console.log(`已把会话 ${sess.id}（${sess.title}）绑定到 Agent：${target.emoji ? target.emoji + ' ' : ''}${target.name}（${target.id}）。`)
  console.log('下一轮 / 新会话起注入该角色。解除：bind --session <id> --agent none')
}

function cmdResolve(positional, flags) {
  const ref = typeof flags.session === 'string' ? flags.session : positional[1]
  const sess = resolveSessionRef(ref)
  const found = resolveSessionAgent(sess.id)
  const direct = store.bindings()
  const directAgent = idVariants(sess.id).map((v) => direct[v]).find(Boolean) || null
  const payload = {
    sessionId: sess.id,
    title: sess.title,
    directAgentId: directAgent,
    effectiveAgent: found ? { id: found.agent.id, name: found.agent.name, pipeline: found.agent.pipeline, via: found.via } : null,
    pipelineHint: found ? '' : sessionGroupPipeline(sess.id),
  }
  if (flags.json) return printJson(payload)
  if (!found) {
    const hint = payload.pipelineHint
    console.log(`会话 ${sess.id}（${sess.title}）：未绑定 Agent${hint ? `（按分组推断属于「${pipeLabel(hint)}」管线）` : ''}`)
    return
  }
  console.log(
    `会话 ${sess.id}（${sess.title}）→ ${found.agent.emoji ? found.agent.emoji + ' ' : ''}${found.agent.name}（${found.agent.id}）` +
      `${found.via === 'inherit' ? `，继承自父会话 ${found.boundSession}` : '，直接绑定'}` +
      `${found.agent.pipeline ? `；管线 ${pipeLabel(found.agent.pipeline)}` : ''}`,
  )
}

function cmdSessions(flags) {
  const archived = archivedSet()
  const limit = Number(flags.limit) > 0 ? Number(flags.limit) : 20
  let rows = listSessionRows()
  if (flags.agent !== undefined) {
    const target = requireAgent(flags.agent)
    rows = rows.filter((r) => {
      const cur = resolveSessionAgent(r.id)
      return cur && cur.agent.id === target.id
    })
  }
  if (flags.pipeline !== undefined) {
    const pipe = normalizePipelineId(flags.pipeline)
    if (!pipe) fail(`未知管线：${flags.pipeline}`)
    rows = rows.filter((r) => {
      const cur = resolveSessionAgent(r.id)
      return cur && normalizePipelineId(cur.agent.pipeline) === pipe
    })
  }
  if (!flags.all) rows = rows.filter((r) => !archived.has(r.id))
  const total = rows.length
  const sliced = rows.slice(0, limit)
  const out = sliced.map((r) => {
    const cur = resolveSessionAgent(r.id)
    return {
      id: r.id,
      title: r.title,
      archived: archived.has(r.id),
      updatedAt: r.updatedAt,
      agent: cur ? { id: cur.agent.id, name: cur.agent.name, pipeline: cur.agent.pipeline, via: cur.via } : null,
    }
  })
  if (flags.json) return printJson(out)
  if (!out.length) {
    console.log('没有匹配的会话。')
    return
  }
  for (const r of out) {
    const when = r.updatedAt ? new Date(r.updatedAt).toISOString().slice(5, 16).replace('T', ' ') : '--'
    const who = r.agent ? `${r.agent.name}${r.agent.pipeline ? ` [${r.agent.pipeline}]` : ''}${r.agent.via === 'inherit' ? '（继承）' : ''}` : '未绑定'
    console.log(`- ${r.id} · ${r.title} — ${who} · ${when}${r.archived ? ' · 已归档' : ''}`)
  }
  if (total > out.length) console.log(`… 共 ${total} 条，仅显示最近 ${out.length} 条（--limit 调整 / --all 含归档）`)
}

function printJson(value) {
  console.log(JSON.stringify(value, null, 2))
}

function usage() {
  console.log(`dsh-session-groups Agent CLI —— 给其它会话/脚本用的 Agent 定义与绑定接口

用法：node agent-cli.mjs <command> [options]

  pipelines                                   管线注册表
  list [--pipeline <id>] [--json]             列出 Agent
  show <id|名称> [--json]                     查看 Agent（含 SOUL / MEMORY）
  create --name <名> [--emoji X] [--description D] [--pipeline <id>] [--parent <id|名称>]
         [--soul-file <路径>] [--memory-file <路径>] [--soul <文本>] [--memory <文本>]
  update <id|名称> [同上修改项]
  remove <id|名称>
  bind --session <会话> --agent <id|名称|none> [--force]
  resolve --session <会话> [--json]
  sessions [--agent <id|名称>] [--pipeline <id>] [--limit N] [--all] [--json]

示例：
  node agent-cli.mjs list
  node agent-cli.mjs create --name "研究员" --emoji 🔍 --pipeline content --parent "总控" \\
       --soul-file .\\researcher.soul.md --memory-file .\\researcher.memory.md
  node agent-cli.mjs bind --session "整理本周资料" --agent "研究员"
   node agent-cli.mjs bind --session 0123abcd --agent none
   node agent-cli.mjs resolve --session 0123abcd
  node agent-cli.mjs sessions --agent "研究员"
`)
}

async function main() {
  const { positional, flags } = parseArgv(process.argv.slice(2))
  const command = positional[0]
  if (!command || command === 'help' || command === '--help' || command === '-h') {
    usage()
    return
  }
  switch (command) {
    case 'pipelines':
      cmdPipelines(flags)
      break
    case 'list':
      cmdList(flags)
      break
    case 'show':
      cmdShow(positional[1], flags)
      break
    case 'create':
      cmdCreate(positional, flags)
      break
    case 'update':
      cmdUpdate(positional, flags)
      break
    case 'remove':
      cmdRemove(positional, flags)
      break
    case 'bind':
      cmdBind(positional, flags)
      break
    case 'resolve':
      cmdResolve(positional, flags)
      break
    case 'sessions':
      cmdSessions(flags)
      break
    default:
      fail(`未知命令：${command}（用 help 查看用法）`)
  }
}

main().catch((error) => fail(String(error && error.stack ? error.stack : error)))
