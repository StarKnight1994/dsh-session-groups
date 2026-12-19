// dsh-session-groups · Agent 存储（Host 侧）
// 一个「Agent」= 一份可固化的角色：SOUL.md（固化逻辑 / 职责 / 流程）
// + MEMORY.md（跨会话共享的长期记忆）+ agent.json（名字 / 描述 / 血缘）。
// 会话通过 bindings.json 绑定到某个 Agent；未绑定的子会话沿 parentSession 继承。
// 全部落在 <DSH_HOME>/storages/session-groups/ 下，不碰 DSH 自身文件。

import fs from 'node:fs'
import os from 'node:os'
import path from 'node:path'
import { randomBytes } from 'node:crypto'

export const DEFAULT_SOUL = `# SOUL.md · 固化逻辑

> 这里写这个 Agent **稳定不变**的职责、流程、判断标准与输出规范。
> 每次新会话都会把它注入系统提示词，所以请写成「长期有效」的规则，而不是一次性的任务描述。

## 我是谁 / 我负责什么

（待填写）

## 我的固定流程

（待填写）

## 我的判断标准 / 红线

（待填写）
`

export const DEFAULT_MEMORY = `# MEMORY.md · 长期记忆

> 这里写这个 Agent 跨会话共享的记忆：关键结论、踩过的坑、待办、稳定事实。
> 下次开会话时会一并注入；由 Agent 自己或用户随时增删。
`

function agentDirName(id) {
  return String(id || '').replace(/[^a-zA-Z0-9_-]/g, '')
}

function nowIso(now) {
  return new Date(now()).toISOString()
}

