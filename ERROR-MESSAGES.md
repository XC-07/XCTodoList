# 待办清单双端报错信息清单

整理日期：2026-11-25  
范围：Electron 桌面端与 HarmonyOS 手机端源码中所有固定的、参数化的用户可见报错，以及仅写日志的错误。  
说明：系统、浏览器、华为、谷歌、Supabase、SiliconFlow 未来新增的英文原文无法穷举，本文列出当前代码会显示或记录的全部分支。

## 来源分类

- **A 本地软件自定义**：代码写死的中文提示、校验错误、状态文案。
- **B 系统能力转换**：Electron / Node / Chromium / HarmonyOS / HUKS / 文件与网络能力错误，被代码转换或拼接后显示。
- **C Supabase 返回**：Auth、Edge Function、PostgREST、Realtime 的状态码或 `error/detail`。
- **D SiliconFlow 返回**：AI 服务的 HTTP 状态、限流、响应格式或自然语言回复。
- **E 其他外部服务**：华为 AccountKit、Google OAuth 等。

---

# 一、电脑端

## 1. AI 助手：固定报错

| 报错文案 | 触发条件 | 来源 | 位置 |
|---|---|---|---|
| `系统安全存储不可用` | 密钥文件存在，但 Electron `safeStorage` 不可用 | B | `electron/ai.js:54` |
| `密钥无法读取，请重新保存` | 密钥文件损坏、密文为空或解密失败 | B | `electron/ai.js:62` |
| `API Key 格式不正确` | Key 为空、超过 512 字符或含空白 | A | `electron/ai.js:68` |
| `系统安全存储不可用，无法安全保存密钥` | 系统不支持安全存储 | B | `electron/ai.js:69` |
| `请先在设置中保存硅基流动 API Key` | 未配置或无法读取 Key | A | `electron/main.js:498` |
| `请先粘贴 API Key` | 保存时输入为空 | A | `app.js:1821` |
| `无法读取密钥状态` | 读取密钥状态 IPC 抛错 | A/B | `app.js:1808` |
| `密钥保存失败` / `清除失败` | 保存或清除密钥失败，可能拼接底层 `error.message` | A/B | `app.js:1836,1870-1885` |
| `任务上下文格式不正确` | 任务不是数组，或数组元素不是对象 | A | `electron/ai.js:88,91` |
| `任务过多，暂时无法发送给 AI` | 任务超过 5000 条 | A | `electron/ai.js:89` |
| `请输入 1–1000 字的指令` | 指令为空或超过 1000 字 | A | `electron/ai.js:109` |
| `任务内容过多，请缩小指令范围` | 请求上下文超过 60000 字符；纠正重试同样适用 | A | `electron/ai.js:172,299` |
| `当前运行环境不支持 AI 请求` | 没有可用 `fetch` | A/B | `electron/ai.js:197` |
| `AI 响应超时，请重试` | 单次/总超时、AbortError | A/B | `electron/ai.js:210,247,313` |
| `AI 请求过于频繁，已自动重试 4 次；请稍后再试` | HTTP 429 且重试耗尽 | D | `electron/ai.js:236` |
| `AI 请求过于频繁，请在约 ${秒数} 秒后重试` | 429 的 `Retry-After` 超过剩余总时限 | D | `electron/ai.js:241` |
| `AI 响应过大，请缩小指令范围` | 响应正文超过 1 MiB | A/D | `electron/ai.js:255` |
| `API Key 无效或已失效，请在设置中检查` | HTTP 401/403 | D | `electron/ai.js:257` |
| `AI 服务暂时不可用，请稍后重试` | HTTP ≥500 | D | `electron/ai.js:258` |
| `AI 请求失败（HTTP ${status}）` | 其他非成功状态 | D | `electron/ai.js:259` |
| `AI 响应格式无法识别，请重试` | 响应不是 JSON | A/D | `electron/ai.js:265` |
| `AI 没有返回有效内容，请重试` | 缺少非空 `choices[0].message.content` | A/D | `electron/ai.js:268` |
| `无法连接 AI 服务，请检查网络` | 请求抛出 TypeError，通常为连接失败 | B/D | `electron/ai.js:314` |
| `AI 修正后的计划仍无效（${message}），未更改任何任务；请重新表达后再试` | 首次计划失败，纠正后仍失败 | A/D | `electron/ai.js:306` |
| `AI 未生成可执行操作，未更改任何任务；请重新表达后再试` | 纠正后无 actions，却声称已执行 | A/D | `electron/ai.js:309` |
| `用户要求取消完成、撤销完成或恢复任务，set_done.done 必须为 false，不能标记为完成` | 用户要求恢复任务，AI 却返回 `done=true` | A/D | `electron/ai.js:185` |
| `AI 请求失败` | IPC 返回失败且没有更具体错误 | A | `app.js:1353` |
| `AI 暂时无法处理，请重试` | 前端 catch 到没有 `message` 的异常 | A | `app.js:1366` |
| `AI 助手仅在桌面端可用，请在桌面版设置中配置硅基流动 API Key` | 网页预览模式没有 Electron AI 通道 | A | `app.js:1331` |
| `预览已失效，未执行任何操作。请重新发送指令。` | 确认前任务签名变化 | A | `app.js:1385` |
| `已取消，未执行任何操作。` | 用户取消预览或开始新指令 | A | `app.js:1334,1378` |

