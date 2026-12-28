# dsh-session-groups

DeepSeek Harness 左侧栏会话列表的**虚拟分组**插件：把会话按自定义标题归组（支持多层嵌套），像 PS 里的图层文件夹一样，只是界面上的组织方式——**不改磁盘目录、不移动、不修改任何会话文件**。

默认保持官方「按工作区 / 目录」的列表，点一下切换按钮即可切到「自定义分组」；两种视图都能用，切换状态持久化在本地，除非手动切回，否则一直生效。

A view-only session grouping panel for DeepSeek Harness: organize sessions into nested, user-defined virtual folders with drag & drop, colors and status lights. Nothing on disk is touched.

## 功能

- **内嵌左栏**：分组面板占据左侧工作区列表的位置（`shell.overlay`），标题 / 搜索 / 新建与官方标题行合成同一行，不额外开页面。
- **官方视图可随时回落**：`⋯ → 恢复官方工作区列表`，切回官方「按目录」视图；`mode` 持久化，刷新、重启都保持上次的选择。
- **多层分组**：分组可嵌套，组头 `▾/▸` 折叠；**空分组不显示折叠箭头**（没有内容可展开）。
- **分叉会话自动归组 + 组内树状递归**：从某条会话 fork 出来的会话（DSH 会自动命名为「标题 (N)」）不再散到「未分组」，而是跟随母会话留在同一分组；组内按血缘缩进显示，母会话前的 `▾/▸` 可展开所有分叉（像文件夹一样逐层展开）。组头计数 = 整条链的会话数（母会话 + 全部已归组的分叉），不是只看当前直接挂着的条数。识别依据优先用 projcache 的 `identity.isSeeded`（DSH fork 的确定标记），历史数据退化为「带序号且创建时间不早于母会话」的保守匹配。**下方没有分叉的会话不显示箭头**（分叉被移出分组 / 未分组后箭头自动消失）。
- **拖拽**
  - 会话拖到分组头 = 入组；组内上下拖动 = 排序；拖回「未分组」= 移出。
  - **分叉子会话拖到会话外部（未分组区）= 解除归属**：之后它不再跟随母会话，变成一条独立会话（右键也有「解除分叉归属」）。
  - 拖动分组到另一个分组的**上方 / 下方** = 变成同级（从子组里拖出来也一样）；拖到**中间** = 成为其子组；拖到「未分组」区 = 移到顶层。
  - 插入位置有 3px 插入线提示，拖动中源行半透明。
