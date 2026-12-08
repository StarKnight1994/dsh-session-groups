# DSH 会话分组插件 · 设计说明

> 版本：v1.11.0 ｜ 更新：2026-12-08
> 仓库：https://github.com/StarKnight1994/dsh-session-groups
> 一句话：**只在界面层把会话「打组」，磁盘上的目录、文件名、会话数据一个字节都不动。**

---

## 1. 目标与非目标

### 目标
1. 按「画布标题」把会话分组，支持多层嵌套，像 PS 图层文件夹那样管理。
2. 只改观感、不改实体：不移动目录、不重命名文件、不写会话正文。
3. 分组状态**本地持久化**，刷新/重启/换端口都保持；官方原生的「按目录」视图随时可切回。
4. 会话拖拽即可入组、排序、跨组移动；分组本身也能拖拽嵌套。
5. 左栏显示会话三态：运行中 / 等你决策 / 跑完但没看。

### 非目标（明确不做）
- 不接管会话的创建、归档、删除逻辑（全部转发官方 `uiWorkspace`）。
- 不读会话正文做内容分析（只读投影缓存里的标题、时间、轮次、运行标记）。
- 不修改 DSH 官方包（`app.asar` 只读，且被运行时占用）。

---

## 2. 架构总览

```
┌────────────────────────── DSH 桌面端 ──────────────────────────┐
│  app.asar (只读)                                                │
│    ├─ Host 进程 ──┬─ sessions 服务（running 标记快照）            │
│    │             ├─ uiSession（pendingInteraction / 未读完成）    │
│    │             └─ webServer                                    │
│    └─ Web GUI（React）                                          │
│          ├─ shell.overlay  ← 本插件注册的覆盖层（左栏面板）        │
│          └─ main           ← 本插件注册的独立页面(session-groups) │
└─────────────────────────────────────────────────────────────────┘
        ▲ HTTP /session-groups-api/*        ▲ 浏览器 localStorage
        │                                   │
   dsh-session-groups 插件（Host index.js + client.js）
```

- **Host 侧**（`index.js`）：提供只读 JSON 接口 + 配置读写接口，数据来自 DSH 的投影缓存，不碰会话正文。
- **客户端**（`client.js`）：零构建，手写 `window.__ModuleLoader__.load()`，只依赖宿主提供的 React。
- **两份存储互为备份**：浏览器 `localStorage`（快）+ Host 配置文件（稳，换端口/清缓存不丢）。

---

## 3. Host 端设计

### 3.1 路由表（前缀 `/session-groups-api`）

| 方法 | 路径 | 作用 |
|---|---|---|
| GET | `/health` | 自检：版本、缓存年龄、服务可见性 |
| GET | `/sessions` | 会话清单（标题/工作区/轮次/时间/归档/分叉标记），支持 `?force=1` |
| GET | `/live-status` | 三态兜底数据（`running` / `waitingAnswer`），4s 内存缓存 |
| GET | `/state` | 读分组配置（稳定真源） |
| PUT | `/state` | 写分组配置（CAS 式整份覆盖） |
| GET | `/auth-url` | 生成带启动 token 的 GUI 地址（冷启动 401 时用） |
| GET | `/landing` | 落地页：种 cookie 后跳转主界面 |
| GET | `/reenter` | 换端口/换浏览器后重新进入 |

### 3.2 数据来源（全部只读）

- `~/.dsh/storages/session_projcache/sessions/<id>.json`
  - `rows.title.val` → 会话标题
  - `rows.sessionStats.val.turns` → 轮次
  - `rows.sessionStats.val.openStep` → 是否有未收尾的 step（= 运行中）
  - `rows.userQuestions.val.questions.active` → 是否有挂起的问题（= 等你回答）
  - `identity.isSeeded` / `identity.inheritedEventCount` → **fork 的确定标记**
  - `identity.createdAt`、`sessionListMetadata.lastPromptAt` → 时间