## 2. AI 助手：参数化校验错误

以下文案可能直接显示，也可能拼进 `AI 修正后的计划仍无效（${message}）…`。全部是 **A**，异常数据由 **D** 返回。

| 校验族 | 可能文案 | 位置 |
|---|---|---|
| 空内容/格式 | `AI 返回内容为空`、`AI 返回格式无法识别，请重试`、`AI 返回格式不正确`、`AI 回复格式不正确`、`AI 操作计划为空或数量过多` | `todo-core.js:414-445` |
| 动作格式 | `第 N 项 AI 操作格式不正确`、`第 N 项 AI 操作类型不受支持`、`第 N 项 AI 操作包含未知字段` | `todo-core.js:451,542-549,601` |
| 任务字段 | `AI 任务包含非法字段`、`AI 任务包含未知字段`、`AI 任务内容为空` | `todo-core.js:493-496` |
| 文本/日期 | `任务标题格式或长度不正确`、`开始日期格式不正确`、`截止时间格式不正确`、`备注格式或长度不正确` | `todo-core.js:465,473,507-510` |
| 枚举/数组 | `优先级不正确`、`重复规则不正确`、`标签数量不正确`、`每周重复日期不正确` | `todo-core.js:479,486,512,517` |
| 业务规则 | `开始日期不能晚于截止日期`、`重复任务必须设置截止时间`、`每周重复任务必须选择重复日期` | `todo-core.js:521-523` |
| 目标/冲突 | `第 N 项操作找不到对应任务`、`同一任务在一次计划中只能操作一项，请合并后重试`、`完成状态不正确` | `todo-core.js:562-570` |
| 标签 | `同一标签在一次计划中只能操作一项`、`找不到标签「${标签}」` | `todo-core.js:587,590` |

## 3. 登录与认证

| 报错文案 | 触发条件 | 来源 | 位置 |
|---|---|---|---|
| `华为登录失败：${r.error}` | 华为 OAuth 返回错误 | E | `app.js:2497` |
| `授权状态校验失败，请重试` | 回调 state 不匹配 | A/E | `electron/main.js:318,433` |
| `${error}` | 回调中的原始 `error` 参数 | E | `electron/main.js:320,435` |
| `未获取到授权码，回调地址：${navUrl}` | 华为回调缺少 code | A/E | `electron/main.js:323` |
| `未能从授权结果中解析 openID` | token/userinfo 未提供 openID | A/E | `electron/main.js:297` |
| `网络错误：${e.message}` | 华为/谷歌换 token 或请求 userinfo 抛错 | B/E | `electron/main.js:305,420` |
| `谷歌登录失败：${r.error}` | 谷歌 OAuth 返回错误 | E | `app.js:2560` |
| `未配置谷歌客户端 ID（config.json 的 googleClientId）` | 缺少谷歌客户端 ID | A | `electron/main.js:359` |
| `未获取到授权码` | 谷歌回调缺少 code | A/E | `electron/main.js:437` |
| `谷歌未返回 id_token` | token 响应无 `id_token` | E | `electron/main.js:407` |
| `未能从 id_token 解析 sub` | `id_token` 无法解析出 `sub` | E/A | `electron/main.js:410` |
| `本机回调端口启动失败：${e.message}` | 本地回调端口监听失败 | B | `electron/main.js:442` |
| `无法打开浏览器：${e.message}` | `shell.openExternal` 失败 | B | `electron/main.js:454` |
| `云端返回 HTTP ${status}` | Supabase Edge Function 非 2xx | C | `app.js:2621` |
| `云端未返回有效会话` | 缺少 `access_token` 或 `user_id` | C/A | `app.js:2623` |
| `网络不通（${e.message}），请确认代理已开启` | Supabase 请求异常 | B/C | `app.js:2637` |
| `已登录 ${name}，但云端会话获取失败：${err}` | 本地登录成功但 Supabase 换 token 失败 | C/B/A | `app.js:2531,2591` |
| `云端会话未建立，重新登录可重试` | 华为/谷歌账号无 Supabase 会话 | A/C | `app.js:1967` |

## 4. 云同步

| 报错文案 | 触发条件 | 来源 | 位置 |
|---|---|---|---|
| `同步初始化失败，请稍后重试` | 首次迁移失败 | A/C | `app.js:3397` |
| `同步失败，请检查网络` | 拉取、回放或同步抛错 | A/B/C | `app.js:3417` |

自动同步会吸收但不直接展示的内部错误：

- `云端会话已失效`
- `操作推送失败（HTTP ${status}）`
- `操作拉取失败（HTTP ${status}）`
- `检查点读取失败（HTTP ${status}）`
- `检查点任务快照无效`
- `检查点任务 id 缺失或重复`