- **分组重命名**：点组头 `✎` 或右键「重命名」进入编辑；双击组头只切换折叠（不会误触改名）。组头 `⋯` 与右键菜单同款（新建会话到此分组 / 新建子分组 / 重命名 / 复制分组名 / 填充色 / 移到顶层 / 删除）。
- **填充色**：分组、会话、以及「未分组」「已归档」两个分区头都可设填充色（原生取色器 + 预设色）。**入口统一在右键菜单**的「填充色…」，界面上不常驻任何取色按钮，保持列表干净；已经上色的行/分区头会真实着色（文字自动反色）。调色盘顶部有**全局最近使用的 9 种颜色**（任何一处选过的颜色都会记住，自动去重、最近在前）。
- **选中标识**：当前打开的会话用**金色扫光彩带**标出（一条亮带从左扫到右，循环一次停一下，配 1px 暖金描边和左侧竖条；不用填充色，避免与分组配色撞色；系统开启「减少动态效果」时改为静态亮带）。
- **状态灯**：运行中的会话显示一个小方块 —— 蓝 = 正在执行，黄 = 等你审批 / 等确认计划 / 等回答，绿 = 已经跑完但还没被你打开看过（与官方主工作区的绿点语义一致）。优先订阅官方客户端的 `sessions.list` / `uiSession.sessionStatus`（与官方侧栏同源），Host 投影缓存只作兜底。
- **新建会话并归组**：分组右键「新建会话到此分组…」= 用会话控制器 `sessions.create(所在工作区)` 直接新建一个空白会话，随后自动把它放到该分组末尾，省掉「先新建再拖进去」。工作区取该分组里最近会话所属的工作区（空分组取当前打开会话的工作区）。**不走官方 `uiWorkspace.startSession`**：它会复用工作区里已有的空白会话、不一定产生新行，导致新会话认领不到、落不进分组。
- **固定分区**：「未分组」「已归档」；两者分区头右键可设填充色，归档会话只读，拖不进去也不参与分组。
- **闲置自动归档**：DSH 启动时立即校验一次，页面开着时**每 60 秒复查**（v1.22.0 起，不再只在加载时判一次）——「未分组」里最后活动超过 **5 天** 的会话自动移入「已归档」（只动本插件的视图，不调用官方归档）。**正在运行的会话不归档**（等活动结束后再计）。顶部出现提示条，可「撤销」；**提示条 10 秒后自动收起**（不显示倒计时，也不用点 ×）。撤销过的会话本次页面生命周期内不会再被归档。已归档但又有新活动的会自动回到「未分组」。
- **Agent 子会话自动归组（v1.17.1 起）**：由其它 agent 拉起（subagent 工具派生、投影里带 `subagentLabel`）的会话会自动收进专用分组「**Agent 子会话**」——组头填充色沿用「未分组 / 已归档」（默认 `#8a94a6`），放在顶层分组末尾、默认收起，不再污染「未分组」。**只在会话第一次出现时触发一次**：处理过的 id 记进 `config.subagentFiled`，之后把它拖去别的分组 / 拖回未分组、改名、继续对话都不会再被自动拉回。首次启用会把当时「未分组」里已有的 agent 子会话一次性收进去；已归档 / 已自动归档 / 已在别的分组里的不动；没有 agent 子会话时不建空组，手动删掉该分组后不再自动重建。**子会话同样按时归档（v1.22.0 起）**：这个分组里的子会话闲置超过 5 天也会自动归档（界面上隐藏、进「已归档」，仍留在分组名下，有活动/撤销后原位回来）；正在运行的子会话不归档；被拖去别的分组后不再自动归档。与其它分组一样只是界面视图，不改磁盘目录。
- **两种列表模式**：标题栏 `▤/⇅` 按钮切换——**分组模式**（默认，上面的自定义分组）与**优先模式**（平铺、按状态自动排序：待决策（等审批/等回答）置顶 → 运行中 → 跑完未看过 → 其它，桶内按更新时间倒序）。优先模式下每条会话多一枚优先级标签（待决策 / 运行中 / 待查看 / 空闲），标题字号略缩、时间字号略小，保证「标签 + 标题 + 时间」始终一行放得下。优先模式只影响显示顺序，不改变分组模式里的分组与排序；切换状态持久化。
- **会话右键**：打开 / 重命名会话（真改 Host 标题，走官方 `sessions.binding.session.rename`，与官方右键重命名同一条链路）/ **在下方新建会话**（`sessions.create` 新建空白会话并插到当前会话正下方：源会话在某分组里 → 留在同组、紧邻源会话下方；源会话本身是分叉/同题的血缘子行 → 归到该祖先所在分组、排在整条链之后；源会话在「未分组」→ 留在未分组、紧跟源会话下方。源会话绑定了 Agent 时，新会话自动继承同一 Agent 绑定）/ **分叉此会话**（官方 `uiWorkspace.forkSession`，新分叉自动挂到母会话整条链之后、进同一分组）/ **接管此会话（新会话）**（上下文爆掉的会话救不回来时用：在同工作区新建会话、自动发出接管指令——先读简报、没有就现场生成，再按接管流程接手；源会话若绑定了 Agent 则新会话自动继承同一绑定、改名为「接管 · 原标题」、打开并落回源会话正下方（同样按上面的落位规则）；脚本 / Python / 简报目录由 `local.json` 的 `takeover` 配置，缺省用通用默认值）/ **解除分叉归属**（分叉行才有）/ 置顶 / 归档 / 复制 Session ID / 移出分组 / 填充色。
- **搜索**：按标题、工作区过滤当前列表。

### 多 Agent 角色（v1.15.0 起）