- `~/.dsh/storages/workspace.json` → 工作区表（`tables.workspaces` 的 key 是 id）与 `archivedSessionIds`

### 3.3 缓存与限流
- 会话清单缓存 3s，目录 mtime 变化即失效。
- 单次请求最多回 500 条（按 `updatedAt` 倒序）。
- `/live-status` 4s 缓存；不接受 `rows` 级深读，避免磁盘打爆（曾因逐会话探测把 Host 拖死，已删 `/probe` 路由）。

---

## 4. 客户端设计

### 4.1 挂载方式
- `shell.overlay`：固定定位面板，覆盖官方左栏会话区（`regionArea`），官方列表用 `visibility:hidden` 隐藏。
- `main` + key `session-groups`：独立整页（备用入口，官方视图仍可用）。
- **不接管、不替换**官方组件，卸载插件即恢复原状。

### 4.2 与官方标题行合并
- 官方标题行 `div[data-sidebar-workspace-header]` 保留，只隐藏其内部 `sectionLabel`（「会话」字样）与 `searchSlot`。
- 插件 headbar 覆盖在同一行左侧：`▾ 工作区` + `＋ 新建` + `🔍 搜索` + `⟳ 刷新` + `⋯ 更多`。
- 官方 `regionArea` 若被折叠（`display:none`），插件按自身高度定位，不被带塌。

### 4.3 布局算法（面板高度）
```
bottomLimit = max(官方区域底边, innerHeight - 48)
height      = max(180, min(bottomLimit, innerHeight - 48) - bodyTop - 2)
```
实测取官方底边会把面板压成 4 行，改为「至少留到视口底部」后恢复正常。

### 4.4 行样式（贴近官方）
- 行高 27px、字号 12.5px、左右内边距 10/8。
- hover：`color-mix(in srgb, currentColor 9%, transparent)`。
- 选中：`ACCENT 16%` 背景 + `inset 2px 0 0 ACCENT` 左边条；当前会话另有旋转金环。
- **所有颜色都用 `currentColor` 混合**，不写死主题变量（曾因 `--dsw-alias-*` 在插件上下文未解析导致白字白底）。

---

## 5. 数据模型

`localStorage['dsh.session-groups.v1']`（Host 侧同结构，字段一致）：

```jsonc
{
  "version": 5,
  "mode": "custom",            // custom | official —— 一键切回官方视图
  "searchOpen": false,
  "archivedOpen": false,
  "poolOpen": true,            // 「未分组」分区展开
  "groups": [
    {
      "id": "g_x1",
      "name": "TK 家居",
      "parentId": null,        // 非空 = 子分组
      "order": 0,
      "collapsed": false,
      "sessionIds": ["session-..."],
      "color": "#2f6fed"       // 可空；空 = 不填充
    }
  ],
  "pool": ["session-..."],     // 「未分组」的显式顺序（只存用户手动排过的）
  "sessionColors": { "session-...": "#e0a44a" },
  "poolColor": "",
  "archivedColor": "",
  "recentColors": ["#2f6fed"], // 全局最近使用 9 色
  "autoArchived": [],          // 自动归档记录（可撤销）
  "seenAt": { "session-...": 1765200000000 }
}
```

**校验规则（`normalizeConfig`）**：会话 id 全局唯一（一个会话只能在一个地方）；`parentId` 必须指向存在的分组，否则提升为顶层；非法颜色丢弃；`seenAt` 只保留数字时间戳。

---

## 6. 分组与拖拽

### 6.1 拖拽类型
- 会话：`application/x-dsh-session`
- 分组：`application/x-dsh-group`

### 6.2 落点判定
| 拖到 | 结果 |
|---|---|
| 分组头 | 入组（追加到末尾） |
| 组内两行之间上/下半区 | 插入到该位置（3px 插入线） |
| 分组头「中间带」 | 成为其子分组 |
| 分组头上方/下方边缘 | 变成同级 |
| 「未分组」区 | 移出到顶层 |