位置：`app.js:2740,3017,3033,3207,3230`；`todo-core.js:77,93`。来源为 **A/C**。

## 5. 本地存储与桌面配置

| 报错文案 | 触发条件 | 来源 | 位置 |
|---|---|---|---|
| `存档写入失败，请检查磁盘空间或文件权限` | 磁盘满、无权限、临时文件创建/替换失败 | A/B | `app.js:21-38` |
| `读取桌面配置失败，本次设置可能无法保存` | `cfg-get` IPC 异常 | A/B | `app.js:3602-3614` |
| `设置写入失败，请检查配置文件权限` | 保存关闭行为时 `config.json` 写入失败 | A/B | `app.js:2063-2067,3619-3630` |

仅日志：

- `本地存档写入失败`：`app.js:23`
- `配置保存失败`：`electron/main.js:50`
- `应用数据保存失败`：`electron/main.js:82`
- `桌面配置写入未被主进程确认` / `桌面配置写入失败`：`app.js:3622,3627`

## 6. 导入、导出与清空

| 报错文案 | 触发条件 | 来源 | 位置 |
|---|---|---|---|
| `导入失败：备份文件不能超过 10 MB` | 文件超过大小上限 | A | `app.js:2373-2375` |
| `导入失败：当前浏览器不支持 gzip 备份` | 缺少 `DecompressionStream` | A/B | `app.js:2383-2385` |
| `导入失败：备份解压后超过大小限制` | 解压后文本超过上限 | A | `app.js:2318-2340` |
| `导入失败：备份内容不能超过 20 MB` | 普通 JSON 超过上限 | A | `app.js:2389-2391` |
| `导入失败：无法读取备份文件` | `FileReader` 读取失败 | A/B | `app.js:2378-2411` |
| `导入失败：${error.message}` | gzip 损坏、JSON 非法、结构/字段校验失败 | A/B | `app.js:2387-2408` |

## 7. 提醒与托盘

| 报错/状态文案 | 触发条件 | 来源 | 位置 |
|---|---|---|---|
| `桌面通知发送失败` | 系统通知发送异常，仅日志 | B | `app.js:3592` |
| `已最小化到托盘，仍在后台运行提醒。` | 关闭窗口且行为为托盘 | A/B | `electron/main.js:124-131` |

系统通知本身可能由 Windows 显示英文错误；应用源码不控制其原文。

---

# 二、鸿蒙端

## 1. AI 助手：固定报错

| 报错文案 | 触发条件 | 来源 | 位置 |
|---|---|---|---|
| `AI 请求超时，请稍后重试` | 单次 45 秒、总 120 秒超时，或 NetworkKit 超时码 `2300028` | A/B | `data/AiService.ets:56,205-206,304,310` |
| `网络连接失败，请检查网络后重试` | HTTP 请求抛出非超时异常 | B | `data/AiService.ets:211,327` |
| `API Key 无效或已过期，请在设置中检查` | SiliconFlow 401/403 | D | `data/AiService.ets:215-216,381,419` |
| `请求过于频繁，请稍后重试` | SiliconFlow 429 | D | `data/AiService.ets:218-219,381,419` |
| `AI 服务暂时不可用，请稍后重试` | SiliconFlow ≥500 | D | `data/AiService.ets:221-222,381,419` |
| `AI 请求失败（HTTP ${code}），请稍后重试` | SiliconFlow 其他非 2xx | D | `data/AiService.ets:224,381,419` |
| `AI 响应过大，请缩小指令范围` | 响应超过 1 MiB | A/D | `data/AiService.ets:232,238,245` |
| `AI 服务返回格式异常` | 响应类型不支持或 JSON 解析失败 | A/D | `data/AiService.ets:242,251` |
| `AI 服务未返回计划` | 缺少 `choices` 或 `message.content` | A/D | `data/AiService.ets:255,261` |
| `任务内容过多，请缩小指令范围` | 上下文超过 60000 字符 | A | `data/AiService.ets:289-295,368,408` |
| `AI 请求过于频繁，已自动重试 4 次；请稍后再试` | 429 重试耗尽 | D | `data/AiService.ets:337-338` |
| `AI 请求过于频繁，请在约 ${秒数} 秒后重试` | 等待时间超过总 deadline | D | `data/AiService.ets:340-342` |
| `请输入 1–1000 字的指令` | 指令为空或超长 | A | `data/AiService.ets:351-352`；`views/AiNaturalPanel.ets:109-110` |
| `任务过多，暂时无法发送给 AI` | 任务不是数组或超过 5000 条 | A | `data/AiService.ets:354-355` |
| `请先在设置中保存硅基流动 API Key` | 未保存 Key | A | `data/AiService.ets:357-359` |
| `用户要求取消完成、撤销完成或恢复任务，set_done.done 必须为 false，不能标记为完成` | 恢复任务却返回 `done=true` | A/D | `data/AiService.ets:181-195,391-394,429-432` |
| `AI 修正后的计划仍无效（${message}），未更改任何任务；请重新表达后再试` | 纠正后仍失败 | A/D | `data/AiService.ets:400-405,423-435` |
| `AI 未生成可执行操作，未更改任何任务；请重新表达后再试` | 纠正后无 actions 却声称已执行 | A/D | `data/AiService.ets:437-438` |
| `任务列表已变化，请重新生成计划` | AI 请求期间任务签名变化 | A | `views/AiNaturalPanel.ets:125-126` |
| `AI 处理失败，请稍后重试` | catch 到非 Error 异常 | A | `views/AiNaturalPanel.ets:149` |
| `预览已失效，未执行任何操作。请重新生成计划` | 确认时任务签名变化 | A | `views/AiNaturalPanel.ets:163-165` |
| `${invalid}，未执行任何操作。` | 确认时再次校验失败 | A | `views/AiNaturalPanel.ets:170-173` |
| `任务执行失败，请刷新后重新生成计划` | 计划执行返回 false | A | `views/AiNaturalPanel.ets:181,191` |
| `已取消，未执行任何操作。` | 用户取消预览 | A | `views/AiNaturalPanel.ets:197-199` |
| `${plan.reply}` | 校验通过的 AI 回复原样显示 | D | `views/AiNaturalPanel.ets:132,279` |

