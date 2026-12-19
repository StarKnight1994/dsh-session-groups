// dsh-session-groups · 管线（pipeline）注册表与边界判定
// 一条「管线」= 一套业务工作流及其独占的数据目录。Agent 可标记属于某条管线；
// 会话绑定到该 Agent 后，工具层会拦截「跨管线」的写文件、命令、Agent 通信与改绑，
// 避免不同管线的数据与流程互相污染、交叉处理。
//
// 仓库只带落地逻辑与「通用示例」；真实管线注册表放在本机运行时配置里（不进仓库）：
//   <DSH_HOME>/storages/session-groups/local.json
// 字段（都可选）：
//   workspaceRoot     工作区根；缺省时用 env DSH_WORKSPACE_ROOT 或 ~/dsh-workspace
//   selectionDir      可选「共享数据根」（相对工作区，默认 _external/selection）
//   pipelines[]       { id, name, emoji, description, roots:[{ base:'ws'|'sel', rel }] }
//   groupAliases      { pipelineId: [分组名别名...] }，用于按侧栏分组名推断未绑定会话的管线
//
// 说明：这里只做「边界」不碰 DSH 自身文件；路径按 Windows 大小写不敏感比较。

import { readFileSync } from 'node:fs'
import os from 'node:os'
import path from 'node:path'

const DSH_HOME =
  process.env.DSH_HOME || process.env.DSH_CONFIG_DIR || path.join(os.homedir(), '.dsh')

export const LOCAL_CONFIG_FILE =
  process.env.DSH_SESSION_GROUPS_LOCAL ||
  path.join(DSH_HOME, 'storages', 'session-groups', 'local.json')

const FALLBACK_PIPELINES = [
  {
    id: 'workspace',
    name: '工作区',
    emoji: '📁',
    description: '示例管线：把 data/workspace 设为独占数据目录；在 local.json 里按需替换。',
    roots: [{ base: 'ws', rel: 'data\\workspace' }],
  },
]

const FALLBACK_ALIASES = { workspace: ['工作区', 'workspace'] }

function cleanPipelines(list) {
  if (!Array.isArray(list)) return []
  const out = []
  for (const p of list) {
    if (!p || typeof p !== 'object') continue
    const id = String(p.id || '').trim().toLowerCase()
    if (!id) continue
    const roots = (Array.isArray(p.roots) ? p.roots : [])
      .filter((r) => r && typeof r === 'object' && typeof r.rel === 'string' && r.rel.trim())
      .map((r) => ({ base: r.base === 'sel' ? 'sel' : 'ws', rel: r.rel.trim() }))
    out.push({
      id,
      name: String(p.name || id),
      emoji: p.emoji ? String(p.emoji) : '📦',
      description: String(p.description || ''),
      roots,
    })
  }
  return out
}

function cleanAliases(map) {
  if (!map || typeof map !== 'object') return {}
  const out = {}
  for (const [k, v] of Object.entries(map)) {
    const key = String(k || '').trim().toLowerCase()
    if (!key || !Array.isArray(v)) continue
    const list = v.map((x) => String(x ?? '').trim()).filter(Boolean)
    if (list.length) out[key] = list
  }
  return out
}

function loadLocalConfig() {
  let raw = {}
  try {
    raw = JSON.parse(readFileSync(LOCAL_CONFIG_FILE, 'utf8'))
  } catch {
    raw = {}
  }
  if (!raw || typeof raw !== 'object') raw = {}
  const pipelines = cleanPipelines(raw.pipelines)
  const selectionDir = String(raw.selectionDir || '_external\\selection').trim() || '_external\\selection'
  const takeover = raw.takeover && typeof raw.takeover === 'object' ? raw.takeover : {}
  return {
    file: LOCAL_CONFIG_FILE,
    workspaceRoot: String(raw.workspaceRoot || '').trim(),
    selectionDir,
    pipelines: pipelines.length ? pipelines : FALLBACK_PIPELINES,
    groupAliases: pipelines.length ? cleanAliases(raw.groupAliases) : FALLBACK_ALIASES,
    wechatDefaultAgentName: String(raw.wechatDefaultAgentName || '').trim(),
    wechatWorkspaceRoot: String(raw.wechatWorkspaceRoot || '').trim(),
    customBackupCli: String(raw.customBackupCli || '').trim(),
    customBackupDir: String(raw.customBackupDir || '').trim(),
    takeover: {
      script: String(takeover.script || '').trim(),
      python: String(takeover.python || '').trim(),
      root: String(takeover.root || '').trim(),
    },
  }
}