实现要点：`onDragOver` 只更新插入位置，`onDrop` 才落库；`onDragLeave` 用 `relatedTarget` 判断是否真的离开容器（子元素冒泡曾把插入线清掉）。

### 6.3 分组操作
- 新建 / 重命名（`✎`）/ 删除（子组与内容上提到父级，不删会话）
- 折叠（点整行任意位置）/ 展开
- 填充色、复制分组名、调整层级
- 右键菜单与 `⋯` 按钮同款

---

## 7. 分叉（fork）血缘

DSH 的普通 fork **不写 `parentSessionId`**，只留下两样线索：

1. `identity.isSeeded === true` + `identity.inheritedEventCount > 0`（确定标记）
2. 标题自动变成「原标题 (N)」

### 7.1 归组规则
- 以「工作区 + 去掉 `(N)` 后缀的标题」聚成一条**会话链**。
- 链的根 = 最早创建且没有 `(N)` 后缀的那条（找不到就取链上最早的）。
- 母会话在哪个分组，链上其余成员就**跟随**进同一个组，不散落到「未分组」。

### 7.2 计数规则
组头数量 = 组内直接成员 + 所有随链带入的分叉（去重后）。
例：母会话 + 4 个分叉 = **5**，不是 1。

### 7.3 树状展示
- 母会话前出 `▾/▸`，默认折叠。
- 展开后子会话缩进 14px、前缀 `└`，可继续递归。
- 折叠状态不写回配置（属临时视图状态），刷新后回到默认折叠。

### 7.4 保守边界
- 历史数据缺 `isSeeded` 时，才退化为「带 `(N)` 且创建时间不早于母会话」的匹配；同名但时间倒挂的不会被合并。
- 母会话已归档而分叉仍在：分叉以自己为链首显示 `└`，不丢、不报错。

---

## 8. 三态灯

| 颜色 | 含义 | 数据源 | 判定 |
|---|---|---|---|
| 🔵 蓝 `#4f6ef7` | 运行中 | `sessions.list` 每行 `running`（官方同源） | `running === true` |
| 🟡 黄 `#e0a44a` | 等你决策 | `uiSession.sessionStatus.pendingInteraction` | `kind === 'approval'` → 等待审批；`pi.review` 存在 → 等待确认计划；否则 → 等待回答 |
| 🟢 绿 `#2fb67c` | 跑完没看 | ① 官方 `completionUnread`；② 本地 `seenAt` 兜底 | `updatedAt > seenAt[id]` 且非当前主视图、非归档、有内容 |

### 8.1 官方 `completionUnread` 的局限（为什么需要 seenAt）
官方实现（`app.asar` 内 `UiSession.observeRunning`）：
```js
if (running) completionUnread.delete(id)
else if ((previous === true || (previous === undefined && beforeBaseline)) && !isMain(id))
  completionUnread.add(id)
```
它只覆盖「本页看着它从运行到停止」。**页面关着、切到别的会话、或浏览器没开时跑完的，永远不会置位** —— 这正是「跑完了却没有提示」的根因。

`seenAt` 兜底：每次打开会话记 `seenAt[id] = Date.now()`，之后只要 `updatedAt` 超过它就算「有新结果」。
首次安装会按 3 小时回看播种：3 小时内更新过的保持未读（装上就能看到最近跑完的），更早的记为已看过，避免一片绿。

### 8.2 刷新节奏
- `sessions.list` / `uiSession` 快照：每 20s 轮询（页面可见时才轮）。
- `/live-status` 兜底：7s 节流。
- 点击会话立即乐观清除该行绿点。