## 2. AI 助手：参数化校验错误

全部是 **A**，异常数据由 **D** 返回。可通过 `${invalid}`、`${message}` 或修正失败包装显示。

| 校验族 | 可能文案 | 位置 |
|---|---|---|
| 对象/结构 | `${label}必须是对象`、`AI 返回 JSON 层级过深`、`AI 返回 JSON 包含禁止字段`、`${label}包含未知字段：${key}` | `model/AiPlanModel.ets:109-142` |
| 字符串/长度 | `${label}必须是字符串`、`${label}长度必须为 1-30`、`任务标题长度必须为 1-100`、`任务备注不能超过 500 字` | `model/AiPlanModel.ets:146-173,278,287` |
| 标签数组 | `任务标签必须是数组`、`任务标签不能超过 20 个` | `model/AiPlanModel.ets:179-183,284` |
| 枚举/重复 | `任务优先级只能是 high、medium、low 或 none`、`重复规则只能是 none、daily 或 weekly`、`repeatDays 必须是数组`、`repeatDays 最多包含 7 天`、`repeatDays 必须是 0-6 的整数` | `model/AiPlanModel.ets:200-222,305-309` |
| 日期 | `开始日期必须是真实的 YYYY-MM-DD`、`截止日期必须是真实的 YYYY-MM-DDTHH:mm`、`开始日期无效`、`截止日期无效`、`开始日期不能晚于截止日期` | `model/AiPlanModel.ets:265-296` |
| 业务规则 | `任务优先级无效`、`重复规则无效`、`重复任务必须设置截止日期`、`每周重复必须设置 repeatDays`、`只有每周重复可以设置 repeatDays` | `model/AiPlanModel.ets:298-319,418-419` |
| 动作字段 | `新增任务必须包含标题`、`任务修改不能为空`、`task_id 必须是非空字符串`、`task_id 对应的任务不存在`、`done 必须是布尔值` | `model/AiPlanModel.ets:338-339,414-415,445-451,539` |
| 标签动作 | `标签不存在：${from}`、`标签不存在：${tag}` | `model/AiPlanModel.ets:573,585` |
| 根计划 | `不支持的计划动作`、`AI 回复长度无效`、`actions 必须是数组`、`一次计划最多包含 30 个动作` | `model/AiPlanModel.ets:592,655-665,1063` |
| 冲突 | `同一任务在一次计划中只能有一个任务动作`、`同一标签在一次计划中只能有一个同类动作` | `model/AiPlanModel.ets:684,692,1003,985` |
| 解析 | `AI 操作格式无法识别，请重试`、`AI 返回内容过大`、`AI 返回的不是有效 JSON`、`计划格式无效` | `model/AiPlanModel.ets:781,789,794-820,926-932` |
| 快照 | `任务快照完成状态无效`、`任务快照顺序无效`、`任务快照时间无效`、`任务快照完成时间无效`、`任务快照 ID 无效`、`任务动作缺少有效快照` | `model/AiPlanModel.ets:833-877` |
| 过期/变化 | `任务已不存在，请重新生成计划`、`任务已变化，请重新生成计划`、`标签已变化，请重新生成计划` | `model/AiPlanModel.ets:881-885,974-976,1117` |
| 预览元数据 | `AI 预览快照包含无效元数据`、`AI 计划格式无效`、`AI 预览元数据无效`、`新增任务快照无效`、`新增任务预览不一致`、`标签动作快照无效`、`标签影响预览不一致`、`修改任务缺少结果快照`、`修改任务预览不一致`、`删除任务快照无效`、`完成状态缺少结果快照`、`完成状态预览包含无效元数据`、`下一期任务 ID 已存在，请重新生成计划`、`完成状态预览不一致`、`重复任务预览不一致` | `model/AiPlanModel.ets:919-1056` |
| 兜底 | `AI 计划无效` | `model/AiPlanModel.ets:1099-1105` |

