/**
 * dsh-session-groups — client half
 *
 * 左侧栏「自定义分组」：把会话按标题分到自建分组里（纯虚拟，只存 localStorage），
 * 支持多层嵌套、拖拽排序、右键菜单、填充色。不修改磁盘、不修改官方包。
 */
window.__ModuleLoader__.load({
  id: 'dsh-session-groups',
  factory: (require) => {
    var module = { exports: {} }
    var exports = module.exports
    let React = require('react')

    const h = React.createElement

    const PANEL_ID = 'session-groups'
    const LS_KEY = 'dsh.session-groups.v1'
    const API = '/session-groups-api'
    const ACCENT = '#4f6ef7'
    const ACCENT_SOFT = 'rgba(79,110,247,.16)'
    const DRAG_TYPE = 'application/x-dsh-session'
    const DRAG_TYPE_GROUP = 'application/x-dsh-group'
    const inject = ['slots', 'layout', 'uiWorkspace', 'sessions', 'uiSession']

    const SWATCHES = ['#4f6ef7', '#2fb67c', '#e0a33a', '#e2726e', '#a77bf3', '#3aa6c9', '#8a94a6']

    let serviceCtx = null
    let lastOpenedId = ''
    let pendingEditId = null

    // 服务可能在插件 apply 之后才注册，所以 direct 属性取不到时退回 ctx.get(name)。
    function serviceOf(name) {
      if (!serviceCtx) return null
      try {
        const direct = serviceCtx[name]
        if (direct) return direct
        return typeof serviceCtx.get === 'function' ? serviceCtx.get(name) || null : null
      } catch (err) {
        return null
      }
    }

    /* ------------------------------------------------------------ utils */

    function text(value, max = 200) {
      const s = String(value == null ? '' : value)
      return s.length > max ? s.slice(0, max) + '…' : s
    }

    function clamp(value, min, max) {
      return Math.max(min, Math.min(max, value))
    }

    function relTime(ts) {
      if (!ts) return ''
      const t = typeof ts === 'number' ? ts : Date.parse(ts)
      if (!Number.isFinite(t)) return ''
      const diff = Date.now() - t
      if (diff < 60e3) return '刚刚'
      if (diff < 3600e3) return Math.floor(diff / 60e3) + ' 分'
      if (diff < 86400e3) return Math.floor(diff / 3600e3) + ' 小时'
      if (diff < 30 * 86400e3) return Math.floor(diff / 86400e3) + ' 天'
      const d = new Date(t)
      return d.getFullYear() + '-' + String(d.getMonth() + 1).padStart(2, '0') + '-' + String(d.getDate()).padStart(2, '0')
    }

    function uid() {
      return 'g' + Date.now().toString(36) + Math.random().toString(36).slice(2, 6)
    }

    function hexColor(value) {
      const s = String(value || '')
      return /^#[0-9a-fA-F]{6}$/.test(s) ? s : ''
    }

    function tint(color, alpha) {
      const c = hexColor(color)
      if (!c) return ''
      return 'color-mix(in srgb, ' + c + ' ' + Math.round(alpha * 100) + '%, transparent)'
    }

    // 填充色用真实颜色（不兑透明度），文字颜色按亮度自动取黑/白，避免「一填充就变淡」。
    function textOn(color) {
      const c = hexColor(color)
      if (!c) return 'inherit'
      const r = parseInt(c.slice(1, 3), 16)
      const g = parseInt(c.slice(3, 5), 16)
      const b = parseInt(c.slice(5, 7), 16)
      const lum = (0.2126 * r + 0.7152 * g + 0.0722 * b) / 255
      return lum > 0.62 ? '#15171c' : '#ffffff'
    }

    // 未分组会话（以及「Agent 子会话」托管分组里的子会话）闲置超过这个时长，插件自动归入「已归档」。
    const AUTO_ARCHIVE_DAYS = 5
    const AUTO_ARCHIVE_MS = AUTO_ARCHIVE_DAYS * 24 * 60 * 60 * 1000
    // 自动归档的复查间隔：页面一直开着也会定时复查，不是只在启动时判一次。
    const AUTO_ARCHIVE_CHECK_MS = 60 * 1000

    /**
     * 自动归档的纯计算部分（方便单测）：
     *   - 名单里仍闲置的保留；官方已归档/会话不存在的丢弃；有新活动的移出（回到未分组）；
     *   - 可归档对象 = 未分组会话 + 仍在「Agent 子会话」托管分组里的子会话；
     *     已被拖进其它分组的从名单剔除（尊重手动分组）；
     *   - 未在名单、未手动撤销、没在运行中、闲置超过 5 天的追加进名单。
     * @returns {{ next: string[], added: string[], removed: string[] }}
     */
    function planAutoArchive(input) {
      const now = input.now
      const groups = input.groups || []
      const live = input.live || []
      const archivedIds = input.autoArchived || []
      const skip = input.skip || null
      const byId = input.byId
      const subagentGid = input.subagentGroupId || ''
      const get = (id) => (byId && typeof byId.get === 'function' ? byId.get(id) : byId ? byId[id] : null)
      const grouped = new Set()
      let managed = null
      groups.forEach((g) => {
        if (subagentGid && g.id === subagentGid) managed = new Set(g.sessionIds || [])
        else (g.sessionIds || []).forEach((sid) => grouped.add(sid))
      })
      // 可自动归档 = 未分组，或仍在「Agent 子会话」托管分组里；被用户拖到别的分组就不算。
      const eligible = (id) => !grouped.has(id) || (managed !== null && managed.has(id))
      const stale = []
      const seen = new Set()
      archivedIds.forEach((id) => {
        const s = get(id)
        if (!s || s.archived || seen.has(id)) return
        seen.add(id)
        if (s.running) return
        if (!eligible(id)) return
        if (now - (s.updatedAt || 0) > AUTO_ARCHIVE_MS) stale.push(id)
      })
      const added = []
      live.forEach((s) => {
        if (seen.has(s.id) || (skip && skip.has(s.id))) return
        if (!eligible(s.id)) return
        // 正在跑的会话（例如还在工作的子会话）不算闲置，等活动结束后再计。
        if (s.running) return
        if (now - (s.updatedAt || 0) > AUTO_ARCHIVE_MS) added.push(s.id)
      })
      return {
        next: stale.concat(added),
        added: added,
        removed: archivedIds.filter((id) => stale.indexOf(id) < 0)
      }
    }

    // 「由其它 agent 拉起的会话」专用分组：subagent 工具派生出来的子会话会回报给主会话，
    // 用户一般不看，统一收进这个分组，避免污染「未分组」列表。只在界面上生效，不动磁盘目录。
    const SUBAGENT_GROUP_NAME = 'Agent 子会话'

    /**
     * 「由其它 agent 拉起的会话」自动归组：纯计算（方便单测）。
     * 只在会话第一次出现时触发一次：
     *   - 已归档 / 已自动归档 / 已经在某个分组里的：只记入 handled（之后不再处理），不移动；
     *   - 其余带 subagentLabel 的：记入 todo，由调用方放进「Agent 子会话」分组；
     *   - 已处理过的（filed）永不重复触发 —— 用户把它拖出去、改名、继续对话都不会被拉回。
     */
    function planSubagentFiling(input) {
      const sessions = input.sessions || []
      const filed = new Set(input.filed || [])
      const archived = new Set(input.archived || [])
      const grouped = new Set(input.grouped || [])
      const todo = []
      const handled = []
      sessions.forEach((s) => {
        if (!s || !s.id || !s.subagentLabel) return
        if (filed.has(s.id)) return
        handled.push(s.id)
        if (archived.has(s.id) || grouped.has(s.id)) return
        todo.push(s.id)
      })
      return { todo, handled }
    }

    /* ----------------------------------------------------------- config */

    function normalizeConfig(raw) {
      const base = {
        version: 5,
        mode: 'custom',
        searchOpen: false,
        archivedOpen: false,
        poolOpen: true,
        groups: [],
        pool: [],
        sessionColors: {},
        autoArchived: [],
        poolColor: '',
        archivedColor: '',
        recentColors: [],
        seenAt: {},
        forkParent: {},
        forkDetached: [],
        subagentGroupId: '',
        subagentFiled: [],
        viewMode: 'groups'
      }
      const src = raw && typeof raw === 'object' ? raw : {}
      const out = Object.assign(base, {})
      out.mode = src.mode === 'official' ? 'official' : 'custom'
      out.searchOpen = !!src.searchOpen
      out.archivedOpen = !!src.archivedOpen
      out.poolOpen = src.poolOpen !== false
      const seen = new Set()
      const validParent = new Set()
      const list = Array.isArray(src.groups) ? src.groups : []
      const groups = []
      for (let i = 0; i < list.length; i += 1) {
        const g = list[i]
        if (!g || typeof g !== 'object') continue
        const id = String(g.id || uid()).slice(0, 40)
        if (validParent.has(id)) continue
        validParent.add(id)
        const ids = []
        const arr = Array.isArray(g.sessionIds) ? g.sessionIds : []
        for (let j = 0; j < arr.length; j += 1) {
          const sid = String(arr[j] || '')
          if (!sid || seen.has(sid)) continue
          seen.add(sid)
          ids.push(sid)
        }
        groups.push({
          id,
          name: String(g.name || '新建分组').slice(0, 60) || '新建分组',
          parentId: g.parentId ? String(g.parentId).slice(0, 40) : null,
          order: Number.isFinite(g.order) ? g.order : i,
          collapsed: !!g.collapsed,
          sessionIds: ids,
          color: hexColor(g.color)
        })
      }
      for (let i = 0; i < groups.length; i += 1) {
        if (groups[i].parentId && !validParent.has(groups[i].parentId)) groups[i].parentId = null
      }
      const pool = []
      const poolSrc = Array.isArray(src.pool) ? src.pool : []
      for (let j = 0; j < poolSrc.length; j += 1) {
        const sid = String(poolSrc[j] || '')
        if (!sid || seen.has(sid)) continue
        seen.add(sid)
        pool.push(sid)
      }
      if (!groups.length && !pool.length && Array.isArray(src.assign)) {
        // legacy v2 shape: assign: { [sessionId]: groupId }
        for (let i = 0; i < src.assign.length; i += 1) {
          const e = src.assign[i] || {}
          const gid = String(e.groupId || '')
          const g = groups.filter((x) => x.id === gid)[0]
          if (g && !seen.has(String(e.sessionId))) {
            seen.add(String(e.sessionId))
            g.sessionIds.push(String(e.sessionId))
          }
        }
      }
      out.groups = groups
      out.pool = pool
      const colors = {}
      const csrc = src.sessionColors && typeof src.sessionColors === 'object' ? src.sessionColors : {}
      Object.keys(csrc).forEach((key) => {
        const c = hexColor(csrc[key])
        if (c) colors[String(key)] = c
      })
      out.sessionColors = colors
      const auto = []
      const asrc = Array.isArray(src.autoArchived) ? src.autoArchived : []
      for (let i = 0; i < asrc.length; i += 1) {
        const sid = String(asrc[i] || '')
        if (!sid || auto.indexOf(sid) >= 0) continue
        auto.push(sid)
      }
      out.autoArchived = auto
      out.poolColor = hexColor(src.poolColor)
      out.archivedColor = hexColor(src.archivedColor)
      // 全局最近使用色：最多 9 个，最近的在前、去重，非法值丢弃
      const recent = []
      const rsrc = Array.isArray(src.recentColors) ? src.recentColors : []
      for (let i = 0; i < rsrc.length && recent.length < 9; i += 1) {
        const c = hexColor(rsrc[i])
        if (c && recent.indexOf(c) < 0) recent.push(c)
      }
      out.recentColors = recent
      // 每个会话「最后一次被打开查看」的时间戳：用来补官方 completionUnread 的盲区
      // （浏览器关着/切走时跑完的会话，官方永远不会置 unread）。
      const seenAt = {}
      const ssrc = src.seenAt && typeof src.seenAt === 'object' ? src.seenAt : {}
      const keys = Object.keys(ssrc)
      for (let i = 0; i < keys.length; i += 1) {
        const k = String(keys[i] || '').slice(0, 80)
        const v = Number(ssrc[keys[i]])
        if (!k || !Number.isFinite(v) || v <= 0) continue
        seenAt[k] = v
      }
      out.seenAt = seenAt
      // 右键「分叉此会话」留下的显式父子关系：新分叉刚建出来时官方投影缓存还是空的，
      // 靠标题/seed 信号认不出它属于谁，所以这里自己记一份，保证它立刻挂到母会话下面。
      const forkParent = {}
      const fsrc = src.forkParent && typeof src.forkParent === 'object' ? src.forkParent : {}
      Object.keys(fsrc).forEach((k) => {
        const cid = String(k || '').slice(0, 80)
        const pid = String(fsrc[k] || '').slice(0, 80)
        if (cid && pid && cid !== pid) forkParent[cid] = pid
      })
      out.forkParent = forkParent
      // 被手动「拖出去解除归属」的分叉：永久不再按血缘挂回母会话。
      const detached = []
      const dsrc = Array.isArray(src.forkDetached) ? src.forkDetached : []
      for (let i = 0; i < dsrc.length; i += 1) {
        const sid = String(dsrc[i] || '').slice(0, 80)
        if (!sid || detached.indexOf(sid) >= 0) continue
        detached.push(sid)
      }
      out.forkDetached = detached
      // 「Agent 子会话」自动分组：目标分组 id + 已处理过的会话 id（每个会话只处理一次）。
      out.subagentGroupId = String(src.subagentGroupId || '').slice(0, 40)
      const filed = []
      const fsrcSub = Array.isArray(src.subagentFiled) ? src.subagentFiled : []
      for (let i = 0; i < fsrcSub.length; i += 1) {
        const sid = String(fsrcSub[i] || '').slice(0, 80)
        if (!sid || filed.indexOf(sid) >= 0) continue
        filed.push(sid)
      }
      out.subagentFiled = filed
      out.viewMode = src.viewMode === 'priority' ? 'priority' : 'groups'
      return out
    }

    function loadConfig() {
      try {
        const raw = window.localStorage.getItem(LS_KEY)
        return normalizeConfig(raw ? JSON.parse(raw) : null)
      } catch (err) {
        console.warn('[session-groups] load config failed', err)
        return normalizeConfig(null)
      }
    }

    // localStorage 是按 origin（含端口）隔离的，而 DSH Web 端口每次启动都可能变。
    // 所以真源放在 Host 的 <DSH_HOME>/storages/session-groups/config.json，localStorage 只是缓存。
    // 时间戳也一起存：两边都有时取更新的那份，避免「旧端口页面把新配置覆盖回去」。
    const STAMP_KEY = 'dsh.session-groups.stamp'

    function localStamp() {
      try {
        const n = Number(window.localStorage.getItem(STAMP_KEY))
        return Number.isFinite(n) ? n : 0
      } catch {
        return 0
      }
    }

    function markStamp(ts) {
      try {
        window.localStorage.setItem(STAMP_KEY, String(ts))
      } catch {
        /* ignore */
      }
    }

    let remoteReady = false
    let remoteAt = 0

    function applyRemoteConfig(config, updatedAt) {
      remoteReady = true
      remoteAt = updatedAt || 0
      if (!config) return
      // 用内存里的当前配置判断「本地是不是空的」，而不是再读一次 localStorage：
      // 本地写入有 120ms 节流，刚编辑完立刻 hydrate 时 localStorage 可能还是旧值。
      const local = readStore()
      const localEmpty = !local.groups.length && !local.pool.length && !local.autoArchived.length
      // 「本地有分组」才算真有内容；只有 autoArchived 不算（换端口后常出现的半残状态）。
      const localRich = local.groups.length > 0
      const remoteRich = !!(config.groups && config.groups.length)
      const ls = localStamp()
      // 同一时间戳（同一版本）以 Host 为准：多窗口/多浏览器同时开着时，任何一方落后了都能
      // 在下一轮对齐回 Host 的内容，不会拿旧内存配置把 Host 的新配置顶回去。
      const sameStamp = ls > 0 && remoteAt === ls
      const useRemote = localEmpty || (remoteRich && !localRich) || remoteAt > ls || sameStamp
      if (!useRemote) {
        // 本地比 Host 新（比如上次同步失败、或换了浏览器编辑过）→ 反向补写 Host
        if (!localEmpty) pushToHost(local)
        return
      }
      const next = normalizeConfig(config)
      // 同一版本且内容一样：什么都没变，别通知重渲染（轮询时不空转）。
      if (sameStamp && JSON.stringify(next) === JSON.stringify(local)) return
      storeState = next
      markStamp(remoteAt || Date.now())
      if (saveTimer) {
        clearTimeout(saveTimer)
        saveTimer = null
      }
      try {
        window.localStorage.setItem(LS_KEY, JSON.stringify(storeState))
      } catch (err) {
        console.warn('[session-groups] hydrate save failed', err)
      }
      storeListeners.forEach((fn) => {
        try {
          fn()
        } catch (err) {
          console.warn('[session-groups] listener failed', err)
        }
      })
    }

    function hydrateFromHost() {
      return fetch(API + '/state', { headers: { accept: 'application/json' } })
        .then((r) => (r.ok ? r.json() : null))
        .then((data) => {
          if (!data || !data.ok) return
          applyRemoteConfig(data.config, data.updatedAt)
        })
        .catch((err) => console.warn('[session-groups] hydrate failed', err))
    }

    function pushToHost(config) {
      const updatedAt = Date.now()
      markStamp(updatedAt)
      remoteAt = updatedAt
      remoteReady = true
      try {
        fetch(API + '/state', {
          method: 'PUT',
          headers: { 'content-type': 'application/json' },
          body: JSON.stringify({ updatedAt, config })
        }).catch((err) => console.warn('[session-groups] state push failed', err))
      } catch (err) {
        console.warn('[session-groups] state push failed', err)
      }
    }

    let saveTimer = null

    function saveConfig(config) {
      if (saveTimer) return
      saveTimer = setTimeout(() => {
        saveTimer = null
        try {
          window.localStorage.setItem(LS_KEY, JSON.stringify(config))
        } catch (err) {
          console.warn('[session-groups] save config failed', err)
        }
      }, 120)
    }

    // 打开会话 = 已查看：记录时间戳并清掉本地「未读完成」标记。
    const seenQueue = {}
    let seenTimer = null
    function markSeen(id) {
      if (!id) return
      seenQueue[id] = Date.now()
      if (seenTimer) return
      seenTimer = setTimeout(() => {
        seenTimer = null
        try {
          const base = normalizeConfig(readStore())
          const seenAt = Object.assign({}, base.seenAt)
          Object.keys(seenQueue).forEach((k) => {
            seenAt[k] = seenQueue[k]
            delete seenQueue[k]
          })
          // 控制体积：只清理「已不在列表里且超过 30 天」的记录，绝不按数量删
          // （删掉 seen 记录会让老会话重新变成「未读」，凭空多出一片绿点）。
          const cutoff = Date.now() - 30 * 24 * 3600 * 1000
          if (sessionIndex.size) {
            Object.keys(seenAt).forEach((k) => {
              if (seenAt[k] < cutoff && !sessionIndex.has(k)) delete seenAt[k]
            })
          }
          writeStore(Object.assign(base, { seenAt }))
        } catch (err) {
          console.warn('[session-groups] markSeen failed', err)
        }
      }, 400)
    }

    // 会话索引：statusOf 需要看 updatedAt / 轮次，这些只有列表里有。
    const sessionIndex = new Map()

    let storeState = null
    const storeListeners = new Set()
    function readStore() {
      if (!storeState) storeState = loadConfig()
      return storeState
    }

    function writeStore(next) {
      storeState = normalizeConfig(next)
      saveConfig(storeState)
      // 镜像到 Host（真源），否则换端口就又丢一次。
      // 但必须等首次 hydrate 完成后再推：否则挂载期的自动归档写入会用「空的本地配置」
      // 覆盖掉 Host 上已有的分组，等于每次刷新都把分组清空一次。
      if (remoteReady) {
        pushToHost(storeState)
      }
      storeListeners.forEach((fn) => {
        try {
          fn()
        } catch (err) {
          console.warn('[session-groups] listener failed', err)
        }
      })
      return storeState
    }

    function useStore() {
      const [, force] = React.useState(0)
      React.useEffect(() => {
        const fn = () => force((v) => v + 1)
        storeListeners.add(fn)
        return () => storeListeners.delete(fn)
      }, [])
      return readStore()
    }

    try {
      window.addEventListener('storage', (ev) => {
        if (ev && ev.key === LS_KEY) {
          storeState = null
          readStore()
          storeListeners.forEach((fn) => {
            try {
              fn()
            } catch (err) {
              console.warn('[session-groups] listener failed', err)
            }
          })
        }
      })
    } catch (err) {
      console.warn('[session-groups] storage listener failed', err)
    }

    /* ------------------------------------------------------------- drag */

    let dragPayload = null

    /* ---------------------------------------------------------- live status */
    // 三态与官方左栏同源：蓝=运行中（sessions.list.running）、黄=等审批/等回答（uiSession.pendingInteraction）、
    // 绿=跑完但还没被打开看过（uiSession.completionUnread，官方只对非主视图会话置位）。
    // Host 的 /live-status 只在客户端服务不可用时兜底 running / waitingAnswer。
    const DOT = {
      run: '#4f6ef7',
      ask: '#e0a44a',
      done: '#2fb67c'
    }
    let liveMap = {}
    let liveAt = 0
    let liveInflight = null
    const liveListeners = new Set()

    function liveNotify() {
      liveListeners.forEach((fn) => {
        try {
          fn()
        } catch (err) {
          /* ignore */
        }
      })
    }

    function fetchLiveStatus(force) {
      if (!force && Date.now() - liveAt < 7000) return Promise.resolve(liveMap)
      if (liveInflight) return liveInflight
      liveInflight = fetch(API + '/live-status', { headers: { accept: 'application/json' } })
        .then((r) => (r.ok ? r.json() : null))
        .then((data) => {
          if (data && data.ok && data.sessions) {
            liveMap = data.sessions
            liveAt = Date.now()
            liveNotify()
          }
          return liveMap
        })
        .catch(() => liveMap)
        .then((v) => {
          liveInflight = null
          return v
        })
      return liveInflight
    }

    // 客户端实时源：sessions.list 快照里每行自带 running（与官方侧栏同一个真源），
    // uiSession.sessionStatus 再补 pendingInteraction。Host 的 /live-status 只作兜底。
    let liveClient = {}
    let mainViewId = null

    function pendingKind(pi) {
      if (!pi) return null
      const k = String(pi.kind || pi.type || pi.source || 'question')
      if (k === 'approval') return 'approval'
      if (k === 'plan-review' || k === 'plan') return 'plan-review'
      // 计划评审是 PendingQuestion 的一种：带 review 字段（review.plan 是计划正文）
      if (pi.review) return 'plan-review'
      return 'question'
    }

    function readLiveStatus() {
      const out = {}
      mainViewId = null
      try {
        const svc = serviceOf('sessions')
        const raw = svc && svc.list
        const list = raw && typeof raw.getSnapshot === 'function' ? raw.getSnapshot() : raw
        if (list && list.byId) {
          const ids = Array.isArray(list.ids) && list.ids.length ? list.ids : Object.keys(list.byId)
          for (let i = 0; i < ids.length; i += 1) {
            const row = list.byId[ids[i]]
            if (!row) continue
            if (((row.retainedBy || {}).mainView || 0) > 0) mainViewId = ids[i]
            if (row.running) out[ids[i]] = { running: true }
          }
        } else if (Array.isArray(list)) {
          for (let i = 0; i < list.length; i += 1) {
            const row = list[i]
            if (row && row.running && (row.id || row.sessionId)) out[row.id || row.sessionId] = { running: true }
          }
        }
      } catch (err) {
        /* 旧版本可能没有 sessions.list 快照，忽略 */
      }
      try {
        const ui = serviceOf('uiSession')
        const rawStatus = ui && ui.sessionStatus
        const snap = rawStatus && typeof rawStatus.getSnapshot === 'function' ? rawStatus.getSnapshot() : rawStatus
        if (snap && typeof snap.forEach === 'function') {
          snap.forEach((st, id) => {
            if (!st) return
            const cur = out[id] || {}
            if (st.running) cur.running = true
            if (st.completionUnread) cur.completionUnread = true
            const kind = pendingKind(st.pendingInteraction)
            if (kind) cur.pendingInteraction = kind
            out[id] = cur
          })
        }
      } catch (err) {
        /* uiSession 不可用时保持旧行为 */
      }
      return out
    }

    function sessionStatusOf(c, s) {
      c = c || {}
      s = s || {}
      const pending = pendingKind(c.pendingInteraction) || (s.waitingAnswer ? 'question' : pendingKind(s.pendingInteraction))
      if (pending === 'approval') return { color: DOT.ask, label: '等待审批' }
      if (pending === 'plan-review') return { color: DOT.ask, label: '等待确认计划' }
      if (pending === 'question') return { color: DOT.ask, label: '等待回答' }
      if (c.running === true || s.running) return { color: DOT.run, label: '运行中' }
      if (c.completionUnread === true || s.completionUnread) return { color: DOT.done, label: '已完成（未查看）' }
      return null
    }

    function statusOf(id) {
      const live = sessionStatusOf(liveClient[id], liveMap[id])
      if (live) return live
      // 兜底「未读完成」：官方 completionUnread 只覆盖「本页看着它从跑到停」，
      // 页面关着/切走期间跑完的会漏。用 updatedAt 与本地 lastSeen 比较补上。
      const rec = sessionIndex.get(id)
      if (!rec || rec.archived) return null
      if (id === mainViewId) return null // 正在看的会话不算「未查看」
      const hasContent = (rec.turns || 0) > 0 || !!rec.lastPromptAt
      if (!hasContent) return null
      const seen = ((readStore() || {}).seenAt || {})[id] || 0
      if ((rec.updatedAt || 0) > seen) return { color: DOT.done, label: '有新结果（未查看）' }
      return null
    }

    function isSessionDrag(e) {
      if (dragPayload && dragPayload.kind === 'session') return true
      try {
        const types = e && e.dataTransfer && e.dataTransfer.types
        if (!types) return false
        for (let i = 0; i < types.length; i += 1) if (types[i] === DRAG_TYPE) return true
        return false
      } catch (err) {
        return false
      }
    }

    function isGroupDrag(e) {
      if (dragPayload && dragPayload.kind === 'group') return true
      try {
        const types = e && e.dataTransfer && e.dataTransfer.types
        if (!types) return false
        for (let i = 0; i < types.length; i += 1) if (types[i] === DRAG_TYPE_GROUP) return true
        return false
      } catch (err) {
        return false
      }
    }

    let lastOpenedTs = 0

    /** 只读缓存：某次解析成功后留一份，避免 ctx 在个别窗口里晚挂载导致整段失效。 */
    let cachedWs = null

    /** 从当前 ctx 及其父级里找 uiWorkspace（个别窗口里服务挂在更上层的 scope）。 */
    function lookupWs(base) {
      let cur = base
      for (let depth = 0; cur && depth < 4; depth += 1) {
        try {
          const ws = cur.uiWorkspace || (typeof cur.get === 'function' ? cur.get('uiWorkspace') : null)
          if (ws && typeof ws.openSession === 'function') return ws
        } catch (err) {}
        cur = cur.parent || null
      }
      return null
    }

    function service() {
      if (serviceCtx) {
        const found = lookupWs(serviceCtx)
        if (found) {
          cachedWs = found
          return found
        }
      }
      return cachedWs
    }

    /** 官方侧栏里那条会话对应的 DOM（我们只是把它藏起来，节点还在）。 */
    function officialRow(id) {
      try {
        return document.querySelector('[data-row-key="session:' + id + '"]')
      } catch (err) {
        return null
      }
    }

    /** Host 侧会话控制器（官方改名入口就在它上面）。 */
    function sessionService() {
      if (!serviceCtx) return null
      try {
        return serviceCtx.sessions || serviceCtx.get('sessions') || null
      } catch (err) {
        return null
      }
    }

    /**
     * 改会话标题：走官方 IPC 的 sessions.using → binding.session.rename，
     * 与官方右键「重命名」完全同一条链路，改的是 Host 里的真标题。
     */
    async function renameSessionTitle(id, title) {
      const sessions = sessionService()
      const next = String(title == null ? '' : title).trim()
      if (!sessions || typeof sessions.using !== 'function') throw new Error('当前 DSH 版本没有会话控制器，无法改名')
      if (!next) throw new Error('标题不能为空')
      const result = await sessions.using(id, { source: 'workspaceOperation' }, (reference) => reference.binding.session.rename(next))
      if (result && result.ok === false) throw new Error((result.error && result.error.message) || '重命名被拒绝')
      return next
    }

    /* ---------- 右键「接管此会话（新会话）」 ----------
       413 / 上下文爆掉的会话救不回来，惯例是另开一个新会话，带着「源会话 id + TAKEOVER.md」
       继续未完成的活（见技能 session-takeover）。这里一步做完：在同工作区新建会话 →
       自动发出接管指令 → 改名 → 打开 → 由 TreeView 挂到源会话正下方。
       不依赖旧简报：prompt 里让新会话自己跑 takeover.py 生成/刷新 TAKEOVER.md。 */
    let takeoverBusy = false
    // 接管（takeover）依赖本机配置（脚本 / Python / 简报目录），由 /health 下发；未配置时用通用默认值。
    let takeoverCfg = { script: 'tools/takeover.py', python: 'python', root: 'takeover' }
    async function loadTakeoverCfg() {
      try {
        const res = await fetch(API + '/health')
        const d = await res.json()
        if (d && d.takeover) {
          const t = d.takeover
          takeoverCfg = {
            script: (t.script || '').trim() || takeoverCfg.script,
            python: (t.python || '').trim() || takeoverCfg.python,
            root: (t.root || '').trim() || takeoverCfg.root,
          }
        }
      } catch (err) { /* 用默认值 */ }
    }

    function takeoverPrompt(sid, title, cwd) {
      const brief = takeoverCfg.root + '\\' + sid + '\\TAKEOVER.md'
      const cleanTitle = String(title || '').replace(/\s+/g, ' ').trim().slice(0, 80)
      return [
        '【接管会话】请接管会话 `' + sid + '`' + (cleanTitle ? '（原标题：' + cleanTitle + '）' : '') + '，继续它没做完的活。',
        '该会话因上下文过长（413 / CONTEXT_WINDOW_EXCEEDED）或用户判定无法继续而中止；用户刚在会话右键菜单点了「接管此会话（新会话）」拉起本会话。',
        '',
        '按下面步骤接手，不要重复已完成的工作：',
        '1. 先加载接管类技能（如官方/本地已安装的 `session-takeover`），按它的流程执行。',
        '2. 读接管简报：`' + brief + '`。',
        '   如果简报不存在或已过期，先执行下面命令生成（约 10–20 秒；Python 不在 PATH 时用绝对路径 `' + takeoverCfg.python + '` 代替 `python`）：',
        '   `python -X utf8 "' + takeoverCfg.script + '" --id ' + sid + '`',
        '   生成后再读该简报。',
        '3. 以简报里的「身份 / 最后汇报 / 未完成任务 / 最近改动文件 / 首 5 步」为接手依据；需要更多细节时去 `' + takeoverCfg.root + '\\' + sid + '\\session.jsonl` 按关键词检索（grep / python 扫），不要整份读入。',
        '4. 继续源会话未完成的任务；已完成的部分只核验、不重做；动手前先核对现场（文件、端口、在架数据），不要破坏其它会话或其它店铺的数据。',
        '5. 完成后汇报：接手了什么、做了什么、还差什么、需要用户拍板什么。',
        '',
        '源会话工作目录：' + (cwd || '（未记录，按上下文推断）'),
      ].join('\n')
    }

    async function createTakeoverSession(source) {
      const sessions = sessionService()
      if (!sessions || typeof sessions.create !== 'function' || typeof sessions.using !== 'function') {
        throw new Error('当前 DSH 版本没有会话控制器，无法新建会话')
      }
      if (takeoverBusy) throw new Error('上一个接管会话还在创建中，请稍候再试')
      takeoverBusy = true
      try {
        const sid = source.id
        let preset
        try {
          const snap = sessions.list && typeof sessions.list.getSnapshot === 'function' ? sessions.list.getSnapshot() : null
          const listed = snap && snap.byId && snap.byId[sid] && snap.byId[sid].projectionValues && snap.byId[sid].projectionValues.agentPreset
          if (typeof listed === 'string' && listed) preset = listed
        } catch (err) { /* 取不到就交给默认 preset */ }
        const base = source.workspaceId ? { workspaceId: source.workspaceId } : { cwd: source.cwd }
        let newId
        try {
          newId = await sessions.create(Object.assign({}, base, preset ? { agentPreset: preset } : {}))
        } catch (err) {
          if (!preset) throw err
          console.warn('[session-groups] create takeover session with preset failed, retry default', err)
          newId = await sessions.create(base)
        }
        if (!newId) throw new Error('新建会话没有返回 id')
        // 接管沿用源会话的 Agent 角色（SOUL/MEMORY 依赖绑定注入）；绑定失败只降级告警，不影响接管本身。
        if (source.agentId) {
          try {
            await agentFetch('POST', '/agents/bind', { sessionId: newId, agentId: source.agentId })
          } catch (err) {
            console.warn('[session-groups] inherit agent binding for takeover failed', err)
          }
        }
        await loadTakeoverCfg()
        const prompt = takeoverPrompt(sid, source.title || '', source.cwd || '')
        let result
        try {
          result = await sessions.using(newId, { source: 'workspaceOperation' }, (reference) =>
            reference.binding.session.prompt([{ type: 'text', text: prompt }], 'queue')
          )
        } catch (err) {
          throw new Error('新会话 ' + newId + ' 已创建，但发送接管指令失败：' + ((err && err.message) || String(err)))
        }
        if (result && result.ok === false) {
          throw new Error('新会话 ' + newId + ' 已创建，但发送接管指令被拒绝：' + ((result.error && result.error.message) || '未知原因'))
        }
        try {
          await renameSessionTitle(newId, ('接管 · ' + (source.title || sid.slice(0, 8))).slice(0, 60))
        } catch (err) {
          console.warn('[session-groups] rename takeover session failed', err)
        }
        return newId
      } finally {
        takeoverBusy = false
      }
    }

    /* ---------- 新建会话并归入分组 ----------
       直接用会话控制器 sessions.create 建一个新会话（会回传新会话 id）。
       不走官方 uiWorkspace.startSession：它会复用工作区里已有的空白会话（不产生新 id），
       导致「在下方新建会话 / 新建会话到此分组」看不到新行、也无法认领落位。
       落位（同组紧邻源会话正下方）由组件里的 placeNewBelow 负责。 */
    function newSessionBase(workspaceId, cwd) {
      if (workspaceId) return { workspaceId }
      if (cwd) return { cwd }
      return {}
    }

    function presetOfSession(sid) {
      try {
        const sessions = sessionService()
        const snap = sessions && sessions.list && typeof sessions.list.getSnapshot === 'function' ? sessions.list.getSnapshot() : null
        const pv = snap && snap.byId && snap.byId[sid] && snap.byId[sid].projectionValues
        if (pv && typeof pv.agentPreset === 'string' && pv.agentPreset) return pv.agentPreset
      } catch (err) { /* 取不到就交给默认 preset */ }
      return ''
    }

    async function createSessionInGroup(opts) {
      const o = opts || {}
      const sessions = sessionService()
      if (!sessions || typeof sessions.create !== 'function') {
        throw new Error('当前 DSH 版本没有会话控制器，无法新建会话')
      }
      const base = newSessionBase(o.workspaceId, o.cwd)
      const preset = o.agentPreset || ''
      let newId
      try {
        newId = await sessions.create(Object.assign({}, base, preset ? { agentPreset: preset } : {}))
      } catch (err) {
        if (!preset) throw err
        console.warn('[session-groups] create session with preset failed, retry default', err)
        newId = await sessions.create(base)
      }
      if (!newId) throw new Error('新建会话没有返回 id')
      // 继承源会话的 Agent 绑定（绑定失败只告警，不影响建会话）
      if (o.agentId) {
        try {
          await agentFetch('POST', '/agents/bind', { sessionId: newId, agentId: o.agentId })
        } catch (err) {
          console.warn('[session-groups] inherit agent binding for new session failed', err)
        }
      }
      return newId
    }

    /**
     * 打开会话。优先走官方 uiWorkspace.openSession；服务偶发未就绪时短重试，
     * 再不行就直接点官方侧栏里那一行（同一套官方逻辑，不依赖服务解析）。
     */
    async function openSessionById(id) {
      const markOpened = () => {
        lastOpenedId = id
        lastOpenedTs = Date.now()
        markSeen(id)
        const cur = liveClient[id]
        if (cur && cur.completionUnread) {
          liveClient[id] = { running: cur.running, pendingInteraction: cur.pendingInteraction, completionUnread: false }
          liveNotify()
        }
        return true
      }
      for (let attempt = 0; attempt < 3; attempt += 1) {
        const ws = service()
        if (ws && typeof ws.openSession === 'function') {
          try {
            ws.openSession(id)
            console.info('[session-groups] open via uiWorkspace', id)
            return markOpened()
          } catch (err) {
            console.warn('[session-groups] uiWorkspace.openSession failed', err)
          }
        }
        const row = officialRow(id)
        if (row) {
          try {
            row.click()
            console.info('[session-groups] open via official row', id)
            return markOpened()
          } catch (err) {
            console.warn('[session-groups] official row click failed', err)
          }
        }
        await new Promise((resolve) => setTimeout(resolve, attempt === 0 ? 60 : 250))
      }
      console.warn('[session-groups] cannot open session', id, {
        hasCtx: !!serviceCtx,
        cached: !!cachedWs,
        hasUi: !!(serviceCtx && serviceCtx.uiWorkspace),
      })
      return false
    }

    async function copyText(value) {
      try {
        if (navigator.clipboard && navigator.clipboard.writeText) {
          await navigator.clipboard.writeText(value)
          return true
        }
      } catch (err) {
        console.warn('[session-groups] clipboard failed', err)
      }
      try {
        const ta = document.createElement('textarea')
        ta.value = value
        ta.style.position = 'fixed'
        ta.style.opacity = '0'
        document.body.appendChild(ta)
        ta.select()
        const ok = document.execCommand('copy')
        ta.remove()
        return ok
      } catch (err) {
        return false
      }
    }

    /* ---------------------------------------------------------- geometry */

    function regionArea() {
      if (typeof document === 'undefined') return null
      return document.querySelector('[class*="regionArea"]')
    }

    function headerRow() {
      if (typeof document === 'undefined') return null
      return document.querySelector('[data-sidebar-workspace-header]')
    }

    // 官方工作区区域经常只有内容那么高（折叠后更矮），面板到底能铺多高要看它的滚动容器。
    // 这里取 regionArea 的父容器底边（侧栏滚动区底部，正好在页脚上方），拿不到再退回窗口底 - 48。
    function panelBottomLimit(fallback) {
      if (typeof window === 'undefined') return fallback || 0
      const vh = window.innerHeight || 800
      let bottom = 0
      try {
        const el = regionArea()
        const host = el && el.parentElement
        if (host) {
          const r = host.getBoundingClientRect()
          if (r && r.height > 40) bottom = r.bottom
        }
      } catch {
        /* ignore */
      }
      if (!bottom) bottom = vh - 48
      return Math.min(vh - 40, Math.max(fallback || 0, bottom))
    }

    function rectOf(el) {
      if (!el || typeof getComputedStyle === 'undefined') return null
      const cs = getComputedStyle(el)
      if (cs.display === 'none') return null
      const r = el.getBoundingClientRect()
      if (!r || r.width < 40 || r.height < 20) return null
      return { left: r.left, top: r.top, width: r.width, height: r.height, right: r.right, bottom: r.bottom }
    }

    function paletteOf(el) {
      const fallback = { bg: 'transparent', fg: '' }
      if (!el) return fallback
      let node = el
      for (let i = 0; i < 12 && node; i += 1) {
        const cs = getComputedStyle(node)
        if (cs.backgroundColor && cs.backgroundColor !== 'rgba(0, 0, 0, 0)' && cs.backgroundColor !== 'transparent') {
          return { bg: cs.backgroundColor, fg: cs.color || '' }
        }
        node = node.parentElement
      }
      return { bg: fallback.bg, fg: fallback.fg }
    }

    function useWindowSize() {
      const [size, setSize] = React.useState(() => ({ w: window.innerWidth || 1200, h: window.innerHeight || 800 }))
      React.useEffect(() => {
        const onResize = () => setSize({ w: window.innerWidth || 1200, h: window.innerHeight || 800 })
        window.addEventListener('resize', onResize)
        return () => window.removeEventListener('resize', onResize)
      }, [])
      return size
    }

    function useRegion(follow) {
      const [area, setArea] = React.useState(() => (follow ? rectOf(regionArea()) : null))
      const [pal, setPal] = React.useState(() => paletteOf(regionArea()))
      React.useEffect(() => {
        let alive = true
        const read = () => {
          if (!alive) return
          const el = regionArea()
          const next = follow ? rectOf(el) : null
          setArea((prev) => {
            if (!next && !prev) return prev
            if (next && prev && prev.left === next.left && prev.top === next.top && prev.width === next.width && prev.height === next.height) return prev
            return next
          })
          const p = paletteOf(el)
          setPal((prev) => (prev.bg === p.bg && prev.fg === p.fg ? prev : p))
        }
        read()
        const timer = window.setInterval(read, 700)
        return () => {
          alive = false
          window.clearInterval(timer)
        }
      }, [follow])
      return { area, pal }
    }

    function useHeader(follow) {
      const [box, setBox] = React.useState(() => (follow ? rectOf(headerRow()) : null))
      React.useEffect(() => {
        let alive = true
        const read = () => {
          if (!alive) return
          const next = follow ? rectOf(headerRow()) : null
          setBox((prev) => {
            if (!next && !prev) return prev
            if (next && prev && prev.left === next.left && prev.top === next.top && prev.height === next.height) return prev
            return next
          })
        }
        read()
        const timer = window.setInterval(read, 700)
        return () => {
          alive = false
          window.clearInterval(timer)
        }
      }, [follow])
      return box
    }

    let lastBoxCache = null
    let lastHeaderCache = null
    let lastCacheAt = 0

    /**
     * 用高度把官方工作区列表藏起来：保留标题行（右键/齿轮/＋仍在），
     * 把标题行之外的内容全部 display:none，这样左侧列里再也不会滚到官方会话。
     */
    function useCollapseOfficial(active) {
      React.useEffect(() => {
        if (!active) return undefined
        const hidden = []
        const run = () => {
          const header = headerRow()
          const root = header && header.parentElement
          if (!root) return
          Array.from(root.children).forEach((child) => {
            if (child === header) {
              child.querySelectorAll('[class*="sectionLabel"], [class*="searchSlot"]').forEach((node) => {
                if (node.style.visibility !== 'hidden') {
                  node.style.visibility = 'hidden'
                  hidden.push(node)
                }
              })
              return
            }
            if (child.style.display !== 'none') {
              child.style.display = 'none'
              hidden.push(child)
            }
          })
        }
        run()
        const timer = window.setInterval(run, 500)
        return () => {
          window.clearInterval(timer)
          hidden.forEach((node) => {
            try {
              node.style.display = ''
              node.style.visibility = ''
            } catch (err) {
              /* ignore */
            }
          })
        }
      }, [active])
    }

    /* -------------------------------------------------------------- css */

    const css =
      '.sg2-headbar{display:flex;align-items:center;gap:2px;z-index:31;font-size:12px;color:inherit;background:transparent}' +
      '.sg2-titlebar{display:flex;align-items:center;gap:0;width:100%;height:26px}' +
      '.sg2-title{font-size:11px;font-weight:600;opacity:.9;white-space:nowrap;overflow:hidden;text-overflow:ellipsis;flex:0 1 auto}' +
      '.sg2-sp{flex:1 1 auto;min-width:0}' +
      '.sg2-ib{width:22px;height:24px;flex:0 0 22px;display:inline-flex;align-items:center;justify-content:center;border:0;border-radius:5px;background:transparent;color:inherit;cursor:pointer;opacity:.75;font-size:12px;padding:0}' +
      '.sg2-ib:hover{background:color-mix(in srgb, currentColor 12%, transparent);opacity:1}' +
      '.sg2-ib.sg2-primary{background:color-mix(in srgb, ' + ACCENT + ' 22%, transparent);opacity:1}' +
      '.sg2-body2{display:flex;flex-direction:column;min-height:0;z-index:30;border-radius:8px;overflow:hidden;border:1px solid color-mix(in srgb, currentColor 14%, transparent);background:color-mix(in srgb, currentColor 4%, Canvas)}' +
      '.sg2-tools{display:flex;align-items:center;gap:4px;padding:4px 6px}' +
      '.sg2-search{padding:0 6px 4px}' +
      '.sg2-search input{width:100%;height:24px;border-radius:5px;border:1px solid color-mix(in srgb, currentColor 20%, transparent);background:color-mix(in srgb, currentColor 5%, transparent);color:inherit;font-size:12px;padding:0 6px;outline:none;box-sizing:border-box}' +
      '.sg2-search input:focus{border-color:' + ACCENT + '}' +
      '.sg2-scroll{flex:1;min-height:0;overflow:auto;padding:2px 4px 6px}' +
      '.sg2-row{display:flex;align-items:center;gap:6px;height:27px;padding:0 6px;border-radius:5px;cursor:pointer;font-size:12.5px;line-height:1;box-sizing:border-box;user-select:none}' +
      '.sg2-row:hover{background:color-mix(in srgb, currentColor 9%, transparent)}' +
      '.sg2-ghead{font-weight:600}' +
      '.sg2-sess{cursor:pointer;margin-left:0 !important;padding-left:6px}' +
      '.sg2-hidden{visibility:hidden}' +
      '.sg2-caret{width:12px;flex:0 0 12px;opacity:.65;font-size:10px;display:inline-flex;justify-content:center}' +
      '.sg2-fork-toggle{opacity:.85;cursor:pointer;border-radius:3px}' +
      '.sg2-fork-toggle:hover{background:color-mix(in srgb, currentColor 16%, transparent)}' +
      '.sg2-forkmark{opacity:.4}' +
      '.sg2-sess.sg2-fork{position:relative}' +
      '.sg2-sess.sg2-fork::before{content:"";position:absolute;left:-7px;top:0;bottom:0;width:1px;background:color-mix(in srgb, currentColor 18%, transparent)}' +
      '.sg2-dot{width:9px;height:9px;border-radius:3px;flex:0 0 auto;border:1px solid color-mix(in srgb, currentColor 16%, transparent)}' +
      '.sg2-name{flex:1;min-width:0;overflow:hidden;white-space:nowrap;text-overflow:ellipsis}' +
      '.sg2-count{font-size:10px;opacity:.45;flex:0 0 auto}' +
      '.sg2-time{font-size:10px;opacity:.42;flex:0 0 auto}' +
      '.sg2-sess.sg2-prio{gap:4px}' +
      '.sg2-sess.sg2-prio .sg2-name{font-size:11px;line-height:16px}' +
      '.sg2-sess.sg2-prio .sg2-time{font-size:9px;opacity:.5}' +
      '.sg2-plabel{flex:0 0 auto;font-size:9px;line-height:13px;padding:0 3px;border-radius:3px;border:1px solid transparent;opacity:.95}' +
      '.sg2-plabel.p0{color:#ef8b86;background:rgba(226,114,110,.16);border-color:rgba(226,114,110,.4)}' +
      '.sg2-plabel.p1{color:#7ea6f5;background:rgba(91,141,239,.16);border-color:rgba(91,141,239,.4)}' +
      '.sg2-plabel.p2{color:#5fc292;background:rgba(76,175,125,.14);border-color:rgba(76,175,125,.36)}' +
      '.sg2-plabel.p3{color:inherit;background:color-mix(in srgb,currentColor 8%,transparent);border-color:color-mix(in srgb,currentColor 18%,transparent);opacity:.6}' +
      '.sg2-more{opacity:0;font-size:13px;padding:0 4px;border-radius:4px;flex:0 0 auto}' +
      '.sg2-row:hover .sg2-more{opacity:.6}' +
      '.sg2-more:hover{background:color-mix(in srgb, currentColor 16%, transparent);opacity:1}' +
      '.sg2-acts{display:flex;align-items:center;gap:2px;flex:0 0 auto}' +
      '.sg2-mini{font-size:11px;opacity:.5;padding:0 4px;border-radius:4px;cursor:pointer;flex:0 0 auto}' +
      '.sg2-mini:hover{background:color-mix(in srgb, currentColor 15%, transparent);opacity:1}' +
      '.sg2-over{box-shadow:inset 0 0 0 1px ' + ACCENT + '}' +
      // 当前打开会话：一条金色「彩带」从左扫到右（刷新一次扫一次），比描边/填充更容易与分组配色区分
      '.sg2-sess.sg2-cur{border-color:color-mix(in srgb, #e0a44a 55%, transparent);overflow:hidden}' +
      '.sg2-sess.sg2-cur::before{content:"";position:absolute;inset:0;border-radius:5px;pointer-events:none;z-index:7;mix-blend-mode:screen;' +
      'background:linear-gradient(100deg,rgba(255,255,255,0) 43%,rgba(255,255,255,.10) 47%,rgba(255,214,120,.55) 49%,rgba(255,236,180,.85) 50%,rgba(255,214,120,.55) 51%,rgba(255,255,255,.10) 53%,rgba(255,255,255,0) 57%);' +
      'background-size:220% 100%;background-repeat:no-repeat;background-position:170% 0;' +
      'animation:sg2-sweep 1.9s cubic-bezier(.45,.05,.35,1) infinite}' +
      '.sg2-sess.sg2-cur::after{content:"";position:absolute;inset:0;border-radius:5px;pointer-events:none;z-index:8;' +
      'background:linear-gradient(90deg,rgba(224,164,74,.85) 0,rgba(224,164,74,.28) 3px,rgba(224,164,74,0) 4px)}' +
      '@keyframes sg2-sweep{0%{background-position:160% 0}55%{background-position:-60% 0}100%{background-position:-60% 0}}' +
      '@media (prefers-reduced-motion: reduce){.sg2-sess.sg2-cur::before{animation:none;background-position:50% 0;opacity:.55}}' +
      '.sg2-sess.sg2-drag,.sg2-ghead.sg2-drag{opacity:.45}' +
      '.sg2-row.sg2-before::before{content:"";position:absolute;z-index:9;left:6px;right:6px;top:-1px;height:3px;border-radius:2px;background:' + ACCENT + ';box-shadow:0 0 0 1px color-mix(in srgb, ' + ACCENT + ' 40%, transparent)}' +
      '.sg2-row.sg2-after::after{content:"";position:absolute;z-index:9;left:6px;right:6px;bottom:-1px;height:3px;border-radius:2px;background:' + ACCENT + ';box-shadow:0 0 0 1px color-mix(in srgb, ' + ACCENT + ' 40%, transparent)}' +
      '.sg2-sess{position:relative;border:1px solid transparent}' +
      '.sg2-ghead{position:relative}' +
      '.sg2-rename{flex:1;min-width:0;height:22px;border-radius:4px;border:1px solid ' + ACCENT + ';background:color-mix(in srgb, currentColor 6%, transparent);color:inherit;font-size:12px;padding:0 4px;outline:none}' +
      '.sg2-pool{margin-top:4px;border-top:1px solid color-mix(in srgb, currentColor 10%, transparent);padding-top:2px}' +
      '.sg2-pool.sg2-over{box-shadow:inset 0 0 0 1px ' + ACCENT + ';border-radius:6px}' +
      '.sg2-pool-head{font-weight:600;opacity:.8}' +
      '.sg2-foot{display:flex;align-items:center;gap:6px;padding:4px 8px;border-top:1px solid color-mix(in srgb, currentColor 10%, transparent);font-size:10px;opacity:.5;white-space:nowrap;overflow:hidden}' +
      '.sg2-foot .sg2-grow{flex:1}' +
      '.sg2-banner{margin:4px 8px;padding:5px 8px;border-radius:6px;font-size:11px;line-height:1.4;background:color-mix(in srgb, #e0a33a 18%, transparent);border:1px solid color-mix(in srgb, #e0a33a 40%, transparent)}' +
      '.sg2-banner.is-err{background:color-mix(in srgb, #e2726e 18%, transparent);border-color:color-mix(in srgb, #e2726e 45%, transparent)}' +
      '.sg2-auto{display:flex;align-items:center;gap:6px;margin:4px 8px;padding:5px 8px;border-radius:6px;font-size:11px;line-height:1.4;background:color-mix(in srgb, #5b8def 14%, transparent);border:1px solid color-mix(in srgb, #5b8def 32%, transparent)}' +
      '.sg2-auto-txt{flex:1;min-width:0;overflow:hidden;text-overflow:ellipsis;white-space:nowrap}' +
      '.sg2-auto-btn{flex:0 0 auto;border:1px solid color-mix(in srgb, currentColor 30%, transparent);border-radius:4px;background:transparent;color:inherit;font:inherit;font-size:11px;padding:0 6px;height:18px;cursor:pointer}' +
      '.sg2-auto-btn:hover{background:color-mix(in srgb, currentColor 12%, transparent)}' +
      '.sg2-auto-x{flex:0 0 auto;border:0;background:transparent;color:inherit;font:inherit;font-size:13px;line-height:1;opacity:.6;cursor:pointer;padding:0 2px}' +
      '.sg2-auto-x:hover{opacity:1}' +
      '.sg2-menu{position:fixed;z-index:60;min-width:150px;padding:4px;border-radius:8px;font-size:12px;color:inherit;border:1px solid color-mix(in srgb, currentColor 18%, transparent);background:color-mix(in srgb, currentColor 8%, Canvas);backdrop-filter:blur(14px);box-shadow:0 10px 28px rgba(0,0,0,.28)}' +
      '.sg2-menu-item{display:flex;align-items:center;gap:6px;height:27px;padding:0 8px;border-radius:5px;cursor:pointer;white-space:nowrap}' +
      '.sg2-menu-item:hover{background:color-mix(in srgb, currentColor 12%, transparent)}' +
      '.sg2-menu-item.sg2-danger{color:#e2726e}' +
      '.sg2-menu-ico{width:14px;opacity:.7;text-align:center;flex:0 0 14px;font-size:11px}' +
      '.sg2-menu-head{font-size:10px;opacity:.5;padding:4px 8px 2px}' +
      '.sg2-sep{height:1px;margin:4px 6px;background:color-mix(in srgb, currentColor 12%, transparent)}' +
      '.sg2-color-pop{min-width:186px;padding:8px}' +
      '.sg2-color-row{display:flex;align-items:center;gap:8px;margin-bottom:6px}' +
      '.sg2-color-input{width:38px;height:26px;padding:0;border:1px solid color-mix(in srgb, currentColor 22%, transparent);border-radius:5px;background:transparent;cursor:pointer}' +
      '.sg2-color-swatches{display:flex;gap:5px;flex-wrap:wrap;margin-bottom:4px}' +
      '.sg2-color-section{margin:2px 0 6px}' +
      '.sg2-color-cap{display:block;font-size:10px;opacity:.55;margin:2px 0 4px}' +
      '.sg2-swatch{width:16px;height:16px;border-radius:4px;cursor:pointer;border:1px solid color-mix(in srgb, currentColor 20%, transparent)}' +
      '.sg2-swatch.sg2-on{outline:2px solid ' + ACCENT + ';outline-offset:1px}' +
      '.sg2-dlg-mask{position:fixed;inset:0;z-index:130;display:flex;align-items:center;justify-content:center;background:rgba(15,17,22,.30)}' +
      '.sg2-dlg{width:min(420px,86vw);padding:14px 14px 12px;border-radius:12px;display:flex;flex-direction:column;gap:10px;border:1px solid color-mix(in srgb, currentColor 16%, transparent);background:color-mix(in srgb, currentColor 6%, Canvas);box-shadow:0 18px 44px rgba(0,0,0,.34)}' +
      '.sg2-dlg-title{font-size:13px;font-weight:600}' +
      '.sg2-dlg-input{height:30px;padding:0 9px;border-radius:7px;font:inherit;font-size:12.5px;color:inherit;background:color-mix(in srgb, currentColor 4%, Canvas);border:1px solid color-mix(in srgb, currentColor 22%, transparent);outline:none}' +
      '.sg2-dlg-input:focus{border-color:' + ACCENT + '}' +
      '.sg2-dlg-error{font-size:11.5px;color:#e2726e}' +
      '.sg2-dlg-actions{display:flex;justify-content:flex-end;gap:8px;margin-top:2px}' +
      '.sg2-dlg-btn{height:27px;padding:0 12px;border-radius:6px;font:inherit;font-size:12px;cursor:pointer;color:inherit;background:color-mix(in srgb, currentColor 8%, transparent);border:1px solid color-mix(in srgb, currentColor 16%, transparent)}' +
      '.sg2-dlg-btn:hover{background:color-mix(in srgb, currentColor 14%, transparent)}' +
      '.sg2-dlg-btn:disabled{opacity:.55;cursor:default}' +
      '.sg2-dlg-ok{background:' + ACCENT + ';border-color:' + ACCENT + ';color:#fff}' +
      '.sg2-ag-mask{position:fixed;inset:0;z-index:140;display:flex;align-items:center;justify-content:center;background:rgba(15,17,22,.36)}' +
      '.sg2-ag{width:min(920px,calc(100vw - 36px));height:min(670px,calc(100vh - 48px));display:flex;flex-direction:column;overflow:hidden;border-radius:14px;border:1px solid color-mix(in srgb, currentColor 18%, transparent);background:color-mix(in srgb, currentColor 5%, Canvas);box-shadow:0 24px 64px rgba(0,0,0,.42);font-size:12.5px}' +
      '.sg2-ag-head{display:flex;align-items:center;gap:8px;padding:10px 14px 8px;border-bottom:1px solid color-mix(in srgb, currentColor 12%, transparent)}' +
      '.sg2-ag-title{font-size:13px;font-weight:600}' +
      '.sg2-ag-tabs{display:flex;gap:4px;margin-left:8px}' +
      '.sg2-ag-tab{height:26px;padding:0 10px;border-radius:7px;font:inherit;font-size:12px;cursor:pointer;color:inherit;background:transparent;border:1px solid transparent;opacity:.7}' +
      '.sg2-ag-tab.on{opacity:1;background:color-mix(in srgb, currentColor 10%, transparent);border-color:color-mix(in srgb, currentColor 16%, transparent)}' +
      '.sg2-ag-tab .cnt{margin-left:4px;display:inline-block;min-width:15px;padding:0 4px;border-radius:8px;font-size:10px;line-height:15px;text-align:center;background:color-mix(in srgb, currentColor 12%, transparent);opacity:.85}' +
      '.sg2-ag-x{margin-left:auto;width:26px;height:26px;border-radius:7px;border:none;background:transparent;color:inherit;cursor:pointer;font-size:14px;opacity:.7}' +
      '.sg2-ag-x:hover{background:color-mix(in srgb, currentColor 10%, transparent);opacity:1}' +
      '.sg2-ag-ctx{padding:7px 14px;font-size:11.5px;border-bottom:1px solid color-mix(in srgb, currentColor 8%, transparent);background:color-mix(in srgb, currentColor 3%, transparent);display:flex;align-items:center;gap:8px}' +
      '.sg2-ag-ctx b{font-weight:600}' +
      '.sg2-ag-body{flex:1;min-height:0;display:flex}' +
      '.sg2-ag-list{width:250px;flex:0 0 250px;overflow:auto;padding:8px;border-right:1px solid color-mix(in srgb, currentColor 10%, transparent);display:flex;flex-direction:column;gap:5px}' +
      '.sg2-ag-item{display:flex;align-items:center;gap:6px;padding:6px 8px;border-radius:8px;cursor:pointer;border:1px solid transparent}' +
      '.sg2-ag-item:hover{background:color-mix(in srgb, currentColor 7%, transparent)}' +
      '.sg2-ag-item.on{background:color-mix(in srgb, currentColor 10%, transparent);border-color:color-mix(in srgb, currentColor 16%, transparent)}' +
      '.sg2-ag-item .em{font-size:14px;width:18px;text-align:center;flex:0 0 18px}' +
      '.sg2-ag-item .nm{flex:1;min-width:0;overflow:hidden;text-overflow:ellipsis;white-space:nowrap}' +
      '.sg2-ag-item .unread{flex:0 0 auto;min-width:15px;height:15px;padding:0 4px;border-radius:8px;background:#e2726e;color:#fff;font-size:9.5px;line-height:15px;text-align:center;font-weight:600}' +
      '.sg2-ag-item .bound{flex:0 0 auto;font-size:9.5px;opacity:.55}' +
      '.sg2-ag-item .pipe{flex:0 0 auto;font-size:9px;line-height:14px;padding:0 5px;border-radius:7px;background:color-mix(in srgb, currentColor 9%, transparent);opacity:.7}' +
      '.sg2-ag-group{font-size:10.5px;opacity:.55;padding:7px 6px 1px;display:block;overflow:hidden;text-overflow:ellipsis;white-space:nowrap}' +
      '.sg2-ag-main{flex:1;min-width:0;overflow:auto;padding:10px 14px 12px;display:flex;flex-direction:column;gap:8px}' +
      '.sg2-ag-row{display:flex;gap:8px;align-items:center}' +
      '.sg2-ag-row > label{flex:0 0 64px;font-size:11.5px;opacity:.65}' +
      '.sg2-ag-in{flex:1;min-width:0;height:28px;padding:0 8px;border-radius:7px;font:inherit;font-size:12.5px;color:inherit;background:color-mix(in srgb, currentColor 4%, Canvas);border:1px solid color-mix(in srgb, currentColor 18%, transparent);outline:none}' +
      '.sg2-ag-in:focus{border-color:' + ACCENT + '}' +
      '.sg2-ag-in.emoji{flex:0 0 46px;text-align:center}' +
      '.sg2-ag-ta{width:100%;box-sizing:border-box;min-height:104px;resize:vertical;padding:8px;border-radius:8px;font:inherit;font-size:12px;line-height:1.55;color:inherit;background:color-mix(in srgb, currentColor 4%, Canvas);border:1px solid color-mix(in srgb, currentColor 18%, transparent);outline:none;font-family:ui-monospace,Consolas,monospace}' +
      '.sg2-ag-ta:focus{border-color:' + ACCENT + '}' +
      '.sg2-ag-lbl{font-size:11px;opacity:.62;margin-top:2px;display:flex;align-items:center;gap:6px}' +
      '.sg2-ag-actions{display:flex;flex-wrap:wrap;gap:6px;align-items:center}' +
      '.sg2-ag-btn{height:27px;padding:0 10px;border-radius:6px;font:inherit;font-size:12px;cursor:pointer;color:inherit;background:color-mix(in srgb, currentColor 8%, transparent);border:1px solid color-mix(in srgb, currentColor 16%, transparent)}' +
      '.sg2-ag-btn:hover{background:color-mix(in srgb, currentColor 14%, transparent)}' +
      '.sg2-ag-btn:disabled{opacity:.5;cursor:default}' +
      '.sg2-ag-btn.primary{background:' + ACCENT + ';border-color:' + ACCENT + ';color:#fff}' +
      '.sg2-ag-btn.danger{color:#e2726e}' +
      '.sg2-ag-msg{font-size:11.5px;padding:5px 8px;border-radius:6px;background:color-mix(in srgb, #2fb67c 16%, transparent);border:1px solid color-mix(in srgb, #2fb67c 36%, transparent)}' +
      '.sg2-ag-msg.err{background:color-mix(in srgb, #e2726e 14%, transparent);border-color:color-mix(in srgb, #e2726e 36%, transparent);color:#e2726e}' +
      '.sg2-ag-hint{font-size:11px;opacity:.55;line-height:1.55}' +
      '.sg2-ag-empty{opacity:.5;font-size:12px;padding:10px 4px;line-height:1.55}' +
      '.sg2-ag-bk{display:flex;align-items:center;gap:8px;padding:7px 9px;border-radius:8px;border:1px solid color-mix(in srgb, currentColor 12%, transparent)}' +
      '.sg2-ag-bk .info{flex:1;min-width:0}' +
      '.sg2-ag-bk .t{font-size:12.5px;display:flex;align-items:center;gap:6px}' +
      '.sg2-ag-bk .kind{font-size:9.5px;padding:1px 5px;border-radius:5px;background:color-mix(in srgb, currentColor 10%, transparent);opacity:.8}' +
      '.sg2-ag-bk .m{font-size:10.5px;opacity:.55;margin-top:1px}' +
      '.sg2-ag-badge{font-size:11px;flex:0 0 auto;opacity:.9;margin-right:1px}' +
      '.sg2-page{display:flex;flex-direction:column;gap:10px;padding:16px;font-size:13px;line-height:1.6;height:100%;box-sizing:border-box;overflow:auto}' +
      '.sg2-page-title{font-size:16px;font-weight:600}' +
      '.sg2-page-desc{opacity:.7;max-width:760px}' +
      '.sg2-page-actions{display:flex;gap:8px;flex-wrap:wrap}' +
      '.sg2-page-btn{height:30px;padding:0 12px;border-radius:7px;border:1px solid color-mix(in srgb, currentColor 22%, transparent);background:transparent;color:inherit;font-size:12px;cursor:pointer}' +
      '.sg2-page-btn.sg2-primary{background:' + ACCENT + ';border-color:' + ACCENT + ';color:#fff}' +
      '.sg2-page-box{flex:1;min-height:260px;display:flex;flex-direction:column;border:1px solid color-mix(in srgb, currentColor 16%, transparent);border-radius:9px;overflow:hidden}'

    /* -------------------------------------------------------- components */

    // -------------------------------------------------- fork 血缘（推断）
    // DSH 的普通分叉不写 parentSessionId（见 app.asar 注释：fork 只复制事件前缀），
    // 但会继承 isSeeded=true，且标题由 DSH 自动追加「 (N)」序号。
    // 所以用「同工作区 + 同一标题基名」聚类成一条链：无序号者为母会话，带序号者为分叉。
    function titleBase(value) {
      return String(value || '')
        .replace(/\s*[（(]\s*\d{1,3}\s*[)）]\s*$/, '')
        .trim()
    }

    function titleOrdinal(value) {
      const m = String(value || '').match(/[（(]\s*(\d{1,3})\s*[)）]\s*$/)
      return m ? Number(m[1]) : 0
    }

    function computeLineage(list) {
      const buckets = new Map()
      ;(list || []).forEach((s) => {
        if (!s || !s.id) return
        const base = titleBase(s.title) || s.id
        const key = (s.workspaceId || '') + '|' + base
        if (!buckets.has(key)) buckets.set(key, [])
        buckets.get(key).push(s)
      })
      const parentOf = new Map()
      const childrenOf = new Map()
      const rootOf = new Map()
      const chainSize = new Map()
      buckets.forEach((group) => {
        const ordered = group.slice().sort((a, b) => (a.createdAt || 0) - (b.createdAt || 0))
        // 根要选「还活着的那条」：历史分叉多半被归档了，若拿归档的当根，
        // 整条链的归属会跟着落到「未分组/归档」，活跃的分叉反而看不见。
        const alive = group.filter((s) => !s.archived)
        const pool0 = alive.length ? alive : ordered
        const withOrd0 = pool0.filter((s) => titleOrdinal(s.title) === 0)
        const root = (withOrd0.length ? withOrd0 : pool0)[0] || ordered[0]
        // DSH 的 fork 会在身份里留 isSeeded / inheritedEventCount；没有任何 fork 信号时
        // 才把同名的独立会话视为同一条链。
        const signal = group.some((s) => s.seeded === true || (s.inherited || 0) > 0 || titleOrdinal(s.title) > 0)
        if (!signal) {
          group.forEach((s) => rootOf.set(s.id, s.id))
          return
        }
        const kids = group.filter((s) => s.id !== root.id)
        if (!kids.length) {
          group.forEach((s) => rootOf.set(s.id, s.id))
          return
        }
        kids.sort((a, b) => {
          const da = a.seeded === true || (a.inherited || 0) > 0 ? 0 : 1
          const db = b.seeded === true || (b.inherited || 0) > 0 ? 0 : 1
          return da - db || titleOrdinal(a.title) - titleOrdinal(b.title) || (a.createdAt || 0) - (b.createdAt || 0)
        })
        childrenOf.set(root.id, kids)
        chainSize.set(root.id, kids.length + 1)
        rootOf.set(root.id, root.id)
        kids.forEach((s) => {
          rootOf.set(s.id, root.id)
          parentOf.set(s.id, root.id)
        })
      })
      return { parentOf, childrenOf, rootOf, chainSize }
    }

    function SessionRow({ session, onOpen, onMenu, color, currentId, onDropTo, depth, kidCount, forkOpen, onToggleFork, isFork, prio, agent }) {
      const [pos, setPos] = React.useState(null)
      const [dragging, setDragging] = React.useState(false)
      const isCurrent = currentId ? session.id === currentId : session.id === (lastOpenedId || '')

      const clear = () => {
        setPos(null)
        setDragging(false)
      }

      const onDragStart = (e) => {
        dragPayload = { kind: 'session', id: session.id }
        setDragging(true)
        try {
          e.dataTransfer.setData(DRAG_TYPE, session.id)
          e.dataTransfer.setData('text/plain', session.title || session.id)
          e.dataTransfer.effectAllowed = 'move'
        } catch (err) {
          /* ignore */
        }
      }

      const onDragOver = (e) => {
        if (!isSessionDrag(e)) return
        e.preventDefault()
        e.stopPropagation()
        try {
          e.dataTransfer.dropEffect = 'move'
        } catch (err) {
          /* ignore */
        }
        const r = e.currentTarget.getBoundingClientRect()
        setPos(e.clientY - r.top < r.height / 2 ? 'before' : 'after')
      }

      const st = statusOf(session.id)
      const title = st ? st.label + ' · ' + (session.title || session.id) : session.title || session.id
      const indent = Math.max(0, depth || 0)
      return h(
        'div',
        {
          className: 'sg2-row sg2-sess' + (isCurrent ? ' sg2-cur' : '') + (dragging ? ' sg2-drag' : '') + (pos === 'before' ? ' sg2-before' : pos === 'after' ? ' sg2-after' : '') + (indent > 0 ? ' sg2-fork' : '') + (prio ? ' sg2-prio' : ''),
          draggable: true,
          title: title,
          style:
            indent > 0 || color
              ? Object.assign(
                  {},
                  indent > 0 ? { marginLeft: indent * 14 + 'px' } : null,
                  color ? { background: color, color: textOn(color), boxShadow: 'inset 2px 0 0 rgba(0,0,0,.28)' } : null
                )
              : undefined,
          onClick: (e) => {
            if (e) {
              e.preventDefault()
              e.stopPropagation()
            }
            if (onOpen) onOpen(session.id)
          },
          onContextMenu: (e) => {
            e.preventDefault()
            e.stopPropagation()
            if (onMenu) onMenu(session.id, e)
          },
          onDragStart,
          onDragOver,
          onDragEnter: onDragOver,
          onDragLeave: (e) => {
            if (e && e.currentTarget && e.relatedTarget && e.currentTarget.contains(e.relatedTarget)) return
            clear()
          },
          onDrop: (e) => {
            if (!isSessionDrag(e)) return
            e.preventDefault()
            e.stopPropagation()
            const at = pos || 'after'
            clear()
            const payload = dragPayload
            dragPayload = null
            const fromId = payload && payload.kind === 'session' ? payload.id : ''
            if (!fromId || fromId === session.id) return
            if (onDropTo) onDropTo(at, fromId)
          },
          onDragEnd: () => {
            dragPayload = null
            clear()
          }
        },
        kidCount > 0
          ? h('span', {
              className: 'sg2-caret sg2-fork-toggle',
              title: forkOpen ? '收起 ' + kidCount + ' 个分叉' : '展开 ' + kidCount + ' 个分叉',
              onClick: (e) => {
                e.preventDefault()
                e.stopPropagation()
                if (onToggleFork) onToggleFork(session.id)
              }
            }, forkOpen ? '▾' : '▸')
          : isFork
            ? h('span', { className: 'sg2-caret sg2-forkmark', title: '分叉自同一母会话' }, '└')
            : h('span', { className: 'sg2-caret sg2-hidden' }, ''),
        st ? h('span', { className: 'sg2-dot', title: st.label, style: { background: st.color, borderColor: st.color } }) : null,
        prio ? h('span', { className: 'sg2-plabel p' + prio.rank, title: '优先级：' + prio.label }, prio.label) : null,
        agent ? h('span', { className: 'sg2-ag-badge', title: 'Agent：' + agent.name + (agent.description ? ' · ' + agent.description : '') }, agent.emoji || '🤖') : null,
        h('span', { className: 'sg2-name' }, text(session.title || session.id, 80)),
        h('span', { className: 'sg2-time' }, relTime(session.updatedAt))
      )
    }

    function GroupRow({ group, depth, tree, rowsOf, config, actions, openSession, currentId, onMenu, onSessionMenu, editReq, forkOpen, onToggleFork, agentOf }) {
      const [editing, setEditing] = React.useState(false)
      const [draft, setDraft] = React.useState(group.name)
      const [over, setOver] = React.useState(false)
      const [pos, setPos] = React.useState('')
      const [dragging, setDragging] = React.useState(false)

      React.useEffect(() => {
        if (editReq && editReq.id === group.id && editReq.n) {
          setDraft(group.name)
          setEditing(true)
        }
      }, [editReq && editReq.n, group.id])

      const commit = () => {
        setEditing(false)
        actions.rename(group.id, draft)
      }

      const kids = tree.get(group.id) || []
      const allRows = rowsOf(group.id)
      const sessionCount = allRows.length
      const rows = allRows.filter((r) => (r.ancestors || []).every((a) => (forkOpen || {})[a]))
      const closed = config.groups.filter((g) => g.id === group.id)[0]
      const on = closed ? !closed.collapsed : true

      // 拖分组经过组头时按上/中/下三档判定落点：上=插到它前面（同级），下=插到它后面（同级），中=成为它的子组。
      const dropPos = (e) => {
        const r = e.currentTarget.getBoundingClientRect()
        const y = (e.clientY - r.top) / Math.max(1, r.height)
        return y < 0.3 ? 'before' : y > 0.7 ? 'after' : 'child'
      }

      return h(
        'div',
        { className: 'sg2-gwrap' },
        h(
          'div',
          {
            className:
              'sg2-row sg2-ghead' +
              (over ? ' sg2-over' : '') +
              (dragging ? ' sg2-drag' : '') +
              (pos === 'before' ? ' sg2-before' : pos === 'after' ? ' sg2-after' : ''),
            draggable: !editing,
            style: Object.assign(
              { marginLeft: depth * 12 + 'px' },
              group.color ? { background: group.color, color: textOn(group.color) } : null
            ),
            title: group.name,
            onClick: (e) => {
              const t = e && e.target
              if (t && t.closest && t.closest('button,input,textarea,.sg2-more')) return
              actions.toggle(group.id)
            },
            onContextMenu: (e) => {
              e.preventDefault()
              e.stopPropagation()
              if (onMenu) onMenu(group.id, e)
            },
            onDragStart: (e) => {
              if (editing) {
                e.preventDefault()
                return
              }
              e.stopPropagation()
              dragPayload = { kind: 'group', id: group.id }
              setDragging(true)
              try {
                e.dataTransfer.effectAllowed = 'move'
                e.dataTransfer.setData(DRAG_TYPE_GROUP, group.id)
                e.dataTransfer.setData('text/plain', group.name)
              } catch {}
            },
            onDragEnd: () => {
              setDragging(false)
              setOver(false)
              setPos('')
              dragPayload = null
            },
            onDragOver: (e) => {
              const g = isGroupDrag(e)
              if (!g && !isSessionDrag(e)) return
              e.preventDefault()
              e.stopPropagation()
              e.dataTransfer.dropEffect = 'move'
              if (g) {
                const p = dropPos(e)
                setPos(p)
                setOver(p === 'child')
              } else {
                setPos('')
                setOver(true)
              }
            },
            onDragLeave: (e) => {
              if (e.currentTarget && e.relatedTarget && e.currentTarget.contains(e.relatedTarget)) return
              setOver(false)
              setPos('')
            },
            onDrop: (e) => {
              const g = isGroupDrag(e)
              const s = isSessionDrag(e)
              const p = g ? dropPos(e) : ''
              setOver(false)
              setPos('')
              if (!g && !s) return
              e.preventDefault()
              e.stopPropagation()
              const payload = dragPayload
              dragPayload = null
              if (g && payload && payload.kind === 'group') {
                actions.moveGroup(payload.id, group.id, p)
                return
              }
              if (s && payload && payload.kind === 'session') {
                actions.moveSession(payload.id, group.id, null, 'after')
              }
            }
          },
          sessionCount > 0 || kids.length > 0
            ? h('span', {
                className: 'sg2-caret sg2-group-toggle',
                title: on ? '收起分组' : '展开分组',
                onClick: (e) => {
                  e.preventDefault()
                  e.stopPropagation()
                  actions.toggle(group.id)
                }
              }, on ? '▾' : '▸')
            : h('span', { className: 'sg2-caret sg2-hidden' }, ''),
          editing
            ? h('input', {
                className: 'sg2-rename',
                value: draft,
                autoFocus: true,
                onChange: (e) => setDraft(e.target.value),
                onClick: (e) => e.stopPropagation(),
                onKeyDown: (e) => {
                  if (e.key === 'Enter') commit()
                  if (e.key === 'Escape') {
                    setEditing(false)
                    setDraft(group.name)
                  }
                },
                onBlur: commit
              })
            : h('span', { className: 'sg2-name' }, text(group.name, 60)),
          h('span', {
            className: 'sg2-more',
            title: '重命名分组',
            onClick: (e) => {
              e.stopPropagation()
              setDraft(group.name)
              setEditing(true)
            }
          }, '✎'),
          h('span', { className: 'sg2-count' }, String(sessionCount)),
          h('span', {
            className: 'sg2-more',
            title: '更多操作（右键同款菜单）',
            onClick: (e) => {
              e.stopPropagation()
              if (onMenu) onMenu(group.id, e)
            }
          }, '⋯')
        ),
        on
          ? rows.map((row) =>
              h(SessionRow, {
                key: row.session.id,
                session: row.session,
                depth: row.depth,
                kidCount: row.kidCount,
                forkOpen: !!forkOpen[row.session.id],
                onToggleFork,
                isFork: row.isFork,
                agent: agentOf ? agentOf(row.session.id) : null,
                color: config.sessionColors[row.session.id],
                currentId,
                onDropTo: (pos, fromId) => actions.moveSession(fromId || row.session.id, group.id, row.session.id, pos),
                onOpen: openSession,
                onMenu: onSessionMenu
              })
            )
          : null,
        on
          ? kids.map((g) =>
              h(GroupRow, {
                key: g.id,
                group: g,
                depth: depth + 1,
                tree,
                rowsOf,
                config,
                actions,
                openSession,
                currentId,
                onMenu,
                onSessionMenu,
                editReq,
                forkOpen,
                onToggleFork,
                agentOf
              })
            )
          : null
      )
    }

    function MenuItems({ items, x, y, onClose, width }) {
      const ref = React.useRef(null)
      const size = useWindowSize()
      const [pos, setPos] = React.useState(() => ({ left: x, top: y }))

      React.useLayoutEffect(() => {
        const el = ref.current
        if (!el) return
        const r = el.getBoundingClientRect()
        const w = width || 160
        const left = clamp(x, 6, Math.max(6, size.w - Math.max(w, r.width) - 8))
        const top = clamp(y, 6, Math.max(6, size.h - r.height - 8))
        setPos({ left, top })
      }, [x, y, width, size.w, size.h])

      React.useEffect(() => {
        const down = (ev) => {
          if (ref.current && !ref.current.contains(ev.target)) onClose()
        }
        const key = (ev) => {
          if (ev.key === 'Escape') onClose()
        }
        document.addEventListener('mousedown', down, true)
        document.addEventListener('keydown', key)
        return () => {
          document.removeEventListener('mousedown', down, true)
          document.removeEventListener('keydown', key)
        }
      }, [onClose])

      return h(
        'div',
        { ref, className: 'sg2-menu', style: { left: pos.left + 'px', top: pos.top + 'px' }, onClick: (e) => e.stopPropagation() },
        items.map((item, i) => {
          if (!item) return null
          if (item.sep) return h('div', { key: 'sep' + i, className: 'sg2-sep' })
          if (item.header) return h('div', { key: 'h' + i, className: 'sg2-menu-head' }, item.header)
          return h(
            'div',
            {
              key: 'i' + i,
              className: 'sg2-menu-item' + (item.danger ? ' sg2-danger' : ''),
              title: item.title || item.label,
              onClick: () => {
                onClose()
                if (item.run) item.run()
              }
            },
            h('span', { className: 'sg2-menu-ico' }, item.icon || ''),
            h('span', { className: 'sg2-menu-label' }, item.label)
          )
        })
      )
    }

    function ColorPop({ x, y, value, recent, onPick, onRemember, onClose }) {
      const ref = React.useRef(null)
      React.useEffect(() => {
        const down = (ev) => {
          if (ref.current && !ref.current.contains(ev.target)) onClose()
        }
        document.addEventListener('mousedown', down, true)
        return () => document.removeEventListener('mousedown', down, true)
      }, [onClose])
      return h(
        'div',
        {
          ref,
          className: 'sg2-menu sg2-color-pop',
          style: { left: clamp(x, 6, Math.max(6, (window.innerWidth || 1200) - 206)) + 'px', top: clamp(y, 6, Math.max(6, (window.innerHeight || 800) - 150)) + 'px' }
        },
        h(
          'div',
          { className: 'sg2-color-row' },
          h('input', { type: 'color', className: 'sg2-color-input', value: hexColor(value) || '#4f6ef7', onChange: (e) => onPick(e.target.value) }),
          h('span', { className: 'sg2-menu-label' }, '调色盘')
        ),
        recent && recent.length
          ? h(
              'div',
              { className: 'sg2-color-section' },
              h('span', { className: 'sg2-color-cap' }, '最近使用'),
              h(
                'div',
                { className: 'sg2-color-swatches' },
                recent.slice(0, 9).map((c) =>
                  h('span', {
                    key: 'r:' + c,
                    className: 'sg2-swatch' + (hexColor(value) === c ? ' sg2-on' : ''),
                    style: { background: c },
                    title: c,
                    onClick: () => onPick(c)
                  })
                )
              )
            )
          : null,
        h(
          'div',
          { className: 'sg2-color-swatches' },
          SWATCHES.map((c) =>
            h('span', {
              key: c,
              className: 'sg2-swatch' + (hexColor(value) === c ? ' sg2-on' : ''),
              style: { background: c },
              title: c,
              onClick: () => onPick(c)
            })
          )
        ),
        h('div', { className: 'sg2-menu-item', onClick: () => onPick('') }, '清除颜色')
      )
    }

    /** 会话改名对话框：Enter 提交、Esc 取消、中文输入法组词时不误提交。 */
    function RenameDialog({ state, onClose, onDone }) {
      const [value, setValue] = React.useState(state.value || '')
      const [busy, setBusy] = React.useState(false)
      const [error, setError] = React.useState('')
      const inputRef = React.useRef(null)
      React.useEffect(() => {
        const timer = setTimeout(() => {
          const el = inputRef.current
          if (!el) return
          el.focus()
          try {
            el.select()
          } catch (err) {}
        }, 24)
        return () => clearTimeout(timer)
      }, [])
      const submit = async () => {
        const next = value.trim()
        if (!next || busy) return
        setBusy(true)
        setError('')
        try {
          await renameSessionTitle(state.id, next)
          if (onDone) onDone(next)
          onClose()
        } catch (err) {
          setError(String((err && err.message) || err))
          setBusy(false)
        }
      }
      return h(
        'div',
        {
          className: 'sg2-dlg-mask',
          onMouseDown: (e) => {
            if (e.target === e.currentTarget) onClose()
          }
        },
        h(
          'div',
          { className: 'sg2-dlg' },
          h('div', { className: 'sg2-dlg-title' }, '重命名会话'),
          h('input', {
            ref: inputRef,
            className: 'sg2-dlg-input',
            value,
            placeholder: '会话标题',
            disabled: busy,
            onChange: (e) => setValue(e.target.value),
            onKeyDown: (e) => {
              if (e.key === 'Escape') {
                e.preventDefault()
                onClose()
                return
              }
              if (e.key === 'Enter' && !(e.nativeEvent && e.nativeEvent.isComposing)) {
                e.preventDefault()
                submit()
              }
            }
          }),
          error ? h('div', { className: 'sg2-dlg-error' }, error) : null,
          h(
            'div',
            { className: 'sg2-dlg-actions' },
            h('button', { type: 'button', className: 'sg2-dlg-btn', disabled: busy, onClick: onClose }, '取消'),
            h('button', { type: 'button', className: 'sg2-dlg-btn sg2-dlg-ok', disabled: busy || !value.trim(), onClick: submit }, busy ? '保存中…' : '保存')
          )
        ),
        h(
          'div',
          { className: 'sg2-ag-actions', style: { marginTop: '18px', borderTop: '1px solid rgba(128,128,128,.25)', paddingTop: '14px', flexWrap: 'wrap' } },
          h('div', { style: { flex: '1 1 100%', fontWeight: 600, marginBottom: '2px' } }, '自定义集成备份（防 DSH 更新覆盖）'),
          h('div', { className: 'sg2-ag-hint', style: { flex: '1 1 100%' } },
            '备份 profile 配置（package.json / cordis.patch.yml / created-plugins）、link: 插件源码、被补丁官方包的 .bak+live 文件、home 关键数据（skills / session-groups / schedule / workspace）。落盘目录由本机配置决定（local.json 的 customBackupDir 或环境变量）。DSH 装不上时也能用命令行恢复；恢复前自动做一份 quick 兜底；不备份 .env/.credentials 等密钥。'
          ),
          h('button', { type: 'button', className: 'sg2-ag-btn primary', disabled: busy, onClick: () => createCustomBackup('quick') }, busy ? '处理中…' : '集成快速备份'),
          h('button', { type: 'button', className: 'sg2-ag-btn', disabled: busy, onClick: () => createCustomBackup('full') }, '集成完整备份（含会话日志）'),
          h('button', { type: 'button', className: 'sg2-ag-btn', disabled: busy, onClick: () => checkCustomBackup('') }, '检查是否被更新覆盖')
        ),
        customCheck
          ? h('div', { className: 'sg2-ag-hint', style: { color: customCheck.critical > 0 ? '#e06c75' : undefined } },
              '基线 ' + customCheck.file + '：' + (customCheck.critical > 0
                ? '发现 ' + customCheck.critical + ' 处异常' + (customCheck.result && customCheck.result.overlayStatus ? '（补丁包：' + (customCheck.result.overlayStatus || []).map((o) => o.pkg).join(', ') + '）' : '')
                : '与当前环境一致'))
          : null,
        customBackups.length === 0
          ? h('div', { className: 'sg2-ag-empty' }, '还没有集成备份。建议在改 profile/插件/补丁前点一次「集成快速备份」。')
          : customBackups.map((b) =>
              h(
                'div',
                { key: 'custom-' + b.file, className: 'sg2-ag-bk' },
                h(
                  'div',
                  { className: 'info' },
                  h(
                    'div',
                    { className: 't' },
                    h('span', { className: 'kind' }, b.kind === 'full' ? '集成完整' : '集成快速'),
                    h('span', null, b.stamp),
                    h('span', { style: { opacity: 0.55 } }, fmtBytes(b.bytes)),
                    h('span', { style: { opacity: 0.55 } }, (b.files || '?') + ' 文件'),
                    b.note ? h('span', { style: { opacity: 0.7 } }, '· ' + text(b.note, 40)) : null
                  ),
                  h('div', { className: 'm' }, b.file)
                ),
                h(
                  'button',
                  {
                    type: 'button',
                    className: 'sg2-ag-btn' + (confirmRestore === 'custom:' + b.file ? ' danger' : ''),
                    disabled: busy,
                    title: '把这份集成备份覆盖回 profile/插件/补丁/home（恢复前自动兜底）',
                    onClick: () => restoreCustomBackup(b.file)
                  },
                  confirmRestore === 'custom:' + b.file ? '再点一次确认恢复' : '恢复'
                ),
                h(
                  'button',
                  { type: 'button', className: 'sg2-ag-btn', disabled: busy, title: '只检查这一份与当前环境的差异', onClick: () => checkCustomBackup(b.file) },
                  '检查'
                )
              )
            )
      )
    }

    /* ------------------------------------------------------------ agents */

    async function agentFetch(method, path, body) {
      const res = await fetch(API + path, {
        method,
        credentials: 'same-origin',
        headers: body ? { 'content-type': 'application/json', accept: 'application/json' } : { accept: 'application/json' },
        body: body ? JSON.stringify(body) : undefined
      })
      let data = null
      try {
        data = await res.json()
      } catch (err) {
        data = null
      }
      if (!res.ok || !data || data.ok === false) {
        throw new Error((data && data.error) || '请求失败（HTTP ' + res.status + '）')
      }
      return data
    }

    function fmtBytes(n) {
      const v = Number(n) || 0
      if (v < 1024) return v + ' B'
      if (v < 1024 * 1024) return (v / 1024).toFixed(1) + ' KB'
      if (v < 1024 * 1024 * 1024) return (v / 1024 / 1024).toFixed(1) + ' MB'
      return (v / 1024 / 1024 / 1024).toFixed(2) + ' GB'
    }

    const EMPTY_AGENT_FORM = { name: '', emoji: '🤖', description: '', pipeline: '', parentAgentId: '', soul: '', memory: '' }

    /** Agent / 备份管理弹窗：顶栏 🤖 打开（无会话上下文，只编辑角色/备份）；会话右键「绑定 Agent…」打开（带 sessionId，可绑定/解绑）。 */
    function AgentDialog({ state, onClose, onChanged }) {
      const sessionId = (state && state.sessionId) || ''
      const sessionTitle = (state && state.sessionTitle) || ''
      const [tab, setTab] = React.useState((state && state.tab) || 'agents')
      const [agents, setAgents] = React.useState([])
      const [bindings, setBindings] = React.useState({})
      const [unread, setUnread] = React.useState({})
      const [pipelines, setPipelines] = React.useState([])
      const [backups, setBackups] = React.useState([])
      const [customBackups, setCustomBackups] = React.useState([])
      const [customCheck, setCustomCheck] = React.useState(null)
      const [disk, setDisk] = React.useState(null)
      const [selectedId, setSelectedId] = React.useState((state && state.selectedId) || '')
      const [creating, setCreating] = React.useState(false)
      const [form, setForm] = React.useState(EMPTY_AGENT_FORM)
      const [busy, setBusy] = React.useState(false)
      const [msg, setMsg] = React.useState(null)
      const [confirmRemove, setConfirmRemove] = React.useState(false)
      const [note, setNote] = React.useState('')
      const [confirmRestore, setConfirmRestore] = React.useState('')
      const [effective, setEffective] = React.useState(null)

      // 主 Agent = 没有上级；子 Agent = 挂在某个主 Agent 下（parentAgentId）。两个 tab 分开渲染，不混排。
      const mainAgents = React.useMemo(() => agents.filter((a) => !a.parentAgentId), [agents])
      const childAgents = React.useMemo(() => agents.filter((a) => !!a.parentAgentId), [agents])

      const say = (text, err) => setMsg({ text, err: !!err })

      const refreshResolve = React.useCallback(async () => {
        if (!sessionId) {
          setEffective(null)
          return
        }
        try {
          const data = await agentFetch('GET', '/agents/resolve?sessionId=' + encodeURIComponent(sessionId))
          setEffective(data.agent || null)
        } catch (err) {
          setEffective(null)
        }
      }, [sessionId])

      const loadAgents = React.useCallback(async () => {
        try {
          const data = await agentFetch('GET', '/agents')
          setAgents(data.agents || [])
          setBindings(data.bindings || {})
          setUnread(data.unread || {})
          try {
            const pd = await agentFetch('GET', '/pipelines')
            setPipelines(pd.pipelines || [])
          } catch (err) {
            /* 管线列表拿不到不影响 Agent 编辑 */
          }
          await refreshResolve()
          return data
        } catch (err) {
          say('读取 Agent 失败：' + String((err && err.message) || err), true)
          return null
        }
      }, [refreshResolve])

      const loadBackups = React.useCallback(async () => {
        try {
          const data = await agentFetch('GET', '/backups')
          setBackups(data.backups || [])
          setDisk(data.disk || null)
        } catch (err) {
          say('读取备份失败：' + String((err && err.message) || err), true)
        }
      }, [])

      const loadCustomBackups = React.useCallback(async () => {
        try {
          const data = await agentFetch('GET', '/custom-backups')
          setCustomBackups(data.backups || [])
        } catch (err) {
          say('读取集成备份失败：' + String((err && err.message) || err), true)
        }
      }, [])

      React.useEffect(() => {
        void loadAgents()
        void loadBackups()
        void loadCustomBackups()
      }, [loadAgents, loadBackups, loadCustomBackups])

      // 选中 Agent → 回填表单（正在新建时不覆盖）。列表接口不含 soul/memory 正文，需再查 detail。
      React.useEffect(() => {
        if (creating) return
        const a = agents.filter((x) => x.id === selectedId)[0]
        if (!a) return
        setForm({
          name: a.name || '',
          emoji: a.emoji || '🤖',
          description: a.description || '',
          pipeline: a.pipeline || '',
          parentAgentId: a.parentAgentId || '',
          soul: '',
          memory: ''
        })
        let alive = true
        void (async () => {
          try {
            const data = await agentFetch('GET', '/agents/detail?id=' + encodeURIComponent(a.id))
            if (!alive || !data || !data.agent) return
            const d = data.agent
            setForm({
              name: d.name || '',
              emoji: d.emoji || '🤖',
              description: d.description || '',
              pipeline: d.pipeline || '',
              parentAgentId: d.parentAgentId || '',
              soul: d.soul || '',
              memory: d.memory || ''
            })
          } catch (err) {
            say('读取 Agent 详情失败：' + String((err && err.message) || err), true)
          }
        })()
        return () => {
          alive = false
        }
      }, [selectedId, creating, agents])

      const startNew = () => {
        setCreating(true)
        setSelectedId('')
        setForm(
          Object.assign({}, EMPTY_AGENT_FORM, {
            parentAgentId: tab === 'children' ? (mainAgents[0] ? mainAgents[0].id : '') : ''
          })
        )
        setConfirmRemove(false)
        setMsg(null)
      }

      const saveAgent = async () => {
        if (busy) return
        const name = form.name.trim()
        if (!name) {
          say('请先填写 Agent 名称', true)
          return
        }
        if (tab === 'children' && !form.parentAgentId) {
          say('请先选择上级 Agent（子 Agent 必须挂在一个主 Agent 下）', true)
          return
        }
        setBusy(true)
        setMsg(null)
        try {
          let data
          if (creating) {
            data = await agentFetch('POST', '/agents/create', {
              name,
              emoji: form.emoji,
              description: form.description,
              pipeline: form.pipeline || '',
              parentId: tab === 'children' ? form.parentAgentId : undefined,
              soul: form.soul,
              memory: form.memory
            })
            setCreating(false)
            setSelectedId(data.agent.id)
            say('已创建 Agent「' + data.agent.name + '」。')
          } else {
            data = await agentFetch('POST', '/agents/update', {
              id: selectedId,
              name,
              emoji: form.emoji,
              description: form.description,
              pipeline: form.pipeline || '',
              parentAgentId: tab === 'children' ? form.parentAgentId || null : undefined,
              soul: form.soul,
              memory: form.memory
            })
            say('已保存「' + data.agent.name + '」的 SOUL / MEMORY。')
          }
          await loadAgents()
          if (onChanged) onChanged()
        } catch (err) {
          say(String((err && err.message) || err), true)
        } finally {
          setBusy(false)
        }
      }

      const removeAgent = async () => {
        if (busy || !selectedId) return
        if (!confirmRemove) {
          setConfirmRemove(true)
          return
        }
        setBusy(true)
        setMsg(null)
        try {
          await agentFetch('POST', '/agents/remove', { id: selectedId })
          setSelectedId('')
          setCreating(false)
          setConfirmRemove(false)
          setForm(EMPTY_AGENT_FORM)
          say('已删除 Agent（名下会话已解绑）。')
          await loadAgents()
          if (onChanged) onChanged()
        } catch (err) {
          say(String((err && err.message) || err), true)
        } finally {
          setBusy(false)
        }
      }

      const bindToSession = async (agentId) => {
        if (!sessionId) return
        setBusy(true)
        setMsg(null)
        try {
          await agentFetch('POST', '/agents/bind', { sessionId, agentId: agentId || null })
          say(agentId ? '已把当前会话绑定到所选 Agent。' : '已解除当前会话的 Agent 绑定。')
          await loadAgents()
          if (onChanged) onChanged()
        } catch (err) {
          say(String((err && err.message) || err), true)
        } finally {
          setBusy(false)
        }
      }

      const createBackup = async (kind) => {
        if (busy) return
        setBusy(true)
        setMsg(null)
        try {
          const data = await agentFetch('POST', '/backups/create', { kind, note })
          setNote('')
          say('已创建备份：' + data.backup.file + '（' + fmtBytes(data.backup.bytes) + '）')
          await loadBackups()
        } catch (err) {
          say(String((err && err.message) || err), true)
        } finally {
          setBusy(false)
        }
      }

      const restoreBackup = async (file) => {
        if (busy) return
        if (confirmRestore !== file) {
          setConfirmRestore(file)
          return
        }
        setBusy(true)
        setMsg(null)
        try {
          const data = await agentFetch('POST', '/backups/restore', { file, safety: true })
          setConfirmRestore('')
          say(
            '已恢复 ' + data.result.restored + '（恢复前自动兜底：' + (data.result.safetyBackup || '—') + '）。刷新页面或重启 DSH 后生效。'
          )
          await loadBackups()
        } catch (err) {
          say(String((err && err.message) || err), true)
        } finally {
          setBusy(false)
        }
      }

      const createCustomBackup = async (kind) => {
        if (busy) return
        setBusy(true)
        setMsg(null)
        try {
          const data = await agentFetch('POST', '/custom-backups/create', { kind, note })
          setNote('')
          say('已创建集成备份：' + data.result.file + '（' + data.result.files + ' 文件，' + fmtBytes(data.result.bytes) + '）。含 profile 配置、link 插件源码、补丁官方包 .bak+live、home 数据。')
          setCustomBackups(data.backups || [])
          setCustomCheck(null)
        } catch (err) {
          say(String((err && err.message) || err), true)
        } finally {
          setBusy(false)
        }
      }

      const restoreCustomBackup = async (file) => {
        if (busy) return
        if (confirmRestore !== 'custom:' + file) {
          setConfirmRestore('custom:' + file)
          return
        }
        setBusy(true)
        setMsg(null)
        try {
          const data = await agentFetch('POST', '/custom-backups/restore', { file, safety: true })
          setConfirmRestore('')
          say(
            '已恢复集成备份：写入 ' + data.result.written + ' 个文件（未变 ' + data.result.unchanged + '）。' +
              (data.result.safetyBackup ? '恢复前兜底：' + data.result.safetyBackup + '。' : '') +
              '刷新页面或重启 DSH 后生效。'
          )
          setCustomBackups(data.backups || [])
          setCustomCheck(null)
        } catch (err) {
          say(String((err && err.message) || err), true)
        } finally {
          setBusy(false)
        }
      }

      const checkCustomBackup = async (file) => {
        if (busy) return
        setBusy(true)
        setMsg(null)
        try {
          const data = await agentFetch('GET', '/custom-backups/check' + (file ? '?file=' + encodeURIComponent(file) : ''))
          if (!data.file) {
            say('还没有集成备份，先点「集成快速备份」。', true)
            setCustomCheck(null)
          } else {
            setCustomCheck({ file: data.file, critical: data.critical || 0, result: data.result || {} })
            say(
              data.critical > 0
                ? '检查 ' + data.file + '：发现 ' + data.critical + ' 处被覆盖/缺失（缺失 ' + (data.result.missing || []).length + '，补丁文件缺失 ' +
                    (data.result.overlayStatus || []).filter((o) => !o.present).length + '，链接异常 ' +
                    (data.result.links || []).filter((l) => !l.exists || !l.targetOk).length + '）。可点该备份的「恢复」。'
                : '检查 ' + data.file + '：自定义集成与基线一致，未发现被更新覆盖的迹象。'
            )
          }
        } catch (err) {
          say(String((err && err.message) || err), true)
        } finally {
          setBusy(false)
        }
      }

      const current =
        agents.filter((a) => {
          if (a.id !== selectedId) return false
          return tab === 'children' ? !!a.parentAgentId : !a.parentAgentId
        })[0] || null
      const directBoundId = sessionId ? bindings[sessionId] || '' : ''
      const effectiveAgent =
        effective || (directBoundId ? agents.filter((a) => a.id === directBoundId)[0] || null : null)
      const boundCount = (id) => Object.keys(bindings).filter((k) => bindings[k] === id).length

      // 切换主/子/备份 tab：清掉新建态与提示；若当前选中项不属于目标列表，则选目标列表第一项。
      const switchTab = (next) => {
        setTab(next)
        setCreating(false)
        setMsg(null)
        setConfirmRemove(false)
        if (next === 'agents' || next === 'children') {
          const list = next === 'children' ? childAgents : mainAgents
          if (!list.some((a) => a.id === selectedId)) setSelectedId(list[0] ? list[0].id : '')
        }
      }

      const mask = (e) => {
        if (e.target === e.currentTarget) onClose()
      }

      const head = h(
        'div',
        { className: 'sg2-ag-head' },
        h('span', { className: 'sg2-ag-title' }, 'Agent 与备份'),
        h(
          'div',
          { className: 'sg2-ag-tabs' },
          h(
            'button',
            { type: 'button', className: 'sg2-ag-tab' + (tab === 'agents' ? ' on' : ''), onClick: () => switchTab('agents') },
            'Agent 角色'
          ),
          h(
            'button',
            {
              type: 'button',
              className: 'sg2-ag-tab' + (tab === 'children' ? ' on' : ''),
              title: '子 Agent：挂在主 Agent 下的固定子任务接口（如取数 / 文案 / 审核 / 填表等）',
              onClick: () => switchTab('children')
            },
            '子 Agent',
            childAgents.length > 0 ? h('span', { className: 'cnt' }, String(childAgents.length)) : null
          ),
          h(
            'button',
            { type: 'button', className: 'sg2-ag-tab' + (tab === 'backups' ? ' on' : ''), onClick: () => switchTab('backups') },
            '备份与恢复'
          )
        ),
        h('button', { type: 'button', className: 'sg2-ag-x', title: '关闭', onClick: onClose }, '✕')
      )

      const ctxBar = sessionId
        ? h(
            'div',
            { className: 'sg2-ag-ctx' },
            h('span', null, '当前会话：'),
            h('b', null, text(sessionTitle || sessionId, 34)),
            h(
              'span',
              null,
              '归属 Agent：' + (effectiveAgent ? (effectiveAgent.emoji || '🤖') + ' ' + effectiveAgent.name : '未绑定')
            ),
            directBoundId ? null : effectiveAgent ? h('span', { style: { opacity: 0.55 } }, '（继承自母会话）') : null,
            h('span', { className: 'sg2-sp' }),
            directBoundId ? h('button', { type: 'button', className: 'sg2-ag-btn', disabled: busy, onClick: () => bindToSession(null) }, '解除绑定') : null
          )
        : null

      const renderAgentItem = (a) =>
        h(
          'div',
          {
            key: a.id,
            className: 'sg2-ag-item' + (!creating && a.id === selectedId ? ' on' : ''),
            title: a.description || a.name,
            onClick: () => {
              setCreating(false)
              setSelectedId(a.id)
              setConfirmRemove(false)
              setMsg(null)
            }
          },
          h('span', { className: 'em' }, a.emoji || '🤖'),
          h('span', { className: 'nm' }, text(a.name, 18)),
          (() => {
            const p = pipelines.filter((x) => x.id === a.pipeline)[0]
            return p ? h('span', { className: 'pipe', title: '管线：' + (p.description || p.name) + '（跨管线操作会被拦截）' }, p.name) : null
          })(),
          unread[a.id] > 0 ? h('span', { className: 'unread', title: '未读消息' }, String(unread[a.id])) : null,
          boundCount(a.id) > 0
            ? h('span', { className: 'bound', title: '直接绑定的会话数（不含继承）' }, boundCount(a.id) + ' 会话')
            : null
        )

      // 子 Agent 按上级主 Agent 分组，组内保持原顺序；找不到上级的归到「未指定上级」。
      const childGroups = (() => {
        const map = new Map()
        for (const a of childAgents) {
          const pid = a.parentAgentId || ''
          if (!map.has(pid)) map.set(pid, [])
          map.get(pid).push(a)
        }
        return Array.from(map.entries())
      })()

      const listRows =
        tab === 'children'
          ? childGroups.map(([pid, kids]) => {
              const parent = agents.filter((x) => x.id === pid)[0]
              return h(
                React.Fragment,
                { key: 'grp-' + (pid || 'none') },
                h(
                  'div',
                  { className: 'sg2-ag-group', title: parent ? '上级 Agent：' + parent.name : '未指定上级 Agent' },
                  parent ? '↳ ' + (parent.emoji || '🤖') + ' ' + parent.name : '↳ 未指定上级'
                ),
                kids.map(renderAgentItem)
              )
            })
          : mainAgents.map(renderAgentItem)

      const listLen = tab === 'children' ? childAgents.length : mainAgents.length

      const agentListPane = h(
        'div',
        { className: 'sg2-ag-list' },
        h(
          'div',
          { className: 'sg2-ag-actions', style: { marginBottom: '2px' } },
          h(
            'button',
            { type: 'button', className: 'sg2-ag-btn primary', onClick: startNew },
            tab === 'children' ? '＋ 新建子 Agent' : '＋ 新建 Agent'
          )
        ),
        listLen === 0 && !creating
          ? h(
              'div',
              { className: 'sg2-ag-empty' },
              tab === 'children'
                ? '还没有子 Agent。子 Agent 挂在某个主 Agent 下，用于固化稳定、可复用的子任务接口（如取数 / 文案 / 审核 / 填表 / 编辑等）。'
                : '还没有 Agent。新建一个并写好 SOUL.md（固化职责/流程/红线），然后在会话右键「绑定 Agent…」。'
            )
          : null,
        listRows
      )

      const agentMain = creating || current
        ? h(
            'div',
            { className: 'sg2-ag-main' },
            h(
              'div',
              { className: 'sg2-ag-row' },
              h('label', null, '名称'),
              h('input', {
                className: 'sg2-ag-in emoji',
                value: form.emoji,
                title: '图标（emoji）',
                maxLength: 8,
                onChange: (e) => setForm(Object.assign({}, form, { emoji: e.target.value }))
              }),
              h('input', {
                className: 'sg2-ag-in',
                value: form.name,
                placeholder: '如：资料整理 / 文案撰写 / 数据核对',
                onChange: (e) => setForm(Object.assign({}, form, { name: e.target.value }))
              })
            ),
            h(
              'div',
              { className: 'sg2-ag-row' },
              h('label', null, '简介'),
              h('input', {
                className: 'sg2-ag-in',
                value: form.description,
                placeholder: '一句话说明它负责什么，给面板和 tool 列表看',
                onChange: (e) => setForm(Object.assign({}, form, { description: e.target.value }))
              })
            ),
            tab === 'children'
              ? h(
                  'div',
                  { className: 'sg2-ag-row' },
                  h('label', { title: '子 Agent 必须挂在某个主 Agent 下，由它管理；这里只能选主 Agent' }, '上级 Agent'),
                  h(
                    'select',
                    {
                      className: 'sg2-ag-in',
                      value: form.parentAgentId || '',
                      onChange: (e) => setForm(Object.assign({}, form, { parentAgentId: e.target.value }))
                    },
                    h('option', { value: '' }, '请选择上级主 Agent'),
                    mainAgents.map((p) =>
                      h('option', { key: p.id, value: p.id }, (p.emoji ? p.emoji + ' ' : '') + p.name)
                    )
                  )
                )
              : null,
            h(
              'div',
              { className: 'sg2-ag-row' },
              h('label', { title: '带管线的 Agent 只能操作该管线的数据目录与同管线 Agent；跨管线的写文件/改文件/命令会被工具层拦截' }, '管线'),
              h(
                'select',
                {
                  className: 'sg2-ag-in',
                  value: form.pipeline || '',
                  onChange: (e) => setForm(Object.assign({}, form, { pipeline: e.target.value }))
                },
                h('option', { value: '' }, '通用（不限制管线）'),
                pipelines.map((p) =>
                  h('option', { key: p.id, value: p.id }, (p.emoji ? p.emoji + ' ' : '') + p.name + '（' + p.id + '）')
                )
              )
            ),
            h(
              'div',
              { className: 'sg2-ag-lbl' },
              'SOUL.md（固化职责 / 流程 / 红线；绑定会话的每一轮都会注入系统提示词）'
            ),
            h('textarea', {
              className: 'sg2-ag-ta',
              value: form.soul,
              placeholder: '例如：\\n# 资料整理\\n- 只负责资料检索与整理\\n- 每次开工先读 MEMORY.md\\n- 红线：不编造来源，不虚构数据',
              onChange: (e) => setForm(Object.assign({}, form, { soul: e.target.value }))
            }),
            h('div', { className: 'sg2-ag-lbl' }, 'MEMORY.md（长期记忆；跨会话共享，Agent 可用 agent_memory 工具自动追加）'),
            h('textarea', {
              className: 'sg2-ag-ta',
              value: form.memory,
              placeholder: '例如：\\n- 2026-01-01：本周优先处理 ...\\n- 踩过的坑：...',
              onChange: (e) => setForm(Object.assign({}, form, { memory: e.target.value }))
            }),
            msg ? h('div', { className: 'sg2-ag-msg' + (msg.err ? ' err' : '') }, msg.text) : null,
            h(
              'div',
              { className: 'sg2-ag-actions' },
              h(
                'button',
                { type: 'button', className: 'sg2-ag-btn primary', disabled: busy, onClick: saveAgent },
                busy ? '保存中…' : creating ? (tab === 'children' ? '创建子 Agent' : '创建 Agent') : '保存 SOUL / MEMORY'
              ),
              sessionId && current
                ? h(
                    'button',
                    {
                      type: 'button',
                      className: 'sg2-ag-btn',
                      disabled: busy || directBoundId === current.id,
                      onClick: () => bindToSession(current.id)
                    },
                    directBoundId === current.id ? '当前会话已绑定此 Agent' : '绑定到当前会话'
                  )
                : null,
              creating ? null : h('span', { className: 'sg2-sp' }),
              creating
                ? h('button', { type: 'button', className: 'sg2-ag-btn', disabled: busy, onClick: () => { setCreating(false); setMsg(null) } }, '取消')
                : h(
                    'button',
                    { type: 'button', className: 'sg2-ag-btn danger', disabled: busy || !selectedId, onClick: removeAgent },
                    confirmRemove ? '再点一次确认删除' : '删除 Agent'
                  )
            ),
            sessionId
              ? null
              : h('div', { className: 'sg2-ag-hint' }, '提示：在左侧会话上右键 →「🤖 绑定 Agent…」可把该会话绑定到某个角色；分叉出来的子会话默认继承母会话的角色，也可单独绑定覆盖。')
          )
        : h(
            'div',
            { className: 'sg2-ag-main' },
            h(
              'div',
              { className: 'sg2-ag-empty' },
              tab === 'children'
                ? '从左侧选择一个子 Agent 查看/编辑它的 SOUL.md 与 MEMORY.md；或者点「＋ 新建子 Agent」。'
                : '从左侧选择一个 Agent 查看/编辑它的 SOUL.md 与 MEMORY.md；或者点「＋ 新建 Agent」。'
            ),
            h('div', { className: 'sg2-ag-hint' }, 'SOUL = 固化逻辑（职责、固定步骤、红线），会随绑定会话每轮注入系统提示词；MEMORY = 长期记忆（跨会话累积）。Agent 在运行时也可以调 agent_memory / agent_soul 工具自己读写。')
          )

      const backupsPane = h(
        'div',
        { className: 'sg2-ag-main', style: { flexDirection: 'column' } },
        h(
          'div',
          { className: 'sg2-ag-actions' },
          h('input', {
            className: 'sg2-ag-in',
            style: { flex: '1 1 180px', maxWidth: '260px' },
            value: note,
            placeholder: '备注（可选），如：改 Agent 前',
            onChange: (e) => setNote(e.target.value)
          }),
          h('button', { type: 'button', className: 'sg2-ag-btn primary', disabled: busy, onClick: () => createBackup('quick') }, busy ? '处理中…' : '快速备份（配置/清单/Agent）'),
          h('button', { type: 'button', className: 'sg2-ag-btn', disabled: busy, onClick: () => createBackup('full') }, '完整备份（含全部会话日志）')
        ),
        msg ? h('div', { className: 'sg2-ag-msg' + (msg.err ? ' err' : '') }, msg.text) : null,
        h(
          'div',
          { className: 'sg2-ag-hint' },
          '快速备份 = workspace.json + 会话投影缓存 + 分组/Agent 数据 + 定时任务；完整备份另含 sessions/ 全部会话原始日志（较大）。恢复会先自动做一份兜底备份再覆盖，恢复后刷新页面或重启 DSH 生效。' +
            (disk ? ' 磁盘剩余约 ' + fmtBytes(disk.freeBytes) + '。' : '')
        ),
        backups.length === 0 ? h('div', { className: 'sg2-ag-empty' }, '还没有备份。建议在改动分组/Agent 前先点一次「快速备份」。') : null,
        backups.map((b) =>
          h(
            'div',
            { key: b.file, className: 'sg2-ag-bk' },
            h(
              'div',
              { className: 'info' },
              h(
                'div',
                { className: 't' },
                h('span', { className: 'kind' }, b.kind === 'full' ? '完整' : '快速'),
                h('span', null, b.at),
                h('span', { style: { opacity: 0.55 } }, fmtBytes(b.bytes)),
                b.note ? h('span', { style: { opacity: 0.7 } }, '· ' + text(b.note, 40)) : null
              ),
              h('div', { className: 'm' }, b.file)
            ),
            h(
              'button',
              {
                type: 'button',
                className: 'sg2-ag-btn' + (confirmRestore === b.file ? ' danger' : ''),
                disabled: busy,
                title: '把这份备份覆盖回当前数据（恢复前自动兜底）',
                onClick: () => restoreBackup(b.file)
              },
              confirmRestore === b.file ? '再点一次确认恢复' : '恢复'
            )
          )
        )
      )

      return h(
        'div',
        { className: 'sg2-ag-mask', onMouseDown: mask },
        h(
          'div',
          { className: 'sg2-ag' },
          head,
          tab === 'backups' ? null : ctxBar,
          tab === 'backups' ? backupsPane : h('div', { className: 'sg2-ag-body' }, agentListPane, agentMain)
        )
      )
    }

    /* ------------------------------------------------------------ tree */

    function TreeView({ compact, geo }) {
      const config = useStore()
      const [data, setData] = React.useState(null)
      const [loading, setLoading] = React.useState(false)
      const [error, setError] = React.useState('')
      const [query, setQuery] = React.useState('')
      const [menu, setMenu] = React.useState(null)
      const [colorPop, setColorPop] = React.useState(null)
      const [renamePop, setRenamePop] = React.useState(null)
      const [agentDialog, setAgentDialog] = React.useState(null)
      const [agentData, setAgentData] = React.useState({ agents: [], bindings: {} })

      const [editReq, setEditReq] = React.useState({ id: null, n: 0 })
      const [poolOver, setPoolOver] = React.useState(false)
      const [archOver, setArchOver] = React.useState(false)
      const [lastOpen, setLastOpen] = React.useState(lastOpenedId)
      // 分叉默认收起：组头/行上显示「+N」，点开才递归展开（像文件夹）。
      const [forkOpen, setForkOpen] = React.useState({})
      const toggleFork = React.useCallback((sid) => {
        setForkOpen((prev) => Object.assign({}, prev, { [sid]: !prev[sid] }))
      }, [])
      const [, bumpLive] = React.useState(0)
      // 「超过 5 天没活动 → 自动归档」：启动时判一次，页面开着时每 60 秒复查（节流）。
      const [autoNotice, setAutoNotice] = React.useState(null)
      const autoLastRunRef = React.useRef(0)
      // 用户手动撤销过的会话，本次页面生命周期内不再被自动归档（刷新/重开 DSH 后重新判定）。
      const autoSkipRef = React.useRef(new Set())
      const searchRef = React.useRef(null)

      const loaded = React.useRef(false)

      const load = React.useCallback((force) => {
        setLoading(true)
        const url = API + '/sessions' + (force ? '?force=1' : '')
        fetch(url, { credentials: 'same-origin' })
          .then((res) => res.json())
          .then((json) => {
            if (!json || json.ok !== true) throw new Error((json && json.error) || '清单接口返回异常')
            setData(json)
            setError(json.warning || '')
          })
          .catch((err) => setError(String((err && err.message) || err)))
          .finally(() => setLoading(false))
      }, [])

      React.useEffect(() => {
        if (loaded.current) return
        loaded.current = true
        load(false)
      }, [load])

      React.useEffect(() => {
        // 官方界面里 fork / 新建的会话不会通知插件，所以周期性拉一次清单（可见时才拉，避免后台空转）。
        const tick = () => {
          if (typeof document !== 'undefined' && document.visibilityState && document.visibilityState !== 'visible') return
          load(false)
        }
        const timer = window.setInterval(tick, 20000)
        const onVisible = () => {
          if (typeof document !== 'undefined' && document.visibilityState === 'visible') load(false)
        }
        document.addEventListener('visibilitychange', onVisible)
        return () => {
          window.clearInterval(timer)
          document.removeEventListener('visibilitychange', onVisible)
        }
      }, [load])

      React.useEffect(() => {
        // 实时源优先：sessions.list 每行自带 running（官方侧栏同源），uiSession 补 pendingInteraction。
        const refreshClient = () => {
          const next = readLiveStatus()
          const prev = liveClient
          let changed = Object.keys(next).length !== Object.keys(prev).length
          if (!changed) {
            const keys = Object.keys(next)
            for (let i = 0; i < keys.length; i += 1) {
              const a = next[keys[i]]
              const b = prev[keys[i]]
              if (!b || !!a.running !== !!b.running || a.pendingInteraction !== b.pendingInteraction || !!a.completionUnread !== !!b.completionUnread) {
                changed = true
                break
              }
            }
          }
          liveClient = next
          if (changed) bumpLive((n) => n + 1)
        }
        const disposers = []
        try {
          const svc = serviceOf('sessions')
          if (svc && svc.list && svc.list.subscribe) disposers.push(svc.list.subscribe(refreshClient))
        } catch (err) {
          /* ignore */
        }
        try {
          const ui = serviceOf('uiSession')
          if (ui && ui.sessionStatus && ui.sessionStatus.subscribe) disposers.push(ui.sessionStatus.subscribe(refreshClient))
        } catch (err) {
          /* ignore */
        }
        refreshClient()
        const tick = () => {
          fetchLiveStatus()
          refreshClient()
        }
        tick()
        const timer = window.setInterval(tick, 3000)
        const fn = () => bumpLive((n) => n + 1)
        liveListeners.add(fn)
        return () => {
          window.clearInterval(timer)
          liveListeners.delete(fn)
          disposers.forEach((d) => {
            try {
              d()
            } catch (err) {
              /* ignore */
            }
          })
        }
      }, [])

      React.useEffect(() => {
        if (config.searchOpen && searchRef.current) {
          try {
            searchRef.current.focus()
          } catch (err) {
            /* ignore */
          }
        }
      }, [config.searchOpen])

      const sessions = (data && data.sessions) || []
      const byId = React.useMemo(() => new Map(sessions.map((s) => [s.id, s])), [sessions])
      const live = React.useMemo(() => sessions.filter((s) => !s.archived), [sessions])
      const archived = React.useMemo(() => {
        const official = sessions.filter((s) => s.archived)
        const officialIds = new Set(official.map((s) => s.id))
        // 自动归档 = 本地记下来、官方还没归档的会话，一起显示在「已归档」里。
        const auto = config.autoArchived.map((id) => byId.get(id)).filter((s) => s && !officialIds.has(s.id))
        return official.concat(auto).sort((a, b) => (b.updatedAt || 0) - (a.updatedAt || 0))
      }, [sessions, config.autoArchived, byId])
      const autoArchivedSet = React.useMemo(() => new Set(config.autoArchived), [config.autoArchived])

      // 优先模式：按状态分桶排序（待决策 → 运行中 → 跑完未看过 → 其它），桶内按更新时间倒序。
      // 每次渲染重算（量级几百条，成本可忽略），这样状态灯一变顺序就跟着变。
      const priorityInfo = (id) => {
        const st = statusOf(id)
        const label = (st && st.label) || ''
        if (label.indexOf('等待') >= 0) return { rank: 0, label: '待决策' }
        if (label.indexOf('运行中') >= 0) return { rank: 1, label: '运行中' }
        if (label.indexOf('未查看') >= 0) return { rank: 2, label: '待查看' }
        return { rank: 3, label: '空闲' }
      }
      const priorityRank = (id) => priorityInfo(id).rank
      const priorityRows = config.viewMode === 'priority'
        ? live.slice().sort((a, b) => priorityRank(a.id) - priorityRank(b.id) || (b.updatedAt || 0) - (a.updatedAt || 0))
        : []
      const counts = (data && data.counts) || { sessions: sessions.length }

      const patch = React.useCallback((fn) => {
        const next = normalizeConfig(readStore())
        fn(next)
        writeStore(next)
      }, [])

      // 会话索引供 statusOf 使用（updatedAt / 轮次只存在于列表里）
      React.useEffect(() => {
        sessionIndex.clear()
        for (let i = 0; i < sessions.length; i += 1) if (sessions[i] && sessions[i].id) sessionIndex.set(sessions[i].id, sessions[i])
      }, [sessions])

      // 首次启用兜底状态灯：只把「3 小时以前就结束」的会话记为已看过，
      // 近期（3h 内）结束的保持未读 → 首次装上就能看到刚刚跑完但没看的会话。
      const SEED_LOOKBACK = 3 * 3600 * 1000
      React.useEffect(() => {
        if (!sessions.length) return
        const cur = readStore()
        if (cur && Object.keys(cur.seenAt || {}).length) return
        const now = Date.now()
        const seeded = {}
        for (let i = 0; i < sessions.length; i += 1) {
          const s = sessions[i]
          if (!s || !s.id) continue
          const upd = s.updatedAt || now
          seeded[s.id] = upd < now - SEED_LOOKBACK ? upd : now - SEED_LOOKBACK
        }
        patch((c) => {
          c.seenAt = Object.assign({}, c.seenAt, seeded)
        })
      }, [sessions.length])

      const groupOf = React.useCallback(
        (sid) => {
          for (let i = 0; i < config.groups.length; i += 1) if (config.groups[i].sessionIds.indexOf(sid) >= 0) return config.groups[i]
          return null
        },
        [config]
      )

      // 血缘要覆盖已归档会话：否则组里历史分叉会各自变成「根」，显示成一排平铺的孤儿。
      const lineage = React.useMemo(() => {
        const base = computeLineage(sessions)
        // 手动解除归属的分叉：从血缘里摘掉，之后它就是独立会话。
        const detached = new Set(config.forkDetached || [])
        detached.forEach((id) => {
          const p = base.parentOf.get(id)
          if (!p) return
          const kids = (base.childrenOf.get(p) || []).filter((k) => k.id !== id)
          base.childrenOf.set(p, kids)
          base.chainSize.set(p, kids.length + 1)
          base.parentOf.delete(id)
          base.rootOf.set(id, id)
          base.chainSize.delete(id)
        })
        const extra = config.forkParent || {}
        Object.keys(extra).forEach((childId) => {
          const parentId = extra[childId]
          const child = byId.get(childId)
          const parent = byId.get(parentId)
          if (!child || !parent || child.archived || parent.archived) return
          if (base.parentOf.get(childId) === parentId) return
          // 先把它从旧父（如果启发式认错了）那里摘掉，再接到现在这条链上
          const oldParent = base.parentOf.get(childId)
          if (oldParent) {
            const oldKids = base.childrenOf.get(oldParent) || []
            const at = oldKids.findIndex((k) => k.id === childId)
            if (at >= 0) oldKids.splice(at, 1)
            base.childrenOf.set(oldParent, oldKids)
          }
          base.parentOf.set(childId, parentId)
          const kids = (base.childrenOf.get(parentId) || []).filter((k) => k.id !== childId)
          kids.push(child)
          base.childrenOf.set(parentId, kids)
          base.rootOf.set(childId, base.rootOf.get(parentId) || parentId)
          base.chainSize.set(parentId, kids.length + 1)
        })
        return base
      }, [sessions, config.forkParent, config.forkDetached, byId])

      /* ---- Agent 绑定：会话 → 生效 Agent（自己绑定优先，否则沿分叉血缘继承母会话） ---- */
      const loadAgents = React.useCallback(() => {
        fetch(API + '/agents', { credentials: 'same-origin' })
          .then((res) => res.json())
          .then((json) => {
            if (json && json.ok === true) {
              setAgentData({ agents: json.agents || [], bindings: json.bindings || {} })
            }
          })
          .catch(() => {})
      }, [])

      React.useEffect(() => {
        loadAgents()
      }, [loadAgents])

      const agentOf = React.useCallback(
        (sid) => {
          const bindings = (agentData && agentData.bindings) || {}
          const list = (agentData && agentData.agents) || []
          let cur = sid
          let guard = 0
          while (cur && guard < 30) {
            guard += 1
            if (bindings[cur]) return list.filter((a) => a.id === bindings[cur])[0] || null
            cur = lineage.parentOf.get(cur) || null
          }
          return null
        },
        [agentData, lineage]
      )

      /**
       * 会话归属：先看它自己有没有被拖进某个分组；没被拖过就顺着 fork 血缘往上找
       * —— 母会话在哪个组，分叉就跟着在哪个组（用户要求的「分叉回到母会话的组里」）。
       */
      const groupIdOfSession = React.useCallback(
        (sid) => {
          let cur = sid
          let guard = 0
          while (cur && guard < 30) {
            guard += 1
            const g = groupOf(cur)
            if (g) return g.id
            cur = lineage.parentOf.get(cur) || null
          }
          return null
        },
        [groupOf, lineage]
      )

      /**
       * 组内行 = 直接拖进来的会话 + 这些会话的分叉（以及分叉的分叉）。
       * 每行带 depth 与祖先链，配合 forkOpen 做「点开才递归展开」。
       */
      const rowsOf = React.useCallback(
        (gid) => {
          const g = config.groups.filter((x) => x.id === gid)[0]
          if (!g) return []
          const direct = new Set(g.sessionIds)
          const extra = live.filter((s) => groupIdOfSession(s.id) === gid).map((s) => s.id)
          const members = new Set(direct)
          extra.forEach((sid) => members.add(sid))
          // 「Agent 子会话」托管分组里被自动归档的子会话：仍留在分组名下（恢复活动/取消归档时原位回来），
          // 但界面上隐藏，和未分组的自动归档会话一样只在「已归档」里出现。
          const hideAuto = (sid) => autoArchivedSet.has(sid) && !!config.subagentGroupId && gid === config.subagentGroupId
          const roots = []
          members.forEach((sid) => {
            const p = lineage.parentOf.get(sid)
            if (!p || !members.has(p)) roots.push(sid)
          })
          roots.sort((a, b) => {
            const ia = g.sessionIds.indexOf(a)
            const ib = g.sessionIds.indexOf(b)
            if (ia >= 0 && ib >= 0) return ia - ib
            if (ia >= 0) return -1
            if (ib >= 0) return 1
            const sa = byId.get(a)
            const sb = byId.get(b)
            return (sb && sb.updatedAt ? sb.updatedAt : 0) - (sa && sa.updatedAt ? sa.updatedAt : 0)
          })
          const rows = []
          const seen = new Set()
          const add = (sid, depth, isFork, ancestors) => {
            const s = byId.get(sid)
            if (!s || s.archived || hideAuto(sid) || seen.has(sid)) return
            seen.add(sid)
            const kids = (lineage.childrenOf.get(sid) || [])
              .filter((k) => {
                const ks = byId.get(k.id)
                if (!ks || ks.archived || hideAuto(k.id)) return false
                const own = groupOf(k.id)
                return !own || own.id === gid
              })
              .map((k) => k.id)
            rows.push({ session: s, depth, kidCount: kids.length, isFork, ancestors })
            kids.forEach((k) => add(k, depth + 1, true, ancestors.concat(sid)))
          }
          roots.forEach((sid) => add(sid, 0, !!lineage.parentOf.get(sid), []))
          return rows
        },
        [config, live, byId, lineage, groupIdOfSession, groupOf, autoArchivedSet]
      )

      const groupTree = React.useMemo(() => {
        const map = new Map()
        config.groups.forEach((g) => {
          const key = g.parentId || ''
          if (!map.has(key)) map.set(key, [])
          map.get(key).push(g)
        })
        map.forEach((arr) => arr.sort((a, b) => a.order - b.order || a.name.localeCompare(b.name)))
        return map
      }, [config])

      const poolSessions = React.useMemo(() => {
        // 「未分组」必须是派生结果：所有还活着的会话里，没有被任何分组收走（含 fork 归属）的都算。
        // 以前直接用持久化的 config.pool，那是一份快照，新开的会话永远进不来（只会显示旧的几条）。
        const skip = autoSkipRef.current
        const rest = live.filter((s) => !groupIdOfSession(s.id) && !autoArchivedSet.has(s.id) && !skip.has(s.id))
        // 持久化的 pool 只当作「手动排序提示」：在里面的按原顺序，其余按最近更新排。
        const rank = new Map()
        config.pool.forEach((sid, i) => rank.set(sid, i))
        return rest.sort((a, b) => {
          const ra = rank.has(a.id) ? rank.get(a.id) : 1e9
          const rb = rank.has(b.id) ? rank.get(b.id) : 1e9
          if (ra !== rb) return ra - rb
          return (b.updatedAt || 0) - (a.updatedAt || 0)
        })
      }, [config, live, byId, autoArchivedSet, groupIdOfSession])

      // 未分组区同样按 fork 血缘成树：母会话打头，分叉挂在它下面，可点开/收起。
      const poolRows = React.useMemo(() => {
        const members = new Set(poolSessions.map((s) => s.id))
        const roots = poolSessions.filter((s) => {
          const p = lineage.parentOf.get(s.id)
          return !p || !members.has(p)
        })
        const rows = []
        const seen = new Set()
        const add = (sid, depth, isFork, ancestors) => {
          const s = byId.get(sid)
          if (!s || seen.has(sid)) return
          seen.add(sid)
          const kids = (lineage.childrenOf.get(sid) || []).filter((k) => members.has(k.id)).map((k) => k.id)
          rows.push({ session: s, depth, kidCount: kids.length, isFork, ancestors })
          kids.forEach((k) => add(k, depth + 1, true, ancestors.concat(sid)))
        }
        roots.forEach((s) => add(s.id, 0, !!lineage.parentOf.get(s.id), []))
        // 兜底：没被任何根覆盖到的会话仍按平铺显示，绝不静默丢行。
        poolSessions.forEach((s) => {
          if (!seen.has(s.id)) add(s.id, 0, false, [])
        })
        return rows
      }, [poolSessions, lineage, byId])

      /**
       * 自动归档复查（启动时立即一次 + 页面开着时每 60 秒一次，节流）：
       *   - 仍在「未分组」或「Agent 子会话」托管分组、最后活动早于 5 天前、且没在运行中 → 记入 config.autoArchived（视觉上进「已归档」）；
       *   - 已被自动归档、但又有新活动（或官方已归档/会话已不存在/被手动拖进别的分组/在运行中）→ 自动移出，回到原位。
       * 用节流定时复查而不是「每页面生命周期只跑一次」：DSH 长时间不重启时，超过 5 天的会话也能及时归档。
       */
      React.useEffect(() => {
        if (!data) return undefined
        const check = () => {
          const stamp = Date.now()
          if (stamp - autoLastRunRef.current < AUTO_ARCHIVE_CHECK_MS) return
          autoLastRunRef.current = stamp
          const plan = planAutoArchive({
            now: stamp,
            autoArchived: config.autoArchived,
            groups: config.groups,
            live: live,
            byId: byId,
            skip: autoSkipRef.current,
            subagentGroupId: config.subagentGroupId
          })
          const next = plan.next
          const changed = next.length !== config.autoArchived.length || next.some((id, i) => id !== config.autoArchived[i])
          if (changed) patch((c) => { c.autoArchived = next })
          if (plan.added.length) setAutoNotice({ ids: plan.added })
        }
        check()
        const timer = window.setInterval(check, AUTO_ARCHIVE_CHECK_MS)
        return () => window.clearInterval(timer)
      }, [data, byId, live, config, patch])

      /**
       * 「由其它 agent 拉起的会话」（subagent 工具派生、投影里带 subagentLabel）自动收进专用分组：
       *   - 只在会话第一次出现时触发一次：处理过的 id 记进 config.subagentFiled，之后拖出去/改名/继续对话都不会被拉回；
       *   - 目标分组首次启用时自动创建（顶层末尾、默认收起、填充色沿用「未分组/已归档」），用户删掉后不再自动重建；
       *   - 已归档 / 已自动归档 / 已经在别的分组里的旧会话不搬，只记已处理。
       */
      React.useEffect(() => {
        if (!data) return
        const cur = readStore()
        const subagents = sessions.filter((s) => s && s.subagentLabel)
        const plan = planSubagentFiling({
          sessions: subagents,
          filed: cur.subagentFiled,
          archived: subagents.filter((s) => s.archived || (cur.autoArchived || []).indexOf(s.id) >= 0).map((s) => s.id),
          grouped: subagents.filter((s) => groupOf(s.id)).map((s) => s.id)
        })
        if (!plan.todo.length && !plan.handled.length) return
        patch((c) => {
          let gid = c.subagentGroupId || ''
          let target = gid ? c.groups.filter((g) => g.id === gid)[0] : null
          // 只有真的要收会话时才建组：没有 agent 子会话的环境不会凭空多出一个空分组。
          // 用户手动删掉分组后 subagentGroupId 仍保留 → 不再重建，新会话只记已处理。
          if (!gid && plan.todo.length) {
            gid = uid()
            const order = c.groups.filter((g) => !g.parentId).reduce((m, g) => Math.max(m, Number(g.order) || 0), -1) + 1
            target = {
              id: gid,
              name: SUBAGENT_GROUP_NAME,
              parentId: null,
              order,
              collapsed: true,
              sessionIds: [],
              color: hexColor(c.poolColor) || hexColor(c.archivedColor) || ''
            }
            c.groups.push(target)
            c.subagentGroupId = gid
          }
          const next = (c.subagentFiled || []).slice()
          const mark = (sid) => {
            if (next.indexOf(sid) < 0) next.push(sid)
          }
          plan.handled.forEach(mark)
          if (target) {
            plan.todo.forEach((sid) => {
              const already = c.groups.some((g) => g.sessionIds.indexOf(sid) >= 0)
              if (!already && target.sessionIds.indexOf(sid) < 0) target.sessionIds.push(sid)
            })
          }
          c.subagentFiled = next
        })
      }, [data, sessions, groupOf, patch])

      // 自动归档提示只做一次性告知：出现后 10 秒自动收起（不显示倒计时，也不用手动点 ×）。
      React.useEffect(() => {
        if (!autoNotice || !autoNotice.ids || !autoNotice.ids.length) return undefined
        const t = window.setTimeout(() => setAutoNotice(null), 10000)
        return () => window.clearTimeout(t)
      }, [autoNotice])

      const hits = React.useMemo(() => {
        const q = query.trim().toLowerCase()
        if (!q) return []
        const result = []
        for (let i = 0; i < sessions.length; i += 1) {
          const s = sessions[i]
          const g = groupOf(s.id)
          const hay = (String(s.title || '') + ' ' + String((g && g.name) || '')).toLowerCase()
          if (hay.indexOf(q) >= 0) result.push(s)
        }
        return result.slice(0, 80)
      }, [query, sessions, groupOf])

      const open = React.useCallback(
        async (sid) => {
          if (!sid) return false
          const ok = await openSessionById(sid)
          if (!ok) setError('打开会话失败：请按 Ctrl+R 刷新一次页面后重试，或直接在左侧栏点击该会话。')
          else {
            setError('')
            setLastOpen(sid)
          }
          return ok
        },
        []
      )

      const act = async (sid, op) => {
        const s = byId.get(sid)
        if (!s) return
        if (op === 'open') return open(sid)
        if (op === 'copy') {
          const ok = await copyText(sid)
          if (!ok) setError('复制 Session ID 失败。')
          else {
            setError('')
            setLastOpen(sid)
          }
          return
        }
        if (op === 'archive' || op === 'unarchive' || op === 'pin' || op === 'unpin') {
          const ws = service()
          const fn = ws && ws[op + 'Session']
          if (typeof fn !== 'function') {
            setError('当前 DSH 版本不支持该操作：' + op)
            return
          }
          try {
            await fn.call(ws, sid)
            setError('')
            window.setTimeout(() => load(true), 600)
          } catch (err) {
            setError('操作失败：' + String((err && err.message) || err))
          }
        }
      }

      const actions = {
        create(parentId) {
          const id = uid()
          patch((c) => {
            const order = c.groups.length ? Math.max.apply(null, c.groups.map((g) => g.order)) + 1 : 0
            c.groups.push({ id, name: '新建分组', parentId: parentId || null, order, collapsed: false, sessionIds: [], color: '' })
          })
          pendingEditId = id
          setEditReq((prev) => ({ id, n: prev.n + 1 }))
        },
        rename(gid, name) {
          const value = String(name || '').trim()
          if (!value) return
          patch((c) => {
            const g = c.groups.filter((x) => x.id === gid)[0]
            if (g) g.name = value.slice(0, 60)
          })
        },
        remove(gid) {
          patch((c) => {
            const doomed = new Set([gid])
            let grew = true
            while (grew) {
              grew = false
              c.groups.forEach((g) => {
                if (g.parentId && doomed.has(g.parentId) && !doomed.has(g.id)) {
                  doomed.add(g.id)
                  grew = true
                }
              })
            }
            const freed = []
            c.groups = c.groups.filter((g) => {
              if (!doomed.has(g.id)) return true
              freed.push.apply(freed, g.sessionIds)
              return false
            })
            c.pool = freed.concat(c.pool)
          })
        },
        toggle(gid) {
          patch((c) => {
            const g = c.groups.filter((x) => x.id === gid)[0]
            if (g) g.collapsed = !g.collapsed
          })
        },
        requestEdit(gid) {
          setEditReq((prev) => ({ id: gid, n: prev.n + 1 }))
        },
        moveSession(sid, gid, targetSid, pos) {
          patch((c) => {
            c.groups.forEach((g) => {
              const at = g.sessionIds.indexOf(sid)
              if (at >= 0) g.sessionIds.splice(at, 1)
            })
            const poolAt = c.pool.indexOf(sid)
            if (poolAt >= 0) c.pool.splice(poolAt, 1)
            if (!gid) {
              let targetAt = targetSid ? c.pool.indexOf(targetSid) : -1
              // 目标会话可能压根没进过 pool 排序表（pool 只是「手动排序提示」），
              // 这时先把目标补进去，保证新会话落在它正下方而不是被顶到最前面。
              if (targetSid && targetAt < 0) {
                c.pool.push(targetSid)
                targetAt = c.pool.length - 1
              }
              c.pool.splice(targetAt >= 0 ? (pos === 'after' ? targetAt + 1 : targetAt) : 0, 0, sid)
              return
            }
            const g = c.groups.filter((x) => x.id === gid)[0]
            if (!g) return
            const targetAt = targetSid ? g.sessionIds.indexOf(targetSid) : -1
            if (targetAt >= 0) g.sessionIds.splice(pos === 'after' ? targetAt + 1 : targetAt, 0, sid)
            else g.sessionIds.push(sid)
          })
        },
        // 拖动分组：pos='before'/'after' 表示变成目标分组的同级（插它前/后）；
        // pos='child' 表示成为目标的子分组；targetGid=null 表示移到顶层末尾。
        // 仍然只改 localStorage，不触碰磁盘目录。
        moveGroup(gid, targetGid, pos) {
          patch((c) => {
            const g = c.groups.filter((x) => x.id === gid)[0]
            if (!g) return
            if (targetGid && targetGid === gid) return
            const target = targetGid ? c.groups.filter((x) => x.id === targetGid)[0] : null
            if (targetGid && !target) return

            // 防环：目标不能是 gid 自己或它的任一后代
            if (target) {
              let cur = target
              const seen = new Set()
              while (cur) {
                if (cur.id === gid) return
                if (!cur.parentId || seen.has(cur.parentId)) break
                seen.add(cur.parentId)
                cur = c.groups.filter((x) => x.id === cur.parentId)[0]
              }
            }

            if (!target || pos === 'child') {
              g.parentId = target ? target.id : null
              const siblings = c.groups.filter(
                (x) => x.id !== g.id && (x.parentId || null) === (g.parentId || null)
              )
              g.order = siblings.reduce((m, x) => Math.max(m, Number(x.order) || 0), -1) + 1
              return
            }

            g.parentId = target.parentId || null
            const siblings = c.groups
              .filter((x) => x.id !== g.id && (x.parentId || null) === (g.parentId || null))
              .sort((a, b) => (Number(a.order) || 0) - (Number(b.order) || 0))
            const at = siblings.findIndex((x) => x.id === target.id)
            const insertAt = at < 0 ? siblings.length : pos === 'after' ? at + 1 : at
            siblings.splice(insertAt, 0, g)
            siblings.forEach((x, i) => {
              x.order = i
            })
          })
        },
        unassign(sid) {
          patch((c) => {
            c.groups.forEach((g) => {
              const at = g.sessionIds.indexOf(sid)
              if (at >= 0) g.sessionIds.splice(at, 1)
            })
            if (c.pool.indexOf(sid) < 0) c.pool.unshift(sid)
          })
        },
        /* 解除分叉归属：拖到会话外部（未分组/空白处）时调用，之后它不再跟随母会话。 */
        detach(sid) {
          patch((c) => {
            if (c.forkParent && c.forkParent[sid]) {
              const next = Object.assign({}, c.forkParent)
              delete next[sid]
              c.forkParent = next
            }
            if ((c.forkDetached || []).indexOf(sid) < 0) c.forkDetached = (c.forkDetached || []).concat(sid)
          })
        },
        /* 全局最近使用色：任何调色盘选过的颜色都进这里，最多 9 个，最近在前。 */
        rememberColor(color) {
          const c = hexColor(color)
          if (!c) return
          patch((cfg) => {
            const list = Array.isArray(cfg.recentColors) ? cfg.recentColors.filter((x) => x !== c) : []
            list.unshift(c)
            cfg.recentColors = list.slice(0, 9)
          })
        },
        paint(kind, id, color) {
          patch((c) => {
            if (kind === 'group') {
              const g = c.groups.filter((x) => x.id === id)[0]
              if (g) g.color = hexColor(color)
              return
            }
            if (kind === 'folder') {
              if (id === 'pool') c.poolColor = color ? hexColor(color) : ''
              else if (id === 'archived') c.archivedColor = color ? hexColor(color) : ''
              return
            }
            if (color) c.sessionColors[id] = hexColor(color)
            else delete c.sessionColors[id]
          })
        }
      }

      // 撤销自动归档：只把自己记下的「自动归档」名单移出，不触碰官方归档状态
      const undoAuto = React.useCallback((ids) => {
        const list = ids || (autoNotice && autoNotice.ids) || []
        if (!list.length) return
        list.forEach((id) => autoSkipRef.current.add(id))
        patch((c) => {
          c.autoArchived = (c.autoArchived || []).filter((id) => list.indexOf(id) < 0)
        })
        setAutoNotice(null)
      }, [autoNotice, patch])

      // 新会话落位：紧跟源会话正下方。
      // 源会话直接在某分组 → 同组紧跟其后；源会话是挂在分组里的分叉/同题子行 → 归到血缘祖先所在分组、
      // 排在祖先之后（保证它出现在该分组里而不是掉回未分组）；谁都不在分组 → 未分组里紧跟源会话之后。
      const placeNewBelow = React.useCallback((newId, sourceSid) => {
        let gid = null
        let anchor = sourceSid
        const direct = groupOf(sourceSid)
        if (direct) {
          gid = direct.id
        } else {
          let cur = sourceSid
          const seen = new Set([cur])
          for (let i = 0; i < 30; i += 1) {
            const p = lineage.parentOf.get(cur)
            if (!p || seen.has(p)) break
            seen.add(p)
            const g = groupOf(p)
            if (g) { gid = g.id; anchor = p; break }
            cur = p
          }
        }
        actions.moveSession(newId, gid, anchor, 'after')
        return { gid, anchor }
      }, [groupOf, lineage, actions])

      // 右键「在下方新建会话」：新建空白会话 → 继承源会话 Agent（预设与绑定）→ 放到源会话正下方 → 打开。
      const newSessionBelow = React.useCallback(async (sid) => {
        const s = byId.get(sid)
        if (!s) return false
        const bound = agentOf(sid)
        setError('')
        try {
          const newId = await createSessionInGroup({
            workspaceId: s.workspaceId,
            cwd: s.cwd,
            agentPreset: presetOfSession(sid),
            agentId: bound ? bound.id : ''
          })
          if (!newId) return false
          placeNewBelow(newId, sid)
          await open(newId)
          if (bound) { try { loadAgents() } catch (err) {} }
          setTimeout(() => { void load(true) }, 800)
          setTimeout(() => { void load(true) }, 2500)
          return true
        } catch (err) {
          console.warn('[session-groups] new session below failed', err)
          setError('新建会话失败：' + ((err && err.message) || String(err)))
          return false
        }
      }, [byId, agentOf, placeNewBelow, open, load, loadAgents])

      // 右键「分叉此会话」：官方 uiWorkspace.forkSession 会回传新会话 id，
      // 直接把它挂到当前会话正下方（有分组就进同一分组，没有就留在未分组）。
      const forkSessionHere = React.useCallback(async (sid) => {
        const ws = service()
        if (!ws || typeof ws.forkSession !== 'function') {
          console.warn('[session-groups] uiWorkspace.forkSession unavailable')
          return false
        }
        try {
          const childId = await ws.forkSession(sid)
          if (childId) {
            // 新分叉的投影缓存可能是空的，先记下父子关系，再插到母会话正下方
            patch((c) => {
              c.forkParent = Object.assign({}, c.forkParent || {}, { [childId]: sid })
            })
            placeNewBelow(childId, sid)
          }
          setTimeout(() => { void load(true) }, 800)
          setTimeout(() => { void load(true) }, 2500)
          return true
        } catch (err) {
          console.warn('[session-groups] forkSession failed', err)
          return false
        }
      }, [placeNewBelow, load, patch])

      // 右键「接管此会话（新会话）」：413 / 上下文爆掉的会话救不回来，另开同工作区新会话并自动发出接管指令，
      // 新会话挂到源会话正下方（同组留在同组）。指令内容见模块级 takeoverPrompt（先读 TAKEOVER.md 再接手）。
      const takeoverHere = React.useCallback(async (sid) => {
        const s = byId.get(sid)
        if (!s) return false
        const bound = agentOf(sid)
        setError('')
        try {
          const newId = await createTakeoverSession(Object.assign({}, s, { agentId: bound ? bound.id : null }))
          placeNewBelow(newId, sid)
          await open(newId)
          if (bound) { try { loadAgents() } catch (err) {} }
          setTimeout(() => { void load(true) }, 800)
          setTimeout(() => { void load(true) }, 2500)
          return true
        } catch (err) {
          console.warn('[session-groups] takeover failed', err)
          setError('接管会话失败：' + ((err && err.message) || String(err)))
          return false
        }
      }, [byId, placeNewBelow, open, load, agentOf, loadAgents])

      const openMenu = React.useCallback((sid, e) => {
        const s0 = byId.get(sid)
        const openAgentDialog = () => {
          const bound = agentOf(sid)
          setAgentDialog({
            open: true,
            sessionId: sid,
            sessionTitle: s0 ? s0.title || '' : '',
            tab: bound && bound.parentAgentId ? 'children' : 'agents',
            selectedId: bound ? bound.id : ''
          })
          loadAgents()
        }
        const s = byId.get(sid)
        if (!s) return false
        const g = groupOf(sid)
        const items = [
          { icon: '↗', label: '打开会话', run: () => open(sid) },
          { icon: '✎', label: '重命名会话…', run: () => setRenamePop({ id: sid, value: s.title || '' }) },
          { icon: '＋', label: '在下方新建会话', run: () => { void newSessionBelow(sid) } },
          { icon: '⑂', label: '分叉此会话', run: () => { void forkSessionHere(sid) } },
          { icon: '🩺', label: '接管此会话（新会话）', run: () => { void takeoverHere(sid) } },
          lineage.parentOf.get(sid) ? { icon: '⤴', label: '解除分叉归属', run: () => actions.detach(sid) } : null,
          { icon: '🤖', label: '绑定 Agent…', run: openAgentDialog },
          null,
          { icon: '★', label: s.pinned ? '取消置顶' : '置顶会话', run: () => act(sid, s.pinned ? 'unpin' : 'pin') },
          s.archived
            ? { icon: '↩', label: '取消归档', run: () => act(sid, 'unarchive') }
            : { icon: '▣', label: '归档会话', run: () => act(sid, 'archive') },
          { icon: '⧉', label: '复制 Session ID', run: () => act(sid, 'copy') },
          autoArchivedSet.has(sid)
            ? { icon: '↩', label: '取消自动归档', run: () => undoAuto([sid]) }
            : null,
          g ? { icon: '↩', label: '移出分组', run: () => actions.unassign(sid) } : null,
          { sep: true },
          { icon: '◐', label: '填充色…', run: () => setColorPop({ kind: 'session', id: sid, x: e.clientX || 40, y: e.clientY || 40 }) }
        ]
        setMenu({ items, x: e.clientX || 40, y: e.clientY || 40 })
        return false
      }, [byId, groupOf, open, autoArchivedSet, undoAuto, load, forkSessionHere, takeoverHere, lineage, actions, loadAgents, agentOf, newSessionBelow])

      const openFolderMenu = React.useCallback((kind, label, color, e) => {
        const x = (e && e.clientX) || 40
        const y = (e && e.clientY) || 40
        const items = [
          { icon: '◐', label: '填充色…', run: () => setColorPop({ kind: 'folder', id: kind, x, y }) },
          color ? { icon: '✕', label: '清除填充色', run: () => actions.paint('folder', kind, '') } : null
        ].filter(Boolean)
        setMenu({ items, x, y })
        return false
      }, [actions])

      const openGroupMenu = React.useCallback((gid, e) => {
        const g0 = config.groups.filter((g) => g.id === gid)[0] || {}
        const items = [
          { icon: '＋', label: '新建会话到此分组', run: () => {
            const members = rowsOf(gid).map((r) => r.session)
            const fallback = (byId.get(lastOpen) || {}).workspaceId
            const workspaceId = (members[0] || {}).workspaceId || fallback
            void (async () => {
              setError('')
              try {
                const newId = await createSessionInGroup({ workspaceId: workspaceId || '' })
                if (!newId) return
                actions.moveSession(newId, gid, null, 'after')
                await open(newId)
                setTimeout(() => { void load(true) }, 800)
                setTimeout(() => { void load(true) }, 2500)
              } catch (err) {
                console.warn('[session-groups] new session in group failed', err)
                setError('新建会话失败：' + ((err && err.message) || String(err)))
              }
            })()
          } },
          { icon: '＋', label: '新建子分组', run: () => actions.create(gid) },
          { icon: '✎', label: '重命名', run: () => actions.requestEdit(gid) },
          { icon: '▤', label: '复制此分组名', run: () => copyText((config.groups.filter((g) => g.id === gid)[0] || {}).name || '') },
          g0.parentId ? { icon: '⇧', label: '移到顶层', run: () => actions.moveGroup(gid, null, 'root') } : null,
          { icon: '◐', label: '填充色…', run: () => setColorPop({ kind: 'group', id: gid, x: e.clientX || 40, y: e.clientY || 40 }) },
          { sep: true },
          { icon: '✕', label: '删除分组', danger: true, run: () => actions.remove(gid) }
        ].filter(Boolean)
        setMenu({ items, x: e.clientX || 40, y: e.clientY || 40 })
        return false
      }, [config, actions, rowsOf, byId, lastOpen, load, open])

      const head = h(
        'div',
        { className: 'sg2-titlebar' },
        h('span', { className: 'sg2-title', title: '自定义分组（只存本地，不动磁盘）' }, '自定义分组'),
        h('span', { className: 'sg2-sp' }),
        h(
          'button',
          {
            type: 'button',
            className: 'sg2-ib',
            title: 'Agent 角色 / 记忆 / 备份',
            onClick: () => {
              setAgentDialog({ open: true, sessionId: '', tab: 'agents' })
              loadAgents()
            }
          },
          '🤖'
        ),
        h(
          'button',
          {
            type: 'button',
            className: 'sg2-ib' + (config.viewMode === 'priority' ? ' sg2-primary' : ''),
            title: config.viewMode === 'priority' ? '优先模式（点击切回分组）' : '分组模式（点击切到优先排序）',
            onClick: () => patch((c) => {
              c.viewMode = c.viewMode === 'priority' ? 'groups' : 'priority'
            })
          },
          config.viewMode === 'priority' ? '⇅' : '▤'
        ),
        h(
          'button',
          {
            type: 'button',
            className: 'sg2-ib' + (config.searchOpen ? ' sg2-primary' : ''),
            title: '搜索会话标题',
            onClick: () => patch((c) => {
              c.searchOpen = !c.searchOpen
            })
          },
          '🔍'
        ),
        h('button', { type: 'button', className: 'sg2-ib', title: loading ? '正在刷新…' : '刷新会话清单', onClick: () => load(true) }, '⟳'),
        h('button', { type: 'button', className: 'sg2-ib', title: '新建顶层分组', onClick: () => actions.create(null) }, '＋'),
        h(
          'button',
          {
            type: 'button',
            className: 'sg2-ib',
            title: '更多',
            onClick: (e) => {
              const r = e.currentTarget.getBoundingClientRect()
              setMenu({
                x: r.left,
                y: r.bottom + 4,
                items: [
                  { icon: '↩', label: '恢复官方工作区列表', run: () => patch((c) => { c.mode = 'official' }) },
                  { sep: true },
                  { icon: '⟳', label: '重新读取会话清单', run: () => load(true) }
                ]
              })
            }
          },
          '⋯'
        )
      )

      const body = h(
        React.Fragment,
        null,
        config.searchOpen
          ? h(
              'div',
              { className: 'sg2-search' },
              h('input', {
                ref: searchRef,
                value: query,
                placeholder: '搜索会话标题 / 分组名',
                onChange: (e) => setQuery(e.target.value),
                onKeyDown: (e) => {
                  if (e.key === 'Escape') {
                    setQuery('')
                    patch((c) => {
                      c.searchOpen = false
                    })
                  }
                }
              })
            )
          : null,
        error ? h('div', { className: 'sg2-banner is-err' }, error) : null,
        autoNotice && autoNotice.ids && autoNotice.ids.length
          ? h(
              'div',
              { className: 'sg2-auto' },
              h('span', { className: 'sg2-auto-txt' }, '已自动归档 ' + autoNotice.ids.length + ' 个超过 ' + AUTO_ARCHIVE_DAYS + ' 天未活动的会话'),
              h('button', { type: 'button', className: 'sg2-auto-btn', onClick: () => undoAuto() }, '撤销'),
              h('button', { type: 'button', className: 'sg2-auto-x', title: '知道了', onClick: () => setAutoNotice(null) }, '×')
            )
          : null,
        data && data.counts && typeof data.counts.sessions !== 'number'
          ? h('div', { className: 'sg2-banner' }, '会话清单格式异常：counts.sessions 缺失')
          : null,
        h(
          'div',
          { className: 'sg2-scroll', onClick: () => menu && setMenu(null) },
          query
            ? hits.map((s) =>
                h(SessionRow, {
                  key: 'h:' + s.id,
                  session: s,
                  color: config.sessionColors[s.id],
                  currentId: lastOpen,
                  agent: agentOf(s.id),
                  onOpen: open,
                  onMenu: openMenu
                })
              )
            : config.viewMode === 'priority'
              ? (priorityRows.length
                  ? priorityRows.map((s) =>
                      h(SessionRow, {
                        key: 'pr:' + s.id,
                        session: s,
                        color: config.sessionColors[s.id],
                        currentId: lastOpen,
                        prio: priorityInfo(s.id),
                        agent: agentOf(s.id),
                        onOpen: open,
                        onMenu: openMenu
                      })
                    )
                  : h('div', { key: 'pr-empty', className: 'sg2-row', style: { opacity: 0.4, cursor: 'default' } }, '还没有会话'))
              : (groupTree.get('') || []).map((g) =>
                h(GroupRow, {
                  key: g.id,
                  group: g,
                  depth: 0,
                  tree: groupTree,
                  rowsOf,
                  config,
                  actions,
                  openSession: open,
                  currentId: lastOpen,
                  onMenu: openGroupMenu,
                  onSessionMenu: openMenu,
                  editReq,
                  forkOpen,
                  onToggleFork: toggleFork,
                  agentOf
                })
              ),
          !query && config.viewMode !== 'priority' && (groupTree.get('') || []).length === 0
            ? h('div', { className: 'sg2-row sg2-pool-head', style: { opacity: 0.45, cursor: 'default' } }, '还没有分组 · 点右上角 ＋ 新建，把下面「未分组」里的会话拖进来')
            : null,
          !query && config.viewMode !== 'priority'
            ? h(
                'div',
                {
                  className: 'sg2-pool' + (poolOver ? ' sg2-over' : ''),
                  onDragOver: (e) => {
                    if (!isSessionDrag(e) && !isGroupDrag(e)) return
                    e.preventDefault()
                    setPoolOver(true)
                  },
                  onDragLeave: (e) => {
                    if (e.currentTarget && e.relatedTarget && e.currentTarget.contains(e.relatedTarget)) return
                    setPoolOver(false)
                  },
                  onDrop: (e) => {
                    setPoolOver(false)
                    if (!isSessionDrag(e) && !isGroupDrag(e)) return
                    e.preventDefault()
                    const payload = dragPayload
                    dragPayload = null
                    if (!payload) return
                    if (payload.kind === 'group') actions.moveGroup(payload.id, null, 'root')
                    else if (lineage.parentOf.get(payload.id)) {
                      actions.detach(payload.id)
                      actions.unassign(payload.id)
                    } else actions.unassign(payload.id)
                  }
                },
                h(
                  'div',
                  {
                    className: 'sg2-row sg2-pool-head',
                    style: config.poolColor ? { background: config.poolColor, color: textOn(config.poolColor), opacity: 1 } : null,
                    onClick: () => patch((c) => {
                      c.poolOpen = !c.poolOpen
                    }),
                    onContextMenu: (e) => {
                      e.preventDefault()
                      e.stopPropagation()
                      openFolderMenu('pool', '未分组', config.poolColor, e)
                    }
                  },
                  h('span', { className: 'sg2-caret' }, config.poolOpen ? '▾' : '▸'),
                  h('span', { className: 'sg2-name' }, '未分组'),
                  h('span', { className: 'sg2-count' }, String(poolSessions.length))
                ),
                config.poolOpen
                  ? poolRows
                      .filter((r) => (r.ancestors || []).every((a) => forkOpen[a]))
                      .map((row) =>
                        h(SessionRow, {
                          key: 'p:' + row.session.id,
                          session: row.session,
                          depth: row.depth,
                          kidCount: row.kidCount,
                          forkOpen: !!forkOpen[row.session.id],
                          onToggleFork: toggleFork,
                          isFork: row.isFork,
                          agent: agentOf ? agentOf(row.session.id) : null,
                          color: config.sessionColors[row.session.id],
                          currentId: lastOpen,
                          onDropTo: (pos, fromId) => actions.moveSession(fromId || row.session.id, null, row.session.id, pos),
                          onOpen: open,
                          onMenu: openMenu
                        })
                      )
                  : null
              )
            : null,
          !query && config.viewMode !== 'priority'
            ? h(
                'div',
                { className: 'sg2-pool' },
                h(
                  'div',
                  {
                    className: 'sg2-row sg2-pool-head',
                    style: config.archivedColor ? { background: config.archivedColor, color: textOn(config.archivedColor), opacity: 1 } : null,
                    onClick: () => patch((c) => {
                      c.archivedOpen = !c.archivedOpen
                    }),
                    onContextMenu: (e) => {
                      e.preventDefault()
                      e.stopPropagation()
                      openFolderMenu('archived', '已归档', config.archivedColor, e)
                    }
                  },
                  h('span', { className: 'sg2-caret' }, config.archivedOpen ? '▾' : '▸'),
                  h('span', { className: 'sg2-name' }, '已归档'),
                  h('span', { className: 'sg2-count' }, String(archived.length))
                ),
                config.archivedOpen && !archived.length ? h('div', { className: 'sg2-row', style: { opacity: 0.4, cursor: 'default' } }, '暂无已归档会话') : null,
                config.archivedOpen
                  ? archived.map((s) =>
                      h(SessionRow, {
                        key: 'a:' + s.id,
                        session: s,
                        agent: agentOf ? agentOf(s.id) : null,
                        color: config.sessionColors[s.id],
                        currentId: lastOpen,
                        locked: true,
                        onOpen: open,
                        onMenu: openMenu
                      })
                    )
                  : null
              )
            : null
        ),
        h(
          'div',
          { className: 'sg2-foot' },
          h('span', null, live.length + ' 个会话 · 归档 ' + archived.length),
          h('span', { className: 'sg2-grow' }),
          h(
            'span',
            { title: lastOpen ? '上次打开：' + lastOpen : '' },
            lastOpen && byId.get(lastOpen) ? '已打开 · ' + text(byId.get(lastOpen).title || '', 20) : config.viewMode === 'priority' ? '优先排序 · ' + priorityRows.length + ' 个会话' : config.groups.length + ' 个分组'
          )
        )
      )

      const colorPopValue = (p) => {
        if (!p) return ''
        if (p.kind === 'group') return (config.groups.filter((g) => g.id === p.id)[0] || {}).color || ''
        if (p.kind === 'folder') return (p.id === 'pool' ? config.poolColor : config.archivedColor) || ''
        return config.sessionColors[p.id] || ''
      }

      // 拖到「会话外部」（面板空白处）= 解除分叉归属；普通会话拖到空白处不做任何事。
      const outsideDrop = {
        onDragOver: (e) => {
          if (!isSessionDrag(e)) return
          const payload = dragPayload
          if (!payload || payload.kind !== 'session' || !lineage.parentOf.has(payload.id)) return
          e.preventDefault()
          e.stopPropagation()
          try {
            e.dataTransfer.dropEffect = 'move'
          } catch (err) {
            /* ignore */
          }
        },
        onDrop: (e) => {
          if (!isSessionDrag(e)) return
          const payload = dragPayload
          if (!payload || payload.kind !== 'session' || !payload.id) return
          if (!lineage.parentOf.has(payload.id)) return
          e.preventDefault()
          e.stopPropagation()
          dragPayload = null
          actions.detach(payload.id)
        }
      }

      if (compact && geo) {
        const box = geo.box
        const header = geo.header
        const headLeft = (header ? header.left : box.left) + 6
        const headRight = Math.max(8, window.innerWidth - (header ? header.right : box.right) + 70)
        const bodyTop = (header ? header.top + header.height : box.top + 36) + 2
        // 侧栏本身贴到窗口底部，官方的工作区区域高度常常只有内容高（被我们折叠后更矮），
        // 所以面板高度不能只取 box.bottom，否则只能露出三四行。这里以侧栏滚动区底部为准。
        const bottomLimit = panelBottomLimit(box.bottom)
        const bodyHeight = Math.max(180, bottomLimit - bodyTop - 2)
        return h(
          React.Fragment,
          null,
          h('div', { className: 'sg2-headbar', style: { position: 'fixed', left: headLeft + 'px', right: Math.max(6, headRight) + 'px', top: (header ? header.top + Math.max(0, (header.height - 26) / 2) : box.top + 5) + 'px' } }, head),
          h(
            'div',
            { className: 'sg2-body2', style: { position: 'fixed', left: box.left + 'px', top: bodyTop + 'px', width: Math.max(160, box.width) + 'px', height: bodyHeight + 'px' }, ...outsideDrop },
            body
          ),
          menu ? h(MenuItems, { items: menu.items, x: menu.x, y: menu.y, onClose: () => setMenu(null) }) : null,
          renamePop ? h(RenameDialog, { state: renamePop, onClose: () => setRenamePop(null), onDone: () => load(true) }) : null,
          agentDialog && agentDialog.open
            ? h(AgentDialog, { state: agentDialog, onClose: () => setAgentDialog(null), onChanged: loadAgents })
            : null,
          colorPop
            ? h(ColorPop, {
                x: colorPop.x,
                y: colorPop.y,
                value: colorPopValue(colorPop),
                recent: config.recentColors,
                onPick: (color) => {
                  actions.paint(colorPop.kind, colorPop.id, color)
                  if (color) actions.rememberColor(color)
                  else setColorPop(null)
                },
                onClose: () => setColorPop(null)
              })
            : null
        )
      }

      return h(
        'div',
        { style: { display: 'flex', flexDirection: 'column', minHeight: 0, height: '100%' } },
        h('div', { className: 'sg2-headbar', style: { padding: '0 4px' } }, head),
        h('div', { className: 'sg2-body2', style: { flex: 1, minHeight: 0 }, ...outsideDrop }, body),
        menu ? h(MenuItems, { items: menu.items, x: menu.x, y: menu.y, onClose: () => setMenu(null) }) : null,
        agentDialog && agentDialog.open
          ? h(AgentDialog, { state: agentDialog, onClose: () => setAgentDialog(null), onChanged: loadAgents })
          : null,
        colorPop
          ? h(ColorPop, {
              x: colorPop.x,
              y: colorPop.y,
              value: colorPopValue(colorPop),
                recent: config.recentColors,
              onPick: (color) => {
                actions.paint(colorPop.kind, colorPop.id, color)
                if (color) actions.rememberColor(color)
                else setColorPop(null)
              },
              onClose: () => setColorPop(null)
            })
          : null
      )
    }

    /* --------------------------------------------------------- overlay */

    function LeftOverlay() {
      const config = useStore()
      const open = config.mode === 'custom'
      const region = useRegion(open)
      const header = useHeader(open)
      const size = useWindowSize()
      useCollapseOfficial(open)

      const now = Date.now()
      if (region.area) {
        lastBoxCache = region.area
        lastCacheAt = now
      }
      if (header) lastHeaderCache = header

      const fresh = now - lastCacheAt < 2000
      const box = region.area || (fresh ? lastBoxCache : null)
      const head = header || lastHeaderCache

      if (!open) return null
      if (!box || box.width < 120) return null

      const pal = region.pal || { bg: 'transparent', fg: '' }
      const style = { color: pal.fg || undefined }
      return h('div', { className: 'sg2-root', style: style, 'data-sg-width': size.w }, h(TreeView, { compact: true, geo: { box, header: head } }))
    }

    function Page() {
      const config = useStore()
      const [busy, setBusy] = React.useState(false)
      const setMode = (mode) => {
        writeStore(Object.assign(normalizeConfig(readStore()), { mode }))
      }
      return h(
        'div',
        { className: 'sg2-page' },
        h('div', { className: 'sg2-page-title' }, '自定义分组'),
        h(
          'div',
          { className: 'sg2-page-desc' },
          '把会话按自己的逻辑分组（可以多层嵌套、可以拖动排序、可以填色）。这个分组只存在浏览器本地，不会新建、重命名或移动任何磁盘目录，也不影响官方工作区列表。'
        ),
        h(
          'div',
          { className: 'sg2-page-actions' },
          h(
            'button',
            {
              type: 'button',
              className: 'sg2-page-btn' + (config.mode === 'custom' ? ' sg2-primary' : ''),
              onClick: () => setMode('custom')
            },
            '在左侧栏显示分组'
          ),
          h(
            'button',
            {
              type: 'button',
              className: 'sg2-page-btn' + (config.mode === 'official' ? ' sg2-primary' : ''),
              onClick: () => setMode('official')
            },
            '恢复官方工作区列表'
          ),
          h(
            'button',
            {
              type: 'button',
              className: 'sg2-page-btn',
              onClick: () => {
                setBusy(true)
                window.setTimeout(() => setBusy(false), 600)
                loadAll()
              }
            },
            busy ? '已刷新' : '刷新会话清单'
          )
        ),
        h('div', { className: 'sg2-page-box' }, h(TreeView, { compact: false }))
      )
    }

    function loadAll() {
      try {
        window.dispatchEvent(new CustomEvent('dsh-session-groups-refresh'))
      } catch (err) {
        console.warn('[session-groups] refresh failed', err)
      }
    }

    function SidebarIcon() {
      return h(
        'svg',
        { width: 16, height: 16, viewBox: '0 0 16 16', fill: 'none', 'aria-hidden': 'true' },
        h('path', { d: 'M2 4.5h5.2l1.1 1.6H14v6.4H2z', stroke: 'currentColor', strokeWidth: 1.2, strokeLinejoin: 'round' }),
        h('path', { d: 'M5.2 8.4h5.6', stroke: 'currentColor', strokeWidth: 1.1, strokeLinecap: 'round' })
      )
    }

    class Boundary extends React.Component {
      constructor(props) {
        super(props)
        this.state = { error: null }
      }

      static getDerivedStateFromError(error) {
        return { error }
      }

      componentDidCatch(error, info) {
        console.error('[session-groups]', error, info)
      }

      render() {
        if (this.state.error) {
          return h('div', { className: 'sg2-banner is-err' }, '会话分组面板出错了：' + String((this.state.error && this.state.error.message) || this.state.error))
        }
        return this.props.children
      }
    }

    function SafeOverlay() {
      return h(Boundary, null, h(LeftOverlay))
    }

    function SafePage() {
      return h(Boundary, null, h(Page))
    }

    /* ------------------------------------------------------------ apply */

    function apply(ctx) {
      serviceCtx = ctx
      try {
        const style = document.createElement('style')
        style.id = 'sg2-style'
        style.textContent = css
        document.head.appendChild(style)
      } catch (err) {
        console.warn('[session-groups] style inject failed', err)
      }

      // 从 Host 的稳定真源补齐配置（换端口 / 换浏览器 / 清了 localStorage 都能救回来）
      hydrateFromHost()

      // 每 4 秒跟 Host 对齐一次：多个窗口/浏览器同时开着时，及时拿到别处的改动（Host 是唯一真源）。
      // 页面不可见时不轮询，避免后台标签页空转；回到前台 / 窗口获得焦点时立刻补一次。
      let statePoll = null
      const pollState = () => {
        if (typeof document !== 'undefined' && document.visibilityState === 'hidden') return
        void hydrateFromHost()
      }
      statePoll = window.setInterval(pollState, 4000)
      document.addEventListener('visibilitychange', pollState)
      window.addEventListener('focus', pollState)
      window.addEventListener('beforeunload', () => {
        if (statePoll) window.clearInterval(statePoll)
        document.removeEventListener('visibilitychange', pollState)
        window.removeEventListener('focus', pollState)
      })

      ctx.slots.inject('shell.overlay', function* () {
        yield ctx.slots.register({ name: 'shell.overlay', id: 'session-groups-panel' }, SafeOverlay)
      })

      ctx.slots.inject('main', function* () {
        yield ctx.slots.register({ name: 'main', key: 'session-groups' }, SafePage)
      })

      ctx.slots.inject('sidebar.panellist', () =>
        ctx.slots.register({ name: 'sidebar.panellist', id: 'session-groups', order: 90, label: () => '自定义分组' }, SidebarIcon)
      )
    }

    exports.apply = apply
    exports.inject = inject
    exports.__components = { Page, LeftOverlay, TreeView, SessionRow, GroupRow, MenuItems, ColorPop, RenameDialog, SidebarIcon }
    exports.__planAutoArchive = planAutoArchive
    exports.__planSubagentFiling = planSubagentFiling
    exports.__subagentGroupName = SUBAGENT_GROUP_NAME
    exports.__sessionStatusOf = sessionStatusOf
    exports.__createSessionInGroup = createSessionInGroup

    return module.exports
  }
})