### 8.3 已知边界
- 会话只是被重命名也会让 `updatedAt` 前移 → 可能误亮绿（无害，打开即消）。
- 黄灯依赖 `pendingInteraction`：只有真实挂起的「工具审批 / 计划评审 / 提问」才有。**纯文本的「等你决定下一步」不是挂起交互**——agent 已经讲完，平台侧没有待处理对象，这条路拿不到机器可读信号，只能靠绿灯提示「有新结果」。
- 「已完成但从未打开过」的老会话在首次播种时按 3 小时窗口处理，更早的不算未读；播种后新产生的会话如果没有 `seenAt`，按「从未看过」处理（会亮绿，符合预期）。

### 8.4 服务解析的坑（v1.11.0 修复）

v1.11.0 之前黄灯/绿灯**完全不亮**，根因不是数据，而是服务取不到：

```js
const inject = ['slots', 'layout', 'uiWorkspace', 'sessions', 'uiSession']   // client.js:23
function serviceOf(name) { return (serviceCtx && (serviceCtx[name] || serviceCtx.get(name))) || null }  // client.js:32
```

- 旧代码直接写 `serviceCtx.uiSession.sessionStatus(...)`，可 `serviceCtx` 是 Cordis 的 `Context` 对象，服务是挂在 `ctx.get(name)`（或 `ctx.<name>` 访问器）上的，**没 inject 的服务既没有属性也没有 `get` 结果** → `serviceCtx.uiSession` 恒为 `undefined`，`sessionStatusOf` 早退返回 `null`，黄/绿全部哑火，而蓝色走 `sessions`（已 inject）所以一直正常。
- 修法两条一起做：① `inject` 增加 `'uiSession'`；② 所有服务读取统一走 `serviceOf(name)`，不再直接点属性。
- 排查手段：`serviceOf()` 返回 null 时该路状态整体失效，可临时在 `apply` 里挂 `window.__sgStatus = () => ({ ui: !!serviceOf('uiSession'), ses: !!serviceOf('sessions') })` 自检（调试钩子不要提交）。

---

## 9. 持久化与多端同步

1. 任何变更 → `localStorage` 立即写（120ms 防抖）→ 异步 `PUT /state`。
2. 启动时 `GET /state` 回溯合并：**以 Host 为准**补齐 localStorage（换端口、换浏览器、清了缓存都能救回）。
3. Host 配置文件：`~/.dsh/storages/session-groups/config.json`（`{ok, version, updatedAt, config}`）。
4. 面板底部显示「已同步 / 本地」，一眼能看出是否落盘。

---

## 10. 与官方视图的关系

- `mode: 'custom'`：覆盖左栏，官方列表隐藏。
- `mode: 'official'`：撤掉覆盖层与隐藏，完全回到官方「按目录」视图；状态持久化。
- 切换入口：`⋯ → 恢复官方工作区列表` / 官方视图下 `⋯ → 会话分组面板`。

---

## 11. 已知边界与不做的事

1. **不做真实文件操作**：目录结构、`.jsonl`、标题文件一律不动。
2. **不保证跨机器一致**：分组配置在本地 + 本机 Host，不同步到别的电脑。
3. **fork 血缘靠推断**：DSH 不落父 id，只能靠 `isSeeded` + 标题后缀 + 时间；极端命名（同名不同链）可能误并，保守策略优先「不并」。
4. **不支持 Windows 缩放 < 100% 的 1px 对齐**：插入线位置按 CSS 像素算，缩放不影响命中区。
5. **性能上限**：单次最多渲染 500 条会话；分组数没有硬上限，但超过 ~200 组建议折叠。

---

## 12. 文件清单

| 文件 | 说明 |
|---|---|
| `index.js` | Host 端：只读接口 + 配置存取 + GUI 落地页 |
| `client.js` | 客户端：左栏覆盖层、拖拽、三态灯（零构建） |
| `cordis.patch.yml` | 插件注册补丁 |
| `icon.svg` | 插件图标 |
| `DESIGN.md` | 本文档 |
| `README.md` | 安装、使用、FAQ |