## 3. HUKS / API Key 安全存储

| 报错文案 | 触发条件 | 来源 | 位置 |
|---|---|---|---|
| `系统安全存储不可用` | 缺少 HUKS/随机数能力，或 HUKS 返回 801/12000001 | B | `data/AiKeyStore.ets:36-45,125-126,149-150` |
| `系统安全存储操作失败，请稍后重试` | 其他 HUKS 状态/保存异常 | B | `data/AiKeyStore.ets:41-45,139-140,168-169` |
| `安全密钥已丢失，请重新保存 API Key` | 有密文但 HUKS 密钥不存在 | B | `data/AiKeyStore.ets:135-136` |
| `API Key 必须非空、不超过 512 字符且不能包含空白` | 输入非法 | A | `data/AiKeyStore.ets:145-147` |
| `API Key 加密失败，请重试` | 加密结果长度异常 | B/A | `data/AiKeyStore.ets:157-158` |
| `API Key 加密保存失败，请重试` | Preferences 写入失败或回读不一致 | B | `data/AiKeyStore.ets:164-165` |
| `API Key 清除失败，请稍后重试` | 密文删除失败或仍可读到 | B | `data/AiKeyStore.ets:173-175` |
| `密钥密文已清除，但安全密钥删除失败` | 密文已删但 HUKS 密钥删除失败 | B | `data/AiKeyStore.ets:179-183` |
| `已保存的 API Key 无法读取，请重新保存` | 密文过短、Base64/解密失败 | B | `data/AiKeyStore.ets:199-201,213-214` |
| `已保存的 API Key 无效，请重新保存` | 解密结果非法 | A/B | `data/AiKeyStore.ets:209-210` |
| `尚未保存 API Key` | 没有密文 | A | `data/AiKeyStore.ets:138,196` |

## 4. 手动任务编辑

| 报错文案 | 触发条件 | 来源 | 位置 |
|---|---|---|---|
| `任务名称不能为空` | 标题为空 | A | `viewmodel/TaskEditorViewModel.ets:168-171` |
| `请先选择截止日期` | 设了截止时间但无日期 | A | `viewmodel/TaskEditorViewModel.ets:177-178` |
| `开始日期不能晚于截止日期` | 日期范围非法 | A | `viewmodel/TaskEditorViewModel.ets:183-184` |
| `请至少勾选一天` | weekly 未选星期 | A | `viewmodel/TaskEditorViewModel.ets:189-191` |
| `重复任务需要设置截止日期` | daily/weekly 无截止日期 | A | `viewmodel/TaskEditorViewModel.ets:194-195` |

## 5. 华为登录与 Supabase 认证

| 报错文案 | 触发条件 | 来源 | 位置 |
|---|---|---|---|
| `Auth not initialized` | AccountKit 未初始化 | A | `data/AuthService.ets:233-236` |
| `Authorization state mismatch` | 华为授权 state 不匹配 | A/E | `data/AuthService.ets:258-259` |
| `Huawei credentials are incomplete` | 缺少 idToken/openID | A/E | `data/AuthService.ets:263-266` |
| `Authorization response is empty` | 华为授权响应为空 | A/E | `data/AuthService.ets:293` |
| `User cancelled` | AccountKit 1001502012 | A/B | `data/AuthService.ets:298-299` |
| `No Huawei account logged in on device` | AccountKit 1001502001 | A/B | `data/AuthService.ets:301-302` |
| `${err.message ?? 'Huawei login failed'}` | 其他华为登录异常 | B/A | `data/AuthService.ets:294-304` |
| `Huawei login OK, cloud auth failed: ${sbErr}` | 华为登录成功但 Supabase 失败 | C/B/A | `data/AuthService.ets:286-289` |
| `Supabase not configured` | URL/anon key 未配置 | A | `data/AuthService.ets:311-312,677-678` |
| `Account changed` | 请求期间账号变化 | A | `data/AuthService.ets:332-334,698-700` |
| `Supabase auth failed (${response.responseCode})` | Edge Function 非 200 且无 error 字段 | C | `data/AuthService.ets:391,751` |
| `Cloud auth: ${errData['error']}` | Edge Function 返回 error | C | `data/AuthService.ets:395-396,755-756` |
| `Cloud auth: ${errData['error']} - ${errData['detail']}` | 同时返回 error/detail | C | `data/AuthService.ets:398-399,758-759` |
| `Supabase auth error` | 请求网络/解析异常 | B/C | `data/AuthService.ets:407-409,767-769` |

展示入口：`pages/AccountPage.ets:147-154,177-185,414-423,578-580`。

## 6. 谷歌登录 / OAuth