- **Agent 面板**：标题栏 🤖 按钮打开「Agent 与备份」弹窗；「Agent 角色」页可新建 / 编辑 / 删除 Agent。每个 Agent 有名称、emoji、简介、**SOUL.md**（固化逻辑：职责 / 固定流程 / 红线）与 **MEMORY.md**（长期记忆，跨会话累积），落盘在 `~/.dsh/storages/session-groups/agents/<id>/`。
- **会话绑定 Agent**：会话右键「🤖 绑定 Agent…」即可把当前会话归属到某个 Agent，会话行出现 🤖 徽标；未显式绑定的会话沿父会话（subagent 链）继承上级 Agent；微信通道工作区（默认 `~/.dsh/im`，可由 `local.json` 改）里的未绑定会话由默认 Agent 接管。Agent 面板随时可解除绑定。
- **子 Agent 独立 Tab**：弹窗新增「子 Agent」页，专门列 `parentAgentId` 非空的下级 Agent（按上级主 Agent 分组显示，不与主 Agent 混排）；页内可新建 / 编辑子 Agent 并选择「上级 Agent」（主 Agent 下拉），保存时写 `parentAgentId`。顶栏 🤖 或会话右键打开时，若该会话绑定的是子 Agent，会自动切到「子 Agent」页并选中它；「Agent 角色」页只列主 Agent。
- **实时注入系统提示词**：绑定了 Agent 的会话，每轮组装系统提示词时自动注入「当前 Agent + SOUL.md + MEMORY.md + 工具说明」这一段（动态 section，改完 SOUL/MEMORY 下一轮即生效；解绑后注入自动撤销）。
- **4 个 Agent 工具**（对 Agent 生效）：
  - `agent_soul`：读取 / 追加 / 整体覆盖当前 Agent 的 SOUL.md；
  - `agent_memory`：读取 / 追加 / 整体覆盖当前 Agent 的 MEMORY.md；
  - `agent_message`：给别的 Agent 发消息 / 看自己的收件 / 标记已读（收件箱在 `agents/<id>/inbox.jsonl`，未读数显示在面板与徽标上）；
  - `agent_admin`：列 Agent、新建、修改、把会话绑定 / 解绑到某个 Agent（默认当前会话；带 `session` 可指定其它会话——完整 session id / id 前缀 / 标题片段）。
- **子 Agent 复用**：新建会话后绑定到同一个 Agent 即可复用全部固化逻辑与记忆；Agent 之间的消息按 Agent 名称或 `ag-…` id 投递。

#### 给其它会话 / 脚本用的接口（v1.17.0 起）

1. **会话内**：直接调 `agent_admin` 工具，例如
   - 建角色：`{ action: "create", name: "研究员", pipeline: "content", parentId: "总控", soul: "…", memory: "…" }`
   - 绑当前会话：`{ action: "bind", agentId: "研究员" }`
   - 绑别的会话：`{ action: "bind", session: "数据复核", agentId: "总控" }`（跨管线默认拒绝，`force:true` 才强制）