// 本机运行时配置（来自 <DSH_HOME>/storages/session-groups/local.json；文件不存在时用通用示例）。
export const LOCAL = loadLocalConfig()

export const DEFAULT_WORKSPACE_ROOT =
  process.env.DSH_WORKSPACE_ROOT ||
  LOCAL.workspaceRoot ||
  path.join(os.homedir(), 'dsh-workspace')

// 每条管线：base 'ws' = 工作区根；'sel' = 共享数据根（workspaceRoot + selectionDir）。
// 共享目录（批次/参考/KB/工具/文档等）故意不归任何管线：所有管线只读共用。
export const PIPELINES = LOCAL.pipelines

// 分组名 → 管线：侧栏里的自定义分组名（如「管线A」）用来推断「未绑定会话」属于哪条管线，
// 这样把别的管线的 Agent 绑到一个还没绑过的会话时也能被拦住。大小写 / 空格 / 全半角不敏感。
const GROUP_ALIASES = LOCAL.groupAliases

// 相对工作区的共享数据根（如 `_external\selection`），用于目录展示。
export const SELECTION_LABEL = LOCAL.selectionDir.replace(/\//g, '\\').replace(/\\+$/, '')

function normName(s) {
  return String(s ?? '')
    .trim()
    .toLowerCase()
    .replace(/\s+/g, '')
}

export function pipelineIdForGroupName(name) {
  const key = normName(name)
  if (!key) return ''
  for (const p of PIPELINES) {
    if (normName(p.id) === key || normName(p.name) === key) return p.id
    const aliases = GROUP_ALIASES[p.id] || []
    if (aliases.some((a) => normName(a) === key)) return p.id
  }
  return ''
}

export function normalizePipelineId(value) {
  const s = String(value ?? '').trim().toLowerCase()
  if (!s) return ''
  return PIPELINES.some((p) => p.id === s) ? s : ''
}

export function pipelineById(id) {
  const key = normalizePipelineId(id)
  return key ? PIPELINES.find((p) => p.id === key) : null
}

export function pipelineCatalog() {
  return PIPELINES.map((p) => ({
    id: p.id,
    name: p.name,
    emoji: p.emoji,
    description: p.description,
    roots: p.roots.map((r) => (r.base === 'sel' ? `${SELECTION_LABEL}\\${r.rel}` : r.rel)),
  }))
}

export function normalizeWorkspaceRoot(root) {
  return path.resolve(String(root || DEFAULT_WORKSPACE_ROOT))
}

function normPath(p) {
  // Windows 路径大小写不敏感；统一小写、去尾部分隔符
  return path.resolve(p).replace(/[\\/]+$/, '').toLowerCase()
}

function basesOf(workspaceRoot) {
  const ws = normalizeWorkspaceRoot(workspaceRoot)
  const selParts = LOCAL.selectionDir.split(/[\\/]+/).filter(Boolean)
  return { ws, sel: path.join(ws, ...selParts) }
}

// 所有管线根的绝对路径（供判定与提示）
export function pipelineRoots(workspaceRoot) {
  const b = basesOf(workspaceRoot)
  const out = []
  for (const p of PIPELINES) {
    for (const r of p.roots) {
      const abs = path.resolve(r.base === 'sel' ? b.sel : b.ws, r.rel)
      out.push({ pipeline: p.id, name: p.name, abs, norm: normPath(abs) })
    }
  }
  return out
}

// 把一段路径文本（绝对 / 相对工作区 / 相对共享数据根）落到「某条管线的数据根」上。
// 返回 { pipeline, name, root, abs } 或 null（共享目录 / 未知路径）。
export function detectPipelineForPath(inputPath, options = {}) {
  const raw = String(inputPath || '').trim()
  if (!raw) return null
  const b = basesOf(options.workspaceRoot)
  const candidates = []
  if (path.isAbsolute(raw)) {
    candidates.push(path.resolve(raw))
  } else {
    if (options.cwd) candidates.push(path.resolve(options.cwd, raw))
    candidates.push(path.resolve(b.ws, raw))
    candidates.push(path.resolve(b.sel, raw))
  }
  const roots = pipelineRoots(options.workspaceRoot)
  let best = null
  for (const cand of candidates) {
    const c = normPath(cand)
    for (const r of roots) {
      if (c === r.norm || c.startsWith(r.norm + path.sep)) {
        if (!best || r.norm.length > best.root.norm.length) {
          best = { pipeline: r.pipeline, name: r.name, root: r.abs, abs: cand }
        }
      }
    }
  }
  return best
}

// 当前 Agent 属于 myPipeline 时，该路径是否落在别的管线根里；是则返回对方信息。
export function foreignPipelineForPath(inputPath, myPipeline, options = {}) {
  const mine = normalizePipelineId(myPipeline)
  if (!mine) return null
  const hit = detectPipelineForPath(inputPath, options)
  if (hit && hit.pipeline !== mine) return hit
  return null
}

// 命令文本里出现的、别的管线的目录标记（绝对路径 / 工作区相对 / 共享根相对 / 正反斜杠 / JSON 双反斜杠）。
export function pathMarkers(options = {}) {
  const b = basesOf(options.workspaceRoot)
  const out = []
  for (const r of pipelineRoots(options.workspaceRoot)) {
    const abs = r.abs.toLowerCase()
    const list = new Set()
    list.add(abs)
    list.add(abs.replace(/\\/g, '/'))
    // 相对工作区（如 _external\selection\data\alpha）
    if (abs.startsWith(b.ws.toLowerCase() + '\\')) list.add(abs.slice(b.ws.length + 1))
    // 相对共享数据根（如 data\alpha）；仅当不在「stores 下多个同类」这种歧义之外也用，太短的不放
    if (abs.startsWith(b.sel.toLowerCase() + '\\')) {
      list.add(abs.slice(b.sel.length + 1))
      // JSON / JS 字符串转义形式
      list.add(abs.slice(b.sel.length + 1).replace(/\\/g, '\\\\'))
    }
    for (const m of [...list]) {
      if (m.includes('\\')) {
        list.add(m.replace(/\\/g, '/'))
        list.add(m.replace(/\\/g, '\\\\'))
      }
    }
    for (const marker of list) {
      if (marker && marker.length >= 6) out.push({ pipeline: r.pipeline, name: r.name, marker })
    }
  }
  // 长标记优先，避免短标记遮蔽
  out.sort((a, b2) => b2.marker.length - a.marker.length)
  return out
}

// 命令文本是否命中别的管线根；命中返回该管线信息（含命中的标记）。
export function foreignPipelineForCommand(command, myPipeline, options = {}) {
  const mine = normalizePipelineId(myPipeline)
  if (!mine) return null
  const text = String(command || '').toLowerCase()
  if (!text) return null
  for (const m of pathMarkers(options)) {
    if (m.pipeline === mine) continue
    if (text.includes(m.marker)) return { pipeline: m.pipeline, name: m.name, marker: m.marker }
  }
  return null
}

// 从一次工具调用里抽出「涉及的文件路径」与「命令文本」。
// 覆盖：write / edit / apply_patch（*** Add|Update|Delete File / Move to）与 pwsh-ish 命令工具。
export function toolTargets(toolName, args) {
  const name = String(toolName || '').toLowerCase()
  const a = args && typeof args === 'object' ? args : {}
  const files = []
  const commands = []
  const pushFile = (v) => {
    if (typeof v === 'string' && v.trim()) files.push(v.trim())
  }
  if (/^(write|edit|write_file|edit_file|multi_edit|create_file|replace_file|patch_file)/.test(name)) {
    pushFile(a.file_path)
    pushFile(a.path)
    pushFile(a.filePath)
    pushFile(a.target_file)
    if (Array.isArray(a.edits)) {
      for (const e of a.edits) if (e && typeof e === 'object') pushFile(e.file_path || e.path)
    }
  }
  if (name === 'apply_patch' || name === 'applypatch' || name === 'patch') {
    const text = [a.input, a.patch, a.diff].filter((v) => typeof v === 'string').join('\n')
    const re = /^\*\*\* (?:Add File|Update File|Delete File|Move to):\s*(.+?)\s*$/gm
    let m
    while ((m = re.exec(text))) pushFile(m[1])
    if (typeof a.file_path === 'string') pushFile(a.file_path)
  }
  if (/^(pwsh|powershell|bash|shell|exec|run_command|terminal|run_shell|sh)$/.test(name)) {
    for (const k of ['command', 'cmd', 'script', 'code']) {
      if (typeof a[k] === 'string' && a[k].trim()) commands.push(a[k])
    }
    pushFile(a.workdir)
    pushFile(a.cwd)
  }
  return { files, commands }
}