| 报错文案 | 触发条件 | 来源 | 位置 |
|---|---|---|---|
| `未配置谷歌客户端密钥` | 客户端 secret 为空 | A | `data/AuthService.ets:418-419,538-540` |
| `无法获取应用上下文` | `getHostContext()` 为空 | B | `data/AuthService.ets:421-423` |
| `生成 PKCE 失败` | 随机数/SHA256/编码异常 | B | `data/AuthService.ets:428-439` |
| `无法打开浏览器：${err.message ?? ''}` | `startAbility` 失败 | B | `data/AuthService.ets:461-464` |
| `谷歌授权失败：${authErr}` | 深链 query 返回 error | E | `data/AuthService.ets:473-476` |
| `深链回调未携带授权码` | 回调缺少 code | A/E | `data/AuthService.ets:479-482` |
| `谷歌登录处理异常，请重试` | 深链处理链异常 | A/E/B | `data/AuthService.ets:495-497` |
| `未获取到授权码` | 手动 code 为空 | A | `data/AuthService.ets:503-505` |
| `没有进行中的谷歌登录，请先点击"谷歌账号登录"` | 无 pending OAuth | A | `data/AuthService.ets:507-509` |
| `谷歌登录状态已损坏，请重新登录` | pending JSON/verifier/state 损坏 | A/B | `data/AuthService.ets:512-523` |
| `谷歌登录已超时（10 分钟），请重新发起` | pending 超 TTL | A | `data/AuthService.ets:525-527` |
| `授权状态校验失败，请重试` | state 不匹配 | A/E | `data/AuthService.ets:529-531` |
| `正在处理上一次授权回调，请稍候` | 已有令牌交换请求 | A | `data/AuthService.ets:533-534` |
| `网络错误：无法连接谷歌令牌服务` | Google token 请求异常 | B/E | `data/AuthService.ets:569-572` |
| `谷歌令牌服务返回 ${respCode}` | token 接口非 200 且无法解析 | E | `data/AuthService.ets:575-576` |
| `谷歌授权错误：${errData['error_description']}` | Google 返回 error_description | E | `data/AuthService.ets:578-580` |
| `谷歌授权错误：${errData['error']}` | Google 返回 error | E | `data/AuthService.ets:581-582` |
| `谷歌令牌响应解析失败` | 200 但 JSON 损坏 | E/A | `data/AuthService.ets:590-594` |
| `谷歌未返回 id_token` | 无 id_token | E | `data/AuthService.ets:596-598` |
| `未能从 id_token 解析 sub` | 无法解析 sub | E/A | `data/AuthService.ets:601-604` |
| `谷歌登录 OK，云端认证失败：${sbErr}` | 谷歌登录成功但 Supabase 失败 | C/B/A | `data/AuthService.ets:627-630` |
| `请先粘贴授权码` | 手动粘贴为空 | A | `pages/AccountPage.ets:209-213` |

## 7. 云同步

| 报错文案 | 触发条件 | 来源 | 位置 |
|---|---|---|---|
| `Not authenticated` | 未登录/无 Supabase user id | A | `data/CloudSyncService.ets:84-87` |
| `账号已切换` | generation/account 变化 | A | `data/CloudSyncService.ets:101,111,127,131` |
| `云登录凭证不可用` | access token 为空 | A/B/C | `data/CloudSyncService.ets:113-114,778` |
| `Pull failed` | pullV5 非 Error 异常兜底 | A | `data/CloudSyncService.ets:138-142` |
| `操作推送失败` | PostgREST insertOps 失败 | C/A | `data/CloudSyncService.ets:796-798` |
| `操作拉取失败` | getOpsSince 返回 null | C/A | `data/CloudSyncService.ets:856-861` |
| `账号已切换，已跳过检查点恢复` | 恢复期间切号 | A | `data/CloudSyncService.ets:1033,1040` |
| `存在未推送操作，已跳过检查点恢复` | outbox 非空 | A | `data/CloudSyncService.ets:1036` |
| `检查点读取失败` | 远端检查点获取失败 | C/A | `data/CloudSyncService.ets:1043` |
| `读取期间产生未推送操作，已跳过检查点恢复` | 读取期间本地产生操作 | A | `data/CloudSyncService.ets:1046` |
| `流水为空且无检查点，无法安全恢复游标` | 无流水且无检查点 | A/C | `data/CloudSyncService.ets:1049` |
| `检查点游标无效` | cursor 非法 | C/A | `data/CloudSyncService.ets:1053` |
| `检查点快照无效` | snapshot 结构非法 | C/A | `data/CloudSyncService.ets:1056` |
| `检查点任务快照无效` | 任务快照校验失败 | C/A | `data/CloudSyncService.ets:1061` |
| `检查点包含无效任务` | 任务字段非法 | C/A | `data/CloudSyncService.ets:1066` |
| `检查点任务 id 缺失或重复` | ID 缺失/重复 | C/A | `data/CloudSyncService.ets:1070` |

手动同步展示入口：`pages/AccountPage.ets:232-245`。自动同步失败通常只写日志。

## 8. 备份、导入与文件选择