2. **命令行（不依赖 GUI 端口）**：`agent-cli.mjs` 直接读写 `~/.dsh/storages/session-groups/`，任何会话 / 脚本 / 计划任务都能用：

   ```powershell
   $cli = "~/dsh-plugins/dsh-session-groups/agent-cli.mjs"
   node $cli pipelines                                             # 管线注册表
   node $cli list                                                  # 全部 Agent（含绑定数）
   node $cli show "研究员"                                          # SOUL / MEMORY 全文
   node $cli create --name "研究员" --emoji 🔎 --pipeline content --parent "总控" `
        --soul-file .\researcher.soul.md --memory-file .\researcher.memory.md
   node $cli update "研究员" --memory-file .\researcher.memory.md
   node $cli bind --session "数据复核" --agent "总控"              # 会话可写 id / id 前缀 / 标题片段
   node $cli bind --session 0123abcd --agent none                  # 解绑
   node $cli resolve --session 0123abcd                            # 看生效 Agent（含父会话继承）
   node $cli sessions --agent "研究员"                              # 反查某 Agent 绑了哪些会话
   node $cli remove "旧角色"
   ```

   所有命令都支持 `--json` 出机器可读结果。跨管线绑定默认拒绝（`--force` 强制，仅限用户明确要求）。管线边界要求**绑定发生在会话开始前或换绑时**：已绑定会话中途改绑到别的管线 Agent 会被拒绝，应新建会话再绑定。**未绑定会话**的管线按它（或它的父会话）所在分组名推断（`local.json` 的 `groupAliases`，例如「内容」→ `content`、「运营」→ `ops`），所以把未绑定会话绑到别的管线 Agent 同样会被拦；`resolve` 会输出 `pipelineHint`。

3. **HTTP（本机同源）**：`POST /session-groups-api/agents/create|update|bind`、`GET /session-groups-api/agents/detail?id=…`、`GET /session-groups-api/pipelines`，字段与工具同名（`pipeline`、`session`、`force` 等）。

### 管线边界（v1.16.0 起）

- **一条管线 = 一条业务线**。Agent 在面板里选择所属管线（或留空=不限制）。管线定义来自本机配置 `~/.dsh/storages/session-groups/local.json`（见下节）；仓库只带一份最小示例。
- **写操作硬校验**：绑定了 Agent 的会话，其写文件 / 改文件 / 打补丁类工具调用（`write`/`edit`/`apply_patch` 以及常见的 `multiedit`/`create_file` 等）会对 `file_path`（或补丁里的路径）做判定——**命中了别的管线的数据根目录就拦截**，自己的管线、共享目录（不属于任何管线数据根的路径）放行。`pwsh` 命令里的路径也会做同样检查。
- 未绑定 Agent 的会话不设边界（保持原行为）；跨管线 `agent_message`（会话工具或 HTTP 路由）与跨管线 `bind` 会被拒绝；同一 Agent 不允许给自己发消息。
- **未绑定会话也要判管线**：`bind` 时如果目标会话还没有 Agent，就按它（或父会话）所在**分组名**推断管线（见 `local.json` 的 `groupAliases`），跨管线绑定同样 409 / 拒绝；这样「还没绑定但已经在某条管线的分组里」的会话不会被误绑到别的管线。
- **新增管线**只改 `local.json` 的 `pipelines` 列表（数据根用相对 `workspaceRoot` 的路径写；匹配时自动转小写/斜杠）。边界检查逻辑在 `index.js` 的 `guardWrite` / `isWriteTool`。

### 本机配置 `local.json`（v1.19.0 起）

仓库只包含**通用逻辑**；工作区根目录、管线划分、分组别名、默认 Agent、接管脚本、备份命令等**本机信息**全部放在运行时配置里，不进 Git：

`~/.dsh/storages/session-groups/local.json`

```json
{
  "workspaceRoot": "~/my-workspace",
  "selectionDir": "_external/selection",
  "pipelines": [
    {
      "id": "content",
      "name": "内容",
      "emoji": "📝",
      "label": "内容线：选题 / 脚本 / 素材",
      "description": "内容生产与发布",
      "roots": [
        { "base": "sel", "rel": "data/content" },
        { "base": "ws", "rel": "work/content" }
      ]
    },
    { "id": "ops", "name": "运营", "emoji": "📈", "roots": [{ "base": "ws", "rel": "work/ops" }] }
  ],
  "groupAliases": { "content": ["内容", "content"], "ops": ["运营", "ops"] },
  "wechatDefaultAgentName": "默认助手",
  "customBackupCli": "~/dsh-custom-backup/dsh-backup.mjs",
  "customBackupDir": "~/dsh-backups",
  "takeover": { "script": "~/tools/takeover.py", "python": "python", "root": "~/takeover" }
}
```

- `workspaceRoot`：工作区根（缺省 `process.env.DSH_WORKSPACE_ROOT`，再缺省 `~/dsh-workspace`）。
- `selectionDir`：共享数据根（相对 `workspaceRoot`，缺省 `_external/selection`）；`roots[].base` 为 `ws` 时相对工作区根、为 `sel` 时相对它。
- `pipelines` / `groupAliases`：管线注册表与分组名→管线别名（大小写不敏感）；不想暴露的管线不要写进仓库，只写在本机。
- `wechatDefaultAgentName`：微信通道工作区里未绑定会话的默认 Agent 名称。
- `customBackupCli` / `customBackupDir`：外部备份命令与备份目录；没有该命令时「自定义备份」按钮自动隐藏。
- `takeover`：会话右键「接管此会话」用到的接管脚本、Python 与简报根目录；`/health` 下发，浏览器端不写死路径。
- 以上字段全部可选；也可用环境变量 `DSH_SESSION_GROUPS_LOCAL` 指向别的配置文件。**升级插件不会覆盖该文件**（不在仓库内）。

### 备份与恢复（v1.15.0 起）

- 弹窗「备份与恢复」页可一键**快速备份**（workspace.json / 会话投影缓存 / 本插件配置 / Agent 目录，约 4 MB）或**整包备份**（含 sessions 会话文件，约 1.3 GB）；备份落在 `~/.dsh/storages/session-groups/backups/`，可下载、删除、**恢复**（恢复前自动先做一次当前状态的安全备份）。
- 也支持把已下载的备份包导入回来（`POST /backups/import`）。
- 若本机配置了 `customBackupCli`，弹窗里还会多一个「自定义备份」入口（由外部脚本执行，可打包本机其它关键数据）。
- 目的是「改坏了能救回来」：恢复前先自动做安全备份，恢复后自动重读会话与投影缓存。

## 安装

插件是纯 JS、无构建步骤，按普通 DSH 客户端插件安装：

1. 把本仓库放到任意目录，例如 `~/dsh-plugins/dsh-session-groups`。
2. 在目标 profile 的 `package.json`（`~/.dsh/profiles/<profile>/package.json`）里加依赖与 bundle 条目：

   ```json
   {
     "dependencies": {
       "dsh-session-groups": "link:/absolute/path/to/dsh-session-groups"
     },
     "dsh": {
       "profile": {
         "bundles": ["...", "dsh-session-groups"]
       }
     }
   }
   ```

3. 建立 `node_modules/dsh-session-groups` 指向本目录的符号链接（Windows 可用 `New-Item -ItemType SymbolicLink`），或直接用 `plugin_manager install_bundle`，install spec 传 `link:<path>`。
4. 需要管线 / 接管 / 自定义备份等功能时，按上节创建 `~/.dsh/storages/session-groups/local.json`（不写也能跑，只是没有管线边界与那几个入口）。
5. 重启 DSH；左侧栏出现分组面板即安装成功。改 `client.js` 后刷新页面（`Ctrl+Shift+R`）即可，改 `index.js` 需重启。

卸载：从 profile `package.json` 去掉依赖与 bundle 条目、删掉符号链接，重启即可。分组配置只存在浏览器里，卸载不会动任何会话数据。

## 结构

```
index.js            Host 半：注册同源路由 /session-groups-api/{sessions,live-status,state,auth-url,landing,reenter,health,agents,backups}
client.js           浏览器半：shell.overlay 面板 + main 页面 + sidebar.panellist 图标（无构建）
agent-store.js      Agent 存储：agents/<id>/{agent.json,SOUL.md,MEMORY.md,inbox.jsonl} + bindings.json
agent-cli.mjs       Agent 定义 / 绑定 CLI（给其它会话与脚本用，不依赖 GUI 端口）
pipelines.js        管线注册表 + 写操作边界校验（定义从 local.json 读，仓库只带示例）
backup.js           备份/恢复：quick（配置+投影缓存+Agent）/ full（含 sessions）tar.gz
cordis.patch.yml    bundle 插入条目
icon.svg            插件图标
```

- 客户端通过 `window.__ModuleLoader__.load({ id, factory })` 注册，`react` 由宿主以 `require('react')` 提供，因此不需要打包器。
- Host 半只**读**会话与工作区：`~/.dsh/storages/workspace.json`（工作区 / 会话归属 / 归档 / 置顶）与 `~/.dsh/storages/session_projcache/sessions/<id>.json`（标题、cwd、更新时间、轮次、目标）。15s 内存缓存，`?force=1` 强制重读。
- 分组配置**双写**：浏览器 `localStorage`（快） + `~/.dsh/storages/session-groups/config.json`（稳）。页面加载时本地为空或 Host 版本更新，就以 Host 为准回填；每次改动 `PUT /state` 落盘。**运行中每 4 秒、以及窗口重新聚焦/切回可见时再拉一次 Host 的 `/state`**；Host 时间戳与本地相同（同一版配置）时也以 Host 为准，避免「多个窗口/页面各存一份内存状态、旧窗口一改动就把新改动覆盖回去」（`forkParent` 丢失、新会话落位错乱、会话从组里消失都由此而来）。这样 DSH Web 换端口（`localStorage` 按 origin 隔离）或换浏览器都不会丢分组。

## 数据与持久化

- 分组状态以 `localStorage` 键 `dsh.session-groups.v1` 与 `~/.dsh/storages/session-groups/config.json` 两个副本保存，结构版本 `version: 5`：
  - `mode`：`custom | official`
  - `groups[{ id, name, parentId, order, collapsed, color, sessionIds }]`
  - `pool`：未分组会话（由「全部会话 − 已归组会话」实时派生，只作排序提示）
  - `sessionColors`、`searchOpen`、`archivedOpen`、`poolOpen`
  - `poolColor` / `archivedColor`：「未分组」「已归档」分区头的填充色
- `recentColors`：全局最近使用的颜色，最多 9 个，最近的在前
  - `autoArchived`：被「闲置自动归档」记录下来的会话 id 列表
  - `subagentGroupId`：「Agent 子会话」自动分组的 id（首次启用时自动创建并记下；清空它可让分组重建）
  - `subagentFiled`：已经处理过的 agent 子会话 id 列表（每个会话只自动归组一次，之后不再拉回）
- 插件**从不写入**会话或工作区文件；「闲置自动归档」只改本插件的视图，不调用官方归档。
- `/session-groups-api/auth-url` 返回当前进程的免登录地址（`?token=…`），用于 DSH Web 换端口后页面报 `dsh web authentication required` 时一键重新登录。
- `/session-groups-api/landing` 是同源落地页：它先用 `location.replace()` 在**本进程 origin** 打开带 token 的地址，再让浏览器种下 cookie。
  - 为什么需要它：DSH 的会话 cookie 固定为 `SameSite=Strict`，从 `file://` 页面（或任何跨站页面）直接跳 `?token=` 时，303 种下的 cookie 在链式跳转里不会被带上，于是仍停在 401。落地页把「第一次跳转」变成同源，才是可靠路径。
