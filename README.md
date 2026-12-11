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
- **新建会话并归组**：分组右键「新建会话到此分组…」= 按官方路径 `uiWorkspace.startSession(所在工作区)` 开一个空白新会话，随后自动把它挂进该分组，省掉「先新建再拖进去」。工作区取该分组里最近会话所属的工作区（空分组取当前打开会话的工作区）。
- **固定分区**：「未分组」「已归档」；两者分区头右键可设填充色，归档会话只读，拖不进去也不参与分组。
- **闲置自动归档**：每次加载 / DSH 启动时校验一次——「未分组」里最后活动超过 **5 天** 的会话自动移入「已归档」（只动本插件的视图，不调用官方归档）。顶部出现提示条，可「撤销」；**提示条 10 秒后自动收起**（不显示倒计时，也不用点 ×）。撤销过的会话本次运行内不会再被归档。已归档但又有新活动的会自动回到「未分组」。
- **两种列表模式**：标题栏 `▤/⇅` 按钮切换——**分组模式**（默认，上面的自定义分组）与**优先模式**（平铺、按状态自动排序：待决策（等审批/等回答）置顶 → 运行中 → 跑完未看过 → 其它，桶内按更新时间倒序）。优先模式下每条会话多一枚优先级标签（待决策 / 运行中 / 待查看 / 空闲），标题字号略缩、时间字号略小，保证「标签 + 标题 + 时间」始终一行放得下。优先模式只影响显示顺序，不改变分组模式里的分组与排序；切换状态持久化。
- **会话右键**：打开 / 重命名会话（真改 Host 标题，走官方 `sessions.binding.session.rename`，与官方右键重命名同一条链路）/ **在下方新建会话**（官方 `uiWorkspace.startSession` 新建空白会话，并插到当前会话正下方，同组则留在同组）/ **分叉此会话**（官方 `uiWorkspace.forkSession`，新分叉自动挂到母会话正下方、进同一分组）/ **解除分叉归属**（分叉行才有）/ 置顶 / 归档 / 复制 Session ID / 移出分组 / 填充色。
- **搜索**：按标题、工作区过滤当前列表。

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
4. 重启 DSH；左侧栏出现分组面板即安装成功。改 `client.js` 后刷新页面（`Ctrl+Shift+R`）即可，改 `index.js` 需重启。

卸载：从 profile `package.json` 去掉依赖与 bundle 条目、删掉符号链接，重启即可。分组配置只存在浏览器里，卸载不会动任何会话数据。

## 结构

```
index.js            Host 半：注册同源路由 /session-groups-api/{sessions,live-status,state,auth-url,landing,reenter,health}
client.js           浏览器半：shell.overlay 面板 + main 页面 + sidebar.panellist 图标（无构建）
cordis.patch.yml    bundle 插入条目
icon.svg            插件图标
```

- 客户端通过 `window.__ModuleLoader__.load({ id, factory })` 注册，`react` 由宿主以 `require('react')` 提供，因此不需要打包器。
- Host 半只**读**会话与工作区：`~/.dsh/storages/workspace.json`（工作区 / 会话归属 / 归档 / 置顶）与 `~/.dsh/storages/session_projcache/sessions/<id>.json`（标题、cwd、更新时间、轮次、目标）。15s 内存缓存，`?force=1` 强制重读。
- 分组配置**双写**：浏览器 `localStorage`（快） + `~/.dsh/storages/session-groups/config.json`（稳）。页面加载时本地为空或 Host 版本更新，就以 Host 为准回填；每次改动 `PUT /state` 落盘。这样 DSH Web 换端口（`localStorage` 按 origin 隔离）或换浏览器都不会丢分组。

## 数据与持久化

- 分组状态以 `localStorage` 键 `dsh.session-groups.v1` 与 `~/.dsh/storages/session-groups/config.json` 两个副本保存，结构版本 `version: 5`：
  - `mode`：`custom | official`
  - `groups[{ id, name, parentId, order, collapsed, color, sessionIds }]`
  - `pool`：未分组会话（由「全部会话 − 已归组会话」实时派生，只作排序提示）
  - `sessionColors`、`searchOpen`、`archivedOpen`、`poolOpen`
  - `poolColor` / `archivedColor`：「未分组」「已归档」分区头的填充色
- `recentColors`：全局最近使用的颜色，最多 9 个，最近的在前
  - `autoArchived`：被「闲置自动归档」记录下来的会话 id 列表
- 插件**从不写入**会话或工作区文件；「闲置自动归档」只改本插件的视图，不调用官方归档。
- `/session-groups-api/auth-url` 返回当前进程的免登录地址（`?token=…`），用于 DSH Web 换端口后页面报 `dsh web authentication required` 时一键重新登录。
- `/session-groups-api/landing` 是同源落地页：它先用 `location.replace()` 在**本进程 origin** 打开带 token 的地址，再让浏览器种下 cookie。
  - 为什么需要它：DSH 的会话 cookie 固定为 `SameSite=Strict`，从 `file://` 页面（或任何跨站页面）直接跳 `?token=` 时，303 种下的 cookie 在链式跳转里不会被带上，于是仍停在 401。落地页把「第一次跳转」变成同源，才是可靠路径。
- `/session-groups-api/reenter` 直接 303 到带 token 的地址（适合在同一站点内收藏/点击的入口）。

## 已知限制

- 官方工作区列表通过内联样式折叠，依赖 DSH 的 DOM 结构（`regionArea` / `data-sidebar-workspace-header`）。DSH 大版本升级后若左栏结构变化，选择器可能需要更新。
- 状态灯依赖官方客户端状态：`sessions.list` 的 `running`、`uiSession.sessionStatus` 的 `pendingInteraction` / `completionUnread`。绿点只在「会话不是主视图」时由官方置位，所以打开过的会话不会再亮绿。
- 「定时任务到点待触发」这类状态官方没有暴露稳定字段，暂不标记。
- 会话的归档、置顶走官方 `uiWorkspace` 能力，等价于在官方列表里操作。

## License

MIT