| 报错文案 | 触发条件 | 来源 | 位置 |
|---|---|---|---|
| `导入失败：不是有效的备份文件` | JSON/结构/版本/ID 校验失败 | A | `pages/SettingsPage.ets:248-255` |
| `导入失败：无法读取所选文件` | URI 读取、UTF-8、gzip、大小限制失败 | A/B | `pages/SettingsPage.ets:248-255` |

资源：`resources/base/element/string.json:352-358`。

## 9. 标签管理提示

| 提示文案 | 触发条件 | 来源 | 位置 |
|---|---|---|---|
| `“${tags[i]}”与“${tags[j]}”疑似重复，建议合并` | 规范化后疑似重复 | A | `views/TagFilterPanel.ets:106-120,447-458` |
| `标签管理功能将在后续版本开放` | 点击新建、重命名、合并、删除 | A | `views/TagFilterPanel.ets:123-128,206-208,224-226,242-244,289-291` |
| `暂无真实标签，新建功能将在后续版本开放` | 管理页无标签 | A | `views/TagFilterPanel.ets:471` |
| `共 ${taskVM.allTags().length} 个标签 · 管理操作待开放` | 管理页底部状态 | A | `views/TagFilterPanel.ets:486` |

## 10. 警告与确认文案

| 文案 | 触发条件 | 来源 | 位置 |
|---|---|---|---|
| `确定删除任务「%s」吗？此操作不可恢复。` | 删除任务 | A | `resources/base/element/string.json:288-289` |
| `备份文件包含 %s 条任务，导入后将替换当前的全部数据。是否继续？` | 确认导入 | A | `resources/base/element/string.json:312-313` |
| `将永久删除全部任务、标签与提醒数据，且无法恢复。确定要继续吗？` | 清空所有数据 | A | `resources/base/element/string.json:552-553` |
| `确定要退出当前账户吗？任务数据将保留在本机。` | 退出登录 | A | `resources/base/element/string.json:652-653` |
| `提醒：%s` | 存在过期或今日到期任务 | A | `resources/base/element/string.json:264-265` |
| `%s 项任务已过期` | 有未完成过期任务 | A | `resources/base/element/string.json:268-269` |
| `%s 项任务今日到期` | 有今日到期任务 | A | `resources/base/element/string.json:272-273` |

---

# 三、仅写日志、不直接显示的错误

## 1. 桌面端

| 日志文案 | 条件 | 来源 | 位置 |
|---|---|---|---|
| `本地存档写入失败` | 本地存档写入异常 | A/B | `app.js:23` |
| `配置保存失败` | `config.json` 写入异常 | A/B | `electron/main.js:50` |
| `应用数据保存失败` | `todolist-data.json` 写入异常 | A/B | `electron/main.js:82` |
| `桌面通知发送失败` | 系统通知发送异常 | B | `app.js:3592` |
| `桌面配置写入未被主进程确认` / `桌面配置写入失败` | 配置 IPC 未确认/异常 | A/B | `app.js:3622,3627` |

## 2. 鸿蒙端：Preferences

文件：`data/PreferencesRepository.ets`。全部来源 **B**。

- `loadTasks failed: %{public}s`：126
- `saveTasks failed: %{public}s`：141
- `loadSettings failed: %{public}s`：159
- `saveSettings failed: %{public}s`：174
- `loadReminderMap failed: %{public}s`：205
- `saveReminderMap failed: %{public}s`：220
- `putStringSync failed: %{public}s`：247
- `deleteStringSync failed: %{public}s`：262
- `putLongSync failed: %{public}s`：288
- `saveDeletions failed: %{public}s`：339
- `saveHistory failed: %{public}s`：365
- `loadOpOutbox failed: %{public}s`：413
- `saveOpOutbox failed: %{public}s`：427
- `saveOpApplied failed: %{public}s`：464
- `saveOpTaskMeta failed: %{public}s`：520
- `saveOpCkpt failed: %{public}s`：560
- `savePreV5Backup failed: %{public}s`：582
- `clearOplogState delete %{public}s failed: %{public}s`：609
- `clearOplogState flush failed: %{public}s`：615

## 3. 鸿蒙端：认证

文件：`data/AuthService.ets`。

| 日志文案 | 来源 | 行号 |
|---|---|---:|
| `restoreSession failed: %{public}s` | B | 162 |
| `restoreSbSession failed: %{public}s` | B | 183 |
| `cancelAuthorization failed: %{public}s` | B | 250 |
| `Supabase auth failed: %{public}s` | C | 288 |
| `signInWithHuaweiAccount failed: code=%{public}d msg=%{public}s` | B | 296 |
| `Supabase auth failed: %{public}d body=%{public}s` | C | 405 |
| `Supabase auth error: %{public}s` | B/C | 408 |
| `google PKCE failed: %{public}s` | B | 438 |
| `startAbility browser failed: code=%{public}d msg=%{public}s` | B | 463 |
| `google callback failed: %{public}s` | A/E/B | 496 |
| `google token exchange error: %{public}s` | B/E | 571 |
| `google token exchange failed: %{public}d body=%{public}s` | E | 587 |
| `google Supabase auth failed: %{public}s` | C | 629 |
| `google Supabase auth failed: %{public}d body=%{public}s` | C | 765 |
| `google Supabase auth error: %{public}s` | B/C | 768 |
| `Token refresh failed: %{public}s` | C/B | 852 |
| `signOut cancelAuth failed: %{public}s` | B | 881 |