- `/session-groups-api/reenter` 直接 303 到带 token 的地址（适合在同一站点内收藏/点击的入口）。

## 多 Agent 数据

- Agent 目录：`~/.dsh/storages/session-groups/agents/<id>/`，含 `agent.json`、`SOUL.md`、`MEMORY.md`、`inbox.jsonl`。
- 会话 ↔ Agent 绑定：`~/.dsh/storages/session-groups/bindings.json`（`{ sessionId: agentId }`）；未绑定会话按 `parentSession` 链向上继承。
- 收件箱未读游标：`~/.dsh/storages/session-groups/agents/<id>/inbox.jsonl` 的已读位置记录在 `inbox-state.json`。
- 备份目录：`~/.dsh/storages/session-groups/backups/`，文件名 `backup-<时间>-<quick|full>.tar.gz`。
- 备份/恢复永远不删会话源文件：恢复只是把 tar 内容解回 `~/.dsh/` 对应路径，且恢复前自动做 `before-restore` 安全备份。

## 已知限制

- 官方工作区列表通过内联样式折叠，依赖 DSH 的 DOM 结构（`regionArea` / `data-sidebar-workspace-header`）。DSH 大版本升级后若左栏结构变化，选择器可能需要更新。
- 状态灯依赖官方客户端状态：`sessions.list` 的 `running`、`uiSession.sessionStatus` 的 `pendingInteraction` / `completionUnread`。绿点只在「会话不是主视图」时由官方置位，所以打开过的会话不会再亮绿。
- 「定时任务到点待触发」这类状态官方没有暴露稳定字段，暂不标记。
- 会话的归档、置顶走官方 `uiWorkspace` 能力，等价于在官方列表里操作。

## License

MIT
