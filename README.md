# B 站黑名单导出 / 导入 / 合并 / 自动拉黑 小工具

> 四个工具
>
> * **bili\_blacklist\_exporter.console.js** — 在 B 站黑名单页面（Console）运行，导出 `simplified` JSON。
> * **bili\_blacklist\_importer.console.js** — 在 B 站网站（Console）运行，读取 JSON 并批量拉黑 UID（调用 B 站 API）。
> * **bili\_blacklist\_merge.local.html** — 本地打开的合并页面，支持混合格式识别、并/交/差集合并、导出多种兼容格式（可再次合并 / 可导入 / 纯 UID 列表）。
> * **bili\_comment\_keyword\_blocker.user.js** — 油猴脚本，浏览视频时自动把评论区（含楼中楼）命中关键词的作者加入 B 站官方黑名单。

---

## 目录

- [B 站黑名单导出 / 导入 / 合并 / 自动拉黑 小工具](#b-站黑名单导出--导入--合并--自动拉黑-小工具)
  - [目录](#目录)
  - [快速开始](#快速开始)
  - [导出工具 — bili\_blacklist\_exporter.console.js](#导出工具--bili_blacklist_exporterconsolejs)
  - [导入工具 — bili\_blacklist\_importer.console.js](#导入工具--bili_blacklist_importerconsolejs)
  - [自动拉黑工具 — bili\_comment\_keyword\_blocker.user.js](#自动拉黑工具--bili_comment_keyword_blockeruserjs)
  - [合并工具 — bili\_blacklist\_merge.local.html](#合并工具--bili_blacklist_mergelocalhtml)
  - [支持的文件格式（互操作）](#支持的文件格式互操作)
  - [典型工作流示例](#典型工作流示例)
  - [常见问题与故障排查](#常见问题与故障排查)
  - [安全与隐私](#安全与隐私)

---

## 快速开始

1. 下载仓库（或把需要的文件放在本地）。
2. 在浏览器中打开 B 站黑名单页面：`https://account.bilibili.com/account/blacklist` 并登录。
3. 打开浏览器开发者工具 → Console，将 `bili_blacklist_exporter.console.js` 的内容粘贴并回车，触发导出文件下载。
4. 在合并场景下，用 `bili_blacklist_merge.local.html` 打开合并器页面（双击或用浏览器打开），加载或粘贴你要合并的 JSON 文件，点击“合并并预览”，选择下载格式（`meta+items` / `导入兼容(export)` / `uids`）。
5. 想要批量拉黑时，打开 `https://account.bilibili.com` 或 `https://www.bilibili.com`（确保同一域），在 Console 粘贴并运行 `bili_blacklist_importer.console.js`，选择文件并按提示执行（脚本会尝试自动读取 `bili_jct`，若失败会提示手动输入）。
6. 想要边看视频边按关键词拉黑：安装 Tampermonkey / Violentmonkey，新建脚本并粘贴 `bili_comment_keyword_blocker.user.js` 的内容，保存后刷新任意视频页。

---

## 导出工具 — bili\_blacklist\_exporter.console.js

**用途**：分页调用 B 站黑名单 API，把你的黑名单导出为本地 JSON（`simplified` 格式，含 `mid`、`uname`、`mtime_iso` 等）。

**如何运行（步骤）**：

1. 打开 `https://account.bilibili.com/account/blacklist`（已登录）。
2. 打开开发者工具 → Console。
3. 将 `bili_blacklist_exporter.console.js` 的代码粘贴进去并运行。
4. 脚本会分页拉取并触发本地下载，生成文件名类似：
   `bili_blacklist_safe_2024-12-13-03-51-39.json`

**输出示例（simplified）**：

```json
[
  {
    "mid": 11030320631,
    "uname": "示例用户名",
    "face": "https://i2.hdslb.com/…jpg",
    "sign": "示例签名",
    "attribute": 128,
    "mtime_unix": 1734061899,
    "mtime_iso": "2024-10-13 07:51:39"
  }
]
```

---

## 导入工具 — bili\_blacklist\_importer.console.js

**用途**：读取 JSON（支持多种结构），并通过 B 站 API 批量将 UID 加入黑名单（`/x/relation/modify`）。

**如何运行（步骤）**：

1. 在 `https://account.bilibili.com` 或 `https://www.bilibili.com` 打开开发者工具 → Console。
2. 将 `bili_blacklist_importer.console.js` 的代码粘贴并运行。
3. 脚本会弹出文件选择器，选择你准备好的 JSON 文件（可为导出脚本生成的 `simplified`、合并器导出的 `export`、或纯 UID 列表等）。
4. 若脚本无法自动读取 `bili_jct`（CSRF），会提示你手动粘贴 `bili_jct`（从 DevTools → Application → Cookies 中复制）。
5. 脚本会逐个处理 UID，可配置延迟与重试；完成后会自动下载处理结果 JSON（包含每个 UID 的状态）。

**注意**：

* 推荐在 B 站站内运行脚本以减小 CORS/凭证问题。
* 若出现 `-111` 错误，多为 CSRF（`bili_jct`）问题；按提示手动粘贴或刷新 Cookie 后重试。

---

## 自动拉黑工具 — bili\_comment\_keyword\_blocker.user.js

**用途**：油猴脚本。浏览任意视频时读取评论接口（主楼、置顶、热门、楼中楼），把命中关键词的评论作者加入 B 站官方黑名单。调用 `https://api.bilibili.com/x/relation/modify`，`act=5` 加入黑名单，`act=6` 取消拉黑，`csrf` 取自当前登录的 `bili_jct`。

**匹配范围**：只匹配评论正文（`content.message`）与楼中楼回复，不匹配视频标题、UP 主名称。

**安装**：

1. 安装 Tampermonkey 或 Violentmonkey。
2. 新建脚本 → 粘贴 `bili_comment_keyword_blocker.user.js` 全部内容 → 保存。
3. 打开任意视频页（`www.bilibili.com/video/...`），左下角出现“关键词拉黑”按钮；安装或更新脚本后需刷新一次页面。

**使用**：

1. 点击“关键词拉黑” → 填写关键词。改动会自动保存并立即生效，也可以点“保存并应用”确认。
2. 状态行会显示“已解析 N 条评论”，用来确认脚本确实读到了评论接口；N 一直是 0 时点“扫描页面评论”或刷新页面。
3. 之后加载到的评论一旦命中，就按设定间隔调用接口拉黑作者；面板日志记录 UID、昵称、命中规则和评论片段。
4. 日志中的“撤销”对该条执行 `act=6`，把人从黑名单移出。
5. 不确定关键词是否合适时先勾“试运行”：只记录命中，不发任何拉黑请求；“调试日志”会在控制台输出每次解析与命中。

**关键词写法**（每行一个）：

```
广告
代练
re:^买.{0,4}粉
# 井号开头的行会被忽略
```

* 普通行按子串匹配；默认忽略大小写，可在面板关闭。
* `re:` 开头按正则表达式；也可写 `re:pattern/i` 指定标志。
* 单字符关键词会在面板里提示误伤风险。

**行为与限制**：

* 跳过自己、UP 主（可关闭）、白名单 UID，以及本次已拉黑的作者。
* 默认请求间隔 1200 ms、每页最多拉黑 20 人，均可在面板调整。
* 未登录或读不到 `bili_jct` 时不发请求；遇到 `-352` / `-412` 风控会暂停本页自动拉黑并提示。
* 成功记录保存在浏览器本地，可“导出拉黑记录”为 `simplified` 格式，交给本仓库的合并器或导入器继续处理。
* 优先解析评论接口响应；页面脚本改写 `fetch`/`XMLHttpRequest` 时脚本会定期检查并重新接管；同时每 3 秒扫描已渲染的评论作为兜底（按评论去重，不会重复拉黑）。
* 适用页面：视频页、播放列表、番剧、课堂、收藏夹播放页。

**注意**：

* 命中即拉黑，没有二次确认；关键词过宽会误伤。建议先试运行，再逐条增加关键词。
* B 站黑名单有上限（500 人），脚本不会自动清理。

---

## 合并工具 — bili\_blacklist\_merge.local.html

**用途**：本地打开的合并页面，用于合并来自不同来源/格式的黑名单文件，输出三种可选格式（便于再次合并或直接导入）。

**使用方式**：

1. 用浏览器打开 `bili_blacklist_merge.local.html`（无需服务端）。
2. 通过“选择文件”/拖放/粘贴 JSON 加载一个或多个文件。支持混合格式。
3. 选择合并模式：`并集 (union)` / `交集 (intersection)` / `差集 (difference：第1个 - 其它)`。
4. 选择冲突策略：`merge / latest / earliest / preferFirst`。
5. 点击“合并并预览”查看结果与统计。
6. 点击“下载合并 JSON”，弹窗选择下载格式：

   * `合并标准（meta+items）`：保留完整信息，适合再次合并；
   * `导入兼容（export）`：生成 `simplified` 数组，可直接用导入脚本导入；
   * `纯 UID 列表（uids）`：纯 ID 列表，便于快速复制或导入。
7. 还可导出 CSV (`uid,primary_uname`) 或“一键复制 UID（换行）”。

**合并器会生成**：

* `mergedPayload.meta`，`mergedPayload.items`（详尽记录）
* `mergedPayload.export`（simplified）
* `mergedPayload.uids`（纯 ID 列表）

---

## 支持的文件格式（互操作）

合并器 / 导入器均支持下列常见格式：

1. **simplified（导出脚本生成）**
   `[{ mid, uname, face?, sign?, attribute?, mtime_unix, mtime_iso }, ...]`
2. **API 原始响应**
   `{ data: { list: [ { mid, uname, mtime, ... }, ... ], total: N } }`
3. **合并器标准（内部）**
   `{ meta: {...}, items: [ { uid, primary_uname, unames[], added_at_first, added_at_last, ... }, ... ] }`
4. **纯 UID 列表**
   `[123, "456", 789, ...]`

> 合并器会把任意支持格式统一转换为 `items`，并在合并后输出多种格式，确保能再次合并或直接导入。

---

## 典型工作流示例

**场景：合并来自 A、B 两个导出的 JSON 并导入 B 站黑名单**

1. 在 B 站 A 账号上运行 `bili_blacklist_exporter.console.js`，得到 `a_export.json`。
2. 在 B 站 B 账号上运行同脚本，得到 `b_export.json`（或别人发来的 `b_export.json`）。
3. 打开 `bili_blacklist_merge.local.html`，加载 `a_export.json` 和 `b_export.json`，选择 `并集` + 冲突策略（如 `merge`），点击合并。
4. 下载合并结果，选择 **导入兼容（export）** 格式，保存为 `merged_for_import.json`。
5. 在要导入目标的浏览器（已登录目标账号）打开 `bili_blacklist_importer.console.js`，选择 `merged_for_import.json` 并运行导入。
6. 检查导入结果 JSON（脚本会下载 `bili_blacklist_import_result_*.json`），确认成功条目与失败条目。

---

## 常见问题与故障排查

* **脚本报 `-111`（CSRF 失败）**

  * 原因：`bili_jct` 不存在或无效。解决：从浏览器 Cookie 中复制 `bili_jct` 并按脚本提示粘贴，或在 B 站页面刷新登录状态后重试。
* **出现 `Failed to fetch` / TypeError（可能是 CORS）**

  * 建议在 `https://account.bilibili.com` 或 `https://www.bilibili.com` 页面内运行导入脚本，确保 `credentials: 'include'` 能带上 Cookie。
* **合并后的 `mtime_iso` 解析异常**

  * 脚本使用 `Date.parse` 或 `new Date(...)` 解析时间，`"YYYY-MM-DD HH:MM:SS"` 在个别环境可能解析不一致。若发现时间顺序错误，建议将时间格式改为 `YYYY-MM-DDTHH:MM:SS`（带 `T`）或在合并前标准化时间。
* **导出文件中 `face` / `sign` 显示为 `null`**

  * 这是合并器在没有可靠来源时的保守处理；导入脚本并不依赖这些字段进行拉黑，仅使用 `mid`。如需保留这些字段，请在合并时保留原始值。
* **自动拉黑脚本没有反应**

  * 先看面板状态行：应显示“运行中 · N 条关键词 · 已解析 X 条评论”。N 为 0 表示关键词没生效（重新填写，改动会自动保存）；X 为 0 表示没读到评论，点“扫描页面评论”，或刷新页面后重新滚动到评论区。
  * 打开“调试日志”后，控制台会输出每次解析到的评论数量与命中记录，可直接判断是没抓到评论还是没命中。
  * 评论区是分页/懒加载的，脚本只处理已经加载出来的评论；滚动评论区后新加载的评论会被继续处理。
  * 安装或更新脚本后需要刷新一次页面，才能从第一个评论请求开始接管。
* **自动拉黑报 `-352` / `-412`**

  * 触发风控。把“请求间隔”调大（例如 3000 ms）、降低“每页最多拉黑”，稍后刷新页面再试。
* **误拉黑了怎么恢复**

  * 在脚本面板的日志里点“撤销”；或打开 `https://account.bilibili.com/account/blacklist` 手动移出。
  * 本仓库的导入器只支持拉黑（`act=5`），不支持批量取消；批量取消需要另外调用 `act=6`。

---

## 安全与隐私

* **所有合并 / 导出操作均在本地浏览器执行**（不上传到第三方服务器）。导入工具与关键词自动拉黑脚本会调用 B 站 API（`/x/relation/modify`）将指定 UID 加入黑名单——这一步会向 B 站服务器发送请求。
* **不要把 `bili_jct` 或 Cookie 信息贴到不受信任的地方**。若脚本提示手动粘贴 `bili_jct`，仅在本地、信任环境下操作。
* 关键词与拉黑记录保存在浏览器 `localStorage`（仅 `www.bilibili.com` 域），不会上传；导出的文件包含用户 ID（mid），请谨慎处理与共享。