## 4. 鸿蒙端：Supabase PostgREST

文件：`data/SupabaseService.ets`。

- `getSyncStateAt error: %{public}s}`：68
- `upsertSyncState error: %{public}s}`：101
- `insertOps skipped: access token unavailable`：122
- `insertOps error: %{public}s}`：145
- `getOpsSince status=%{public}d`：177
- `getOpsSince error: %{public}s}`：216
- `upsertCursor error: %{public}s}`：297
- `getCheckpoint status=%{public}d`：329
- `getCheckpoint error: %{public}s}`：354
- `upsertCheckpoint error: %{public}s}`：393

来源均为 **C/B**；`insertOps skipped` 为 **A/C**。

## 5. 鸿蒙端：云同步内部

文件：`data/CloudSyncService.ets`，来源 **A/C**。

- `pullV5 pushOps failed (outbox kept): %{public}s`：120
- `pullV5 failed: %{public}s`：140
- `lookback pullOps failed: %{public}s`：196
- `migrateV4ToV5 failed: %{public}s`：233
- `autoSync pull failed: %{public}s`：251
- `autoPush failed: %{public}s, retry in 15s`：321
- `migrateV4ToV5 pending push failed: %{public}s`：1265
- `migrateV4ToV5 checkpoint check ignored: %{public}s`：1315
- `migrateV4ToV5 pushOps failed: %{public}s`：1341

## 6. 鸿蒙端：备份与文件 IO

文件：`service/BackupService.ets`，来源 **B**，内部校验为 **A**。

- `close backup file failed: %{public}s`：91
- `exportBackup failed: %{public}s`：97
- `pickAndParse failed: %{public}s`：135
- `readBytesFromUri failed: %{public}s`：176
- `closeSync failed: %{public}s`：183
- `gunzipText failed: %{public}s`：229
- `closeSync after gz failed: %{public}s`：243
- `decodeUtf8 failed: %{public}s`：255
- `parseTasks: invalid backup file`：307
- 内部英文：`short backup write`、`backup file size exceeds limit`、`short read`、`gzip read failed`、`decompressed backup exceeds size limit`、`truncated gzip backup`：149-216

## 7. 鸿蒙端：提醒、音效与入口

| 日志文案 | 来源 | 位置 |
|---|---|---|
| `notification access denied: %{public}s` | B | `service/ReminderService.ets:53` |
| `ReminderService sync failed: %{public}s` | B | `service/ReminderService.ets:170` |
| `publishReminder failed (silent degrade): %{public}s` | B | `service/ReminderService.ets:194` |
| `ReminderService cancelAll failed: %{public}s` | B | `service/ReminderService.ets:213` |
| `sound load timed out` | A/B | `service/SoundService.ets:64` |
| `sound preload cancelled` | A | `service/SoundService.ets:73` |
| `SoundService preload failed (retry allowed): %{public}s` | B | `service/SoundService.ets:98` |
| `SoundService release failed: %{public}s` | B | `service/SoundService.ets:123` |
| `SoundService play failed: %{public}s` | B | `service/SoundService.ets:141` |
| `Failed to set colorMode. Cause: %{public}s` | B | `entryability/EntryAbility.ets:30` |
| `Failed to load the content. Cause: %{public}s` | B | `entryability/EntryAbility.ets:71` |
| `initData failed: %{public}s` | B | `entryability/EntryAbility.ets:128` |

---

# 四、没有专门报错文案的路径

这些路径当前不会显示固定错误，或只保留状态/静默降级：

## 桌面端

- 存档损坏：静默按空数据启动。
- 配置损坏：静默使用默认值。
- 导出失败：没有完成回调，可能仍显示成功。
- 通知关闭或系统不支持：没有错误提示。
- 关窗前刷盘失败：会调用 toast，但页面随即销毁，通常不可见。
- 自动云同步失败：被通用同步错误吸收或仅日志。

## 鸿蒙端

- 导出失败或取消：没有错误提示。
- 取消文件选择：会进入“导入失败：不是有效的备份文件”。
- Preferences 读写失败：只写日志，不反馈 UI。
- 自动同步、轮询、回看、迁移、自动推送失败：只日志或保留待推送状态。
- Token 刷新失败：上层通常显示“云登录凭证不可用”。
- 通知权限拒绝、提醒发布/取消失败：静默降级。
- 音效失败：静默降级。
- 编辑时目标任务已消失：静默返回失败。
- AI 计划执行详细异常：统一显示“任务执行失败，请刷新后重新生成计划”。
- Supabase `getMinSeq()` 异常：静默返回 0。
- HUKS `abortSession` 失败：静默忽略。
- 页面加载失败：只日志，没有应用自定义错误页。