export function createAgentStore(options = {}) {
  const home =
    options.home || process.env.DSH_HOME || process.env.DSH_CONFIG_DIR || path.join(os.homedir(), '.dsh')
  const base = options.root || path.join(home, 'storages', 'session-groups')
  const agentsDir = path.join(base, 'agents')
  const bindingsFile = path.join(base, 'bindings.json')
  const inboxDir = path.join(base, 'inbox')
  const now = typeof options.now === 'function' ? options.now : () => Date.now()

  function ensureDir(dir) {
    fs.mkdirSync(dir, { recursive: true })
  }

  function readText(file, fallback = '') {
    try {
      return fs.readFileSync(file, 'utf8')
    } catch {
      return fallback
    }
  }

  function writeText(file, value) {
    ensureDir(path.dirname(file))
    const tmp = `${file}.tmp-${process.pid}-${Date.now()}`
    fs.writeFileSync(tmp, String(value ?? ''), 'utf8')
    try {
      fs.renameSync(tmp, file)
    } catch {
      fs.writeFileSync(file, String(value ?? ''), 'utf8')
      try {
        fs.unlinkSync(tmp)
      } catch {
        /* ignore */
      }
    }
  }

  function readJson(file, fallback) {
    try {
      return JSON.parse(fs.readFileSync(file, 'utf8'))
    } catch {
      return fallback
    }
  }

  function writeJson(file, value) {
    writeText(file, JSON.stringify(value, null, 2))
  }

  // ------------------------------- agents -------------------------------

  function agentPaths(id) {
    const dir = path.join(agentsDir, agentDirName(id))
    return {
      dir,
      meta: path.join(dir, 'agent.json'),
      soul: path.join(dir, 'SOUL.md'),
      memory: path.join(dir, 'MEMORY.md'),
    }
  }

  function normalizeId(id) {
    const s = String(id || '').trim()
    return s.startsWith('ag-') ? s : s ? `ag-${s}` : ''
  }

  function uniqueName(name, exceptId) {
    const target = String(name || '').trim().toLowerCase()
    return list().some((a) => a.id !== exceptId && a.name.toLowerCase() === target)
  }

  function readMeta(id) {
    const p = agentPaths(id)
    const meta = readJson(p.meta, null)
    if (!meta || typeof meta !== 'object') return null
    return meta
  }

  function list() {
    let entries = []
    try {
      entries = fs.readdirSync(agentsDir, { withFileTypes: true })
    } catch {
      return []
    }
    const agents = []
    for (const ent of entries) {
      if (!ent.isDirectory()) continue
      const meta = readMeta(ent.name)
      if (!meta || !meta.id) continue
      agents.push({
        id: meta.id,
        name: String(meta.name || meta.id),
        description: String(meta.description || ''),
        emoji: String(meta.emoji || ''),
        pipeline: String(meta.pipeline || ''),
        parentAgentId: meta.parentAgentId || null,
        createdAt: Number(meta.createdAt) || 0,
        updatedAt: Number(meta.updatedAt) || 0,
      })
    }
    agents.sort((a, b) => a.createdAt - b.createdAt || a.name.localeCompare(b.name))
    return agents
  }

  function get(id) {
    const meta = readMeta(normalizeId(id))
    if (!meta) return null
    const p = agentPaths(meta.id)
    return {
      ...meta,
      soul: readText(p.soul, DEFAULT_SOUL),
      memory: readText(p.memory, DEFAULT_MEMORY),
    }
  }

  function create(input = {}) {
    const name = String(input.name || '').trim().slice(0, 80)
    if (!name) throw new Error('Agent 名称不能为空')
    if (uniqueName(name)) throw new Error(`Agent 名称已存在：${name}`)
    const id = `ag-${randomBytes(4).toString('hex')}`
    const stamp = now()
    const meta = {
      id,
      name,
      description: String(input.description || '').trim().slice(0, 500),
      emoji: String(input.emoji || '').trim().slice(0, 8),
      pipeline: String(input.pipeline || '').trim(),
      parentAgentId: input.parentAgentId ? normalizeId(input.parentAgentId) : null,
      createdAt: stamp,
      updatedAt: stamp,
    }
    if (meta.parentAgentId && !readMeta(meta.parentAgentId)) meta.parentAgentId = null
    const p = agentPaths(id)
    ensureDir(p.dir)
    writeJson(p.meta, meta)
    writeText(p.soul, input.soul ? String(input.soul) : DEFAULT_SOUL)
    writeText(p.memory, input.memory ? String(input.memory) : DEFAULT_MEMORY)
    return get(id)
  }

  function update(id, patch = {}) {
    const cur = readMeta(normalizeId(id))
    if (!cur) return null
    const p = agentPaths(cur.id)
    const next = { ...cur }
    if (typeof patch.name === 'string' && patch.name.trim()) {
      const name = patch.name.trim().slice(0, 80)
      if (uniqueName(name, cur.id)) throw new Error(`Agent 名称已存在：${name}`)
      next.name = name
    }
    if (typeof patch.description === 'string') next.description = patch.description.trim().slice(0, 500)
    if (typeof patch.emoji === 'string') next.emoji = patch.emoji.trim().slice(0, 8)
    if (typeof patch.pipeline === 'string') next.pipeline = patch.pipeline.trim()
    if ('parentAgentId' in patch) {
      const pid = patch.parentAgentId ? normalizeId(patch.parentAgentId) : null
      next.parentAgentId = pid && readMeta(pid) && pid !== cur.id ? pid : null
    }
    if (typeof patch.soul === 'string') writeText(p.soul, patch.soul)
    if (typeof patch.memory === 'string') writeText(p.memory, patch.memory)
    next.updatedAt = now()
    writeJson(p.meta, next)
    return get(cur.id)
  }

  function remove(id) {
    const cur = readMeta(normalizeId(id))
    if (!cur) return false
    const p = agentPaths(cur.id)
    try {
      fs.rmSync(p.dir, { recursive: true, force: true })
    } catch {
      return false
    }
    // 清理绑定与收件箱
    const b = bindings()
    let changed = false
    for (const [sid, aid] of Object.entries(b)) {
      if (aid === cur.id) {
        delete b[sid]
        changed = true
      }
    }
    if (changed) writeJson(bindingsFile, b)
    try {
      fs.unlinkSync(inboxFile(cur.id))
    } catch {
      /* ignore */
    }
    return true
  }

  function appendMemory(id, text) {
    const cur = readMeta(normalizeId(id))
    if (!cur) return null
    const p = agentPaths(cur.id)
    const curText = readText(p.memory, DEFAULT_MEMORY)
    const add = String(text || '').trim()
    if (!add) return get(cur.id)
    const next = `${curText.replace(/\s*$/, '')}\n\n${add}\n`
    writeText(p.memory, next)
    cur.updatedAt = now()
    writeJson(p.meta, cur)
    return get(cur.id)
  }

  function writeSoul(id, text) {
    const cur = readMeta(normalizeId(id))
    if (!cur) return null
    const p = agentPaths(cur.id)
    writeText(p.soul, String(text ?? ''))
    cur.updatedAt = now()
    writeJson(p.meta, cur)
    return get(cur.id)
  }

  function appendSoul(id, text) {
    const cur = readMeta(normalizeId(id))
    if (!cur) return null
    const p = agentPaths(cur.id)
    const curText = readText(p.soul, DEFAULT_SOUL)
    const add = String(text || '').trim()
    if (!add) return get(cur.id)
    writeText(p.soul, `${curText.replace(/\s*$/, '')}\n\n${add}\n`)
    cur.updatedAt = now()
    writeJson(p.meta, cur)
    return get(cur.id)
  }

  function writeMemory(id, text) {
    const cur = readMeta(normalizeId(id))
    if (!cur) return null
    const p = agentPaths(cur.id)
    writeText(p.memory, String(text ?? ''))
    cur.updatedAt = now()
    writeJson(p.meta, cur)
    return get(cur.id)
  }

  // ------------------------------- bindings ------------------------------

  function bindings() {
    const b = readJson(bindingsFile, {})
    return b && typeof b === 'object' && !Array.isArray(b) ? b : {}
  }

  function bind(sessionId, agentId) {
    const sid = String(sessionId || '').trim()
    if (!sid) throw new Error('sessionId 不能为空')
    const b = bindings()
    if (agentId) {
      const aid = normalizeId(agentId)
      if (!readMeta(aid)) throw new Error(`Agent 不存在：${aid}`)
      b[sid] = aid
    } else {
      delete b[sid]
    }
    writeJson(bindingsFile, b)
    return b
  }

  function bindMany(sessionIds, agentId) {
    for (const sid of sessionIds || []) bind(sid, agentId)
    return bindings()
  }

  function sessionsOf(agentId) {
    const aid = normalizeId(agentId)
    const b = bindings()
    return Object.keys(b).filter((sid) => b[sid] === aid)
  }

  // 解析会话当前归属的 Agent：先看直接绑定，再沿 parentSession 向上继承。
  // parentOf(sessionId) 返回该会话的 parentSessionId（无则 null）。
  function agentForSession(sessionId, parentOf) {
    let cur = String(sessionId || '').trim()
    const seen = new Set()
    const b = bindings()
    let depth = 0
    while (cur && !seen.has(cur) && depth < 12) {
      seen.add(cur)
      const bound = b[cur]
      if (bound) {
        const meta = readMeta(bound)
        if (meta) return { agentId: meta.id, via: depth === 0 ? 'bind' : 'inherit' }
      }
      cur = typeof parentOf === 'function' ? parentOf(cur) || '' : ''
      depth += 1
    }
    return null
  }

  // ------------------------------- inbox ---------------------------------

  function inboxFile(agentId) {
    return path.join(inboxDir, `${agentDirName(agentId)}.json`)
  }

  function inbox(agentId) {
    const aid = normalizeId(agentId)
    const list = readJson(inboxFile(aid), [])
    return Array.isArray(list) ? list : []
  }

  function send({ to, from, fromSession, text }) {
    const aid = normalizeId(to)
    if (!readMeta(aid)) throw new Error(`Agent 不存在：${aid}`)
    const msg = {
      id: `msg-${Date.now().toString(36)}-${randomBytes(3).toString('hex')}`,
      from: String(from || 'unknown').slice(0, 80),
      fromSession: fromSession ? String(fromSession) : null,
      text: String(text || '').trim().slice(0, 8000),
      at: now(),
      read: false,
    }
    if (!msg.text) throw new Error('消息内容不能为空')
    const list = inbox(aid)
    list.push(msg)
    ensureDir(inboxDir)
    writeJson(inboxFile(aid), list.slice(-200))
    return msg
  }

  function ack(agentId, ids) {
    const aid = normalizeId(agentId)
    const list = inbox(aid)
    const want = ids === 'all' || ids == null ? null : new Set(Array.isArray(ids) ? ids.map(String) : [String(ids)])
    let changed = false
    for (const m of list) {
      if (want === null || want.has(m.id)) {
        if (!m.read) {
          m.read = true
          m.readAt = now()
          changed = true
        }
      }
    }
    if (changed) writeJson(inboxFile(aid), list)
    return { remaining: list.filter((m) => !m.read).length }
  }

  return {
    base,
    agentsDir,
    bindingsFile,
    inboxDir,
    list,
    get,
    create,
    update,
    remove,
    appendMemory,
    writeMemory,
    writeSoul,
    appendSoul,
    bindings,
    bind,
    bindMany,
    sessionsOf,
    agentForSession,
    inbox,
    send,
    ack,
  }
}
