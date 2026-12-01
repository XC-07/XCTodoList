# 云同步操作记录 JSON 类型

## 1. 总览

当前桌面端与鸿蒙端使用同一套 v5 op-log 协议。

| 项目 | 当前值 |
|---|---|
| 操作表 | `public.tasks_op` |
| 操作类型 | `add`、`update`、`delete`、`settings` |
| 写入方式 | `POST /rest/v1/tasks_op` |
| 请求体 | JSON 数组，每批最多 100 条 |
| 幂等键 | `(uid, op_id)` |
| 拉取方式 | `GET /rest/v1/tasks_op?uid=eq.{uid}&seq=gt.{cursor}&order=seq.asc&limit=500` |
| 服务端顺序 | `seq` 自增 |
| 冲突裁决 | 先比较 `client_ts`，相同时按 `device_id` 字典序 |
| 任务载荷 | 短键 JSON |
| 检查点表 | `public.sync_checkpoint` |

`tasks_op` 表中的一行：

```json
{
  "seq": 12345,
  "uid": "3b0586da-c89b-423f-9ce4-a27b4a172a15",
  "op_id": "550e8400-e29b-41d4-a716-446655440000",
  "type": "update",
  "task_id": "550e8400-e29b-41d4-a716-446655440001",
  "payload": {
    "t": "提交月报",
    "u": 1795555200000
  },
  "client_ts": 1795555200000,
  "device_id": "550e8400-e29b-41d4-a716-446655440002",
  "server_ts": "2026-11-25T12:00:00Z"
}
```

字段说明：

| 字段 | JSON 类型 | 必填 | 来源 | 说明 |
|---|---|---|---|---|
| `seq` | number / bigint | 服务端生成 | Supabase | 全局自增序号，只用于拉取顺序和游标，不参与任务冲突裁决 |
| `uid` | string / UUID | 是 | 客户端补入 | Supabase Auth 用户 ID |
| `op_id` | string / UUID | 是 | 客户端生成 | 一次操作的唯一 ID；重试沿用原值 |
| `type` | string | 是 | 客户端生成 | 只能是 `add`、`update`、`delete`、`settings` |
| `task_id` | string \| null | 是 | 客户端生成 | 任务 ID；`settings` 为 `null` |
| `payload` | object | 是 | 客户端生成 | 操作载荷，结构由 `type` 决定 |
| `client_ts` | number | 是 | 客户端生成 | 设备时钟的 Unix 毫秒时间戳 |
| `device_id` | string / UUID | 是 | 客户端生成 | 安装时生成并持久化的设备 ID |
| `server_ts` | string / ISO 8601 | 服务端生成 | Supabase | 服务端写入时间 |

客户端推送时只发送：

```ts
interface TasksOpInsert {
  uid: string;
  op_id: string;
  type: "add" | "update" | "delete" | "settings";
  task_id: string | null;
  payload: Record<string, unknown>;
  client_ts: number;
  device_id: string;
}
```

---

## 2. `add`：新增任务

规则：

- `task_id` 是非空字符串。
- `task_id === payload.i`。
- `payload` 是完整任务对象，包含全部必填短键。
- `client_ts === payload.u`。
- 目标设备没有该任务时插入；已存在时在 LWW 守卫通过后按字段覆盖。
- 如果目标设备存在更新的删除墓碑，旧 `add` 会被拒绝。

示例：

```json
{
  "uid": "3b0586da-c89b-423f-9ce4-a27b4a172a15",
  "op_id": "550e8400-e29b-41d4-a716-446655440010",
  "type": "add",
  "task_id": "550e8400-e29b-41d4-a716-446655440011",
  "payload": {
    "i": "550e8400-e29b-41d4-a716-446655440011",
    "t": "提交月报",
    "s": null,
    "o": false,
    "c": 1795555200000,
    "u": 1795555200000,
    "d": "2026-11-30T18:00",
    "n": "包含本月销售数据",
    "p": "high",
    "g": ["工作", "重要"],
    "q": 12
  },
  "client_ts": 1795555200000,
  "device_id": "550e8400-e29b-41d4-a716-446655440002"
}
```

---

## 3. `update`：修改任务

规则：

- `task_id` 是非空字符串。
- `payload` 只包含发生变化的任务字段，并始终包含 `u`。
- 未出现在 `payload` 中的字段保持不变。
- `payload` 中值为 `null` 的字段表示从任务 packed 对象中删除该字段，恢复端会使用该字段的默认值。
- 当前业务流程不通过 `update` 修改任务 ID，因此正常 `payload` 不包含 `i`。
- `client_ts === payload.u`。
- 目标设备不存在该任务时跳过。
- 必须先通过 LWW/墓碑守卫。

示例：修改标题、优先级并清空截止时间：

```json
{
  "uid": "3b0586da-c89b-423f-9ce4-a27b4a172a15",
  "op_id": "550e8400-e29b-41d4-a716-446655440020",
  "type": "update",
  "task_id": "550e8400-e29b-41d4-a716-446655440011",
  "payload": {
    "t": "提交月度报告",
    "p": "medium",
    "d": null,
    "u": 1795558800000
  },
  "client_ts": 1795558800000,
  "device_id": "550e8400-e29b-41d4-a716-446655440002"
}
```

示例：修改标签、完成状态并记录完成时间：

```json
{
  "uid": "3b0586da-c89b-423f-9ce4-a27b4a172a15",
  "op_id": "550e8400-e29b-41d4-a716-446655440021",
  "type": "update",
  "task_id": "550e8400-e29b-41d4-a716-446655440011",
  "payload": {
    "g": ["工作"],
    "o": true,
    "f": 1795558900000,
    "u": 1795558900000
  },
  "client_ts": 1795558900000,
  "device_id": "550e8400-e29b-41d4-a716-446655440002"
}
```

`update.payload` 的完整 TypeScript 表达：

```ts
type TaskPackedKey =
  | "i" | "t" | "s" | "o" | "c" | "u" | "q"
  | "d" | "n" | "p" | "g" | "r" | "w"
  | "f" | "x" | "y";

interface TaskUpdatePayload {
  u: number;
  t?: string;
  s?: string | null;
  o?: boolean;
  q?: number | null;
  d?: string | null;
  n?: string | null;
  p?: "high" | "medium" | "low" | null;
  g?: string[] | null;
  r?: "daily" | "weekly" | null;
  w?: number[] | null;
  f?: number | null;
  x?: string | null;
  y?: string | null;
}
```

正常生成的 `update` 不包含 `i`、`c`；它们只在任务创建时确定。

---

## 4. `delete`：删除任务

规则：

- `task_id` 是非空字符串。
- `payload` 始终是空对象 `{}`。
- 删除时间记录在 `client_ts`。
- 删除墓碑不放在 `delete.payload` 中，而是写入检查点的 `snapshot.taskMeta`。
- 删除时间必须不小于当前时间，并大于该任务已有的 LWW 时间。
- 任务已不存在时，只要 LWW 守卫通过，仍会写入持久墓碑。

示例：

```json
{
  "uid": "3b0586da-c89b-423f-9ce4-a27b4a172a15",
  "op_id": "550e8400-e29b-41d4-a716-446655440030",
  "type": "delete",
  "task_id": "550e8400-e29b-41d4-a716-446655440011",
  "payload": {},
  "client_ts": 1795560000000,
  "device_id": "550e8400-e29b-41d4-a716-446655440002"
}
```

删除后，该任务在检查点中的元数据可能为：

```json
{
  "550e8400-e29b-41d4-a716-446655440011": [
    1795560000000,
    "550e8400-e29b-41d4-a716-446655440002",
    true
  ]
}
```

---

## 5. `settings`：同步设置

规则：

- `task_id` 始终为 `null`。
- `payload` 是完整的同步设置子集，不是只包含变更字段。
- `client_ts === payload.modified`。
- 接收端只在远端 `modified` 大于本地 `modified` 时应用；`modified` 缺失或为 `0` 时按无时间戳处理。
- 仅设置内容变化时生成，单改 `modified` 不生成操作。

示例：

```json
{
  "uid": "3b0586da-c89b-423f-9ce4-a27b4a172a15",
  "op_id": "550e8400-e29b-41d4-a716-446655440040",
  "type": "settings",
  "task_id": null,
  "payload": {
    "theme": "dark",
    "sortMode": "due",
    "sound": true,
    "notifications": true,
    "style": "soft",
    "accent": "ocean",
    "modified": 1795561000000
  },
  "client_ts": 1795561000000,
  "device_id": "550e8400-e29b-41d4-a716-446655440002"
}
```

设置字段：

| 字段 | JSON 类型 | 必填 | 合法值 |
|---|---|---|---|
| `theme` | string | 是 | `light`、`dark` |
| `sortMode` | string | 是 | `due`、`priority`、`manual` |
| `sound` | boolean | 是 | `true`、`false` |
| `notifications` | boolean | 是 | `true`、`false` |
| `style` | string | 是 | `things`、`soft` |
| `accent` | string | 是 | 当前风格色板 ID，见下表 |
| `modified` | number | 是 | Unix 毫秒时间戳 |

`style = "things"` 时：

```text
blue, indigo, purple, pink, red, orange, yellow, green, teal, brown
```

`style = "soft"` 时：

```text
violet, sunset, ocean, mint, amber, rose
```

TypeScript 定义：

```ts
interface SettingsPayload {
  theme: "light" | "dark";
  sortMode: "due" | "priority" | "manual";
  sound: boolean;
  notifications: boolean;
  style: "things" | "soft";
  accent: string;
  modified: number;
}
```

不同步的设置：

- `closeBehavior`：仅桌面本地设置。
- AI 密钥：仅本机安全存储。
- 登录账号、访问令牌、刷新令牌。
- 本地历史快照、撤销记录、提醒调度状态。
- 全局标签列表：标签直接保存在任务的 `g` 字段中，没有独立标签表或标签操作类型。

---

## 6. 任务短键 JSON 完整字段

`add.payload`、`update.payload`、检查点 `snapshot.tasks[]` 都使用以下短键。

| 短键 | 长键 | JSON 类型 | `add` 必填 | 说明 |
|---|---|---|---|---|
| `i` | `id` | string | 是 | 任务 ID |
| `t` | `title` | string | 是 | 任务标题 |
| `s` | `start` | string \| null | 是 | 开始日期，格式通常为 `YYYY-MM-DD`；始终存在 |
| `o` | `done` | boolean | 是 | 是否完成 |
| `c` | `createdAt` | number | 是 | 创建时间，Unix 毫秒 |
| `u` | `updatedAt` | number | 是 | 最后修改时间，Unix 毫秒 |
| `q` | `ord` | number | 否 | 手动排序序号；旧任务可能没有 |
| `d` | `due` | string | 否 | 非空截止时间；通常为 `YYYY-MM-DDTHH:mm` |
| `n` | `note` | string | 否 | 非空备注 |
| `p` | `priority` | string | 否 | `high`、`medium`、`low`；`none` 时省略 |
| `g` | `tags` | string[] | 否 | 非空标签数组；读取时会去重并过滤非字符串 |
| `r` | `repeat` | string | 否 | `daily`、`weekly`；`none` 时省略 |
| `w` | `repeatDays` | number[] | 否 | 星期数组，整数 `0` 到 `6`，`0` 为周日；仅周重复且非空时发送 |
| `f` | `completedAt` | number \| null | 否 | 完成时间；未完成时省略 |
| `x` | `generatedFrom` | string \| null | 否 | 生成该任务的上一期任务 ID |
| `y` | `generatedNextId` | string \| null | 否 | 完成当前任务时生成的下一期任务 ID |

TypeScript 定义：

```ts
type TaskPriority = "high" | "medium" | "low";
type TaskRepeat = "daily" | "weekly";

interface TaskPacked {
  i: string;
  t: string;
  s: string | null;
  o: boolean;
  c: number;
  u: number;
  q?: number;
  d?: string;
  n?: string;
  p?: TaskPriority;
  g?: string[];
  r?: TaskRepeat;
  w?: number[];
  f?: number;
  x?: string;
  y?: string;
}
```

省略规则：

- `due` 为 `null` 或空字符串时不发送 `d`。
- `note` 为空时不发送 `n`。
- `priority = "none"` 时不发送 `p`。
- `tags` 为空时不发送 `g`。
- `repeat = "none"` 时不发送 `r`，也不发送 `w`。
- `repeatDays` 为空时不发送 `w`。
- `completedAt = null` 时不发送 `f`。
- `generatedFrom = null` 或空字符串时不发送 `x`。
- `generatedNextId = null` 或空字符串时不发送 `y`。
- `ord = null` 或不合法时不发送 `q`。

### 6.1 完整任务示例

```json
{
  "i": "550e8400-e29b-41d4-a716-446655440011",
  "t": "每周写周报",
  "s": "2026-11-23",
  "o": false,
  "c": 1795488000000,
  "u": 1795555200000,
  "q": 3,
  "d": "2026-11-27T18:00",
  "n": "整理本周进度和下周计划",
  "p": "high",
  "g": ["工作", "每周"],
  "r": "weekly",
  "w": [5],
  "f": null,
  "x": "550e8400-e29b-41d4-a716-446655440099",
  "y": null
}
```

实际上传时，值为 `null` 的可选字段会被省略：

```json
{
  "i": "550e8400-e29b-41d4-a716-446655440011",
  "t": "每周写周报",
  "s": "2026-11-23",
  "o": false,
  "c": 1795488000000,
  "u": 1795555200000,
  "q": 3,
  "d": "2026-11-27T18:00",
  "n": "整理本周进度和下周计划",
  "p": "high",
  "g": ["工作", "每周"],
  "r": "weekly",
  "w": [5],
  "x": "550e8400-e29b-41d4-a716-446655440099"
}
```

### 6.2 缺失字段的读取默认值

| 长键 | 缺失或非法时 |
|---|---|
| `id` | 本地生成新 ID；云端 `add` 最终要求有效 ID |
| `title` | `未命名任务` |
| `start` | `null` |
| `due` | `null` |
| `done` | `false` |
| `note` | 空字符串 |
| `priority` | `none` |
| `tags` | `[]` |
| `repeat` | `none` |
| `repeatDays` | `[]` |
| `createdAt` | 当前时间 |
| `updatedAt` | 回退到 `createdAt` |
| `completedAt` | `null` |
| `generatedFrom` | `null` |
| `generatedNextId` | `null` |
| `ord` | `null`，加载旧数据时可能补数组位置 |

### 6.3 旧格式兼容

当前客户端只产生短键 JSON。

读取端同时兼容旧的长键任务对象：

```json
{
  "id": "task-1",
  "title": "旧任务",
  "start": null,
  "due": "2026-11-30T18:00",
  "done": false,
  "note": "",
  "priority": "none",
  "tags": [],
  "repeat": "none",
  "repeatDays": [],
  "createdAt": 1795488000000,
  "completedAt": null,
  "generatedFrom": null,
  "generatedNextId": null,
  "updatedAt": 1795488000000,
  "ord": 0
}
```

鸿蒙读取端额外兼容这些旧别名：

| 旧字段 | 标准字段 |
|---|---|
| `notes` | `note` |
| `dueDate` | `due` |
| `startDate` | `start` |
| `completed` | `done` |

短键与长键同时存在时，短键优先。

---

## 7. 检查点快照 JSON

检查点不是 `tasks_op` 的一种 `type`，但会同步完整任务、设置和墓碑到云端。

写入：

```http
POST /rest/v1/sync_checkpoint?on_conflict=uid
Prefer: resolution=merge-duplicates
```

请求体：

```json
{
  "uid": "3b0586da-c89b-423f-9ce4-a27b4a172a15",
  "seq": 1894,
  "snapshot": {
    "tasks": [
      {
        "i": "550e8400-e29b-41d4-a716-446655440011",
        "t": "提交月报",
        "s": null,
        "o": false,
        "c": 1795555200000,
        "u": 1795555200000,
        "d": "2026-11-30T18:00",
        "p": "high",
        "g": ["工作"],
        "q": 12
      }
    ],
    "settings": {
      "theme": "dark",
      "sortMode": "due",
      "sound": true,
      "notifications": true,
      "style": "soft",
      "accent": "ocean",
      "modified": 1795561000000
    },
    "taskMeta": {
      "550e8400-e29b-41d4-a716-446655440011": [
        1795555200000,
        "550e8400-e29b-41d4-a716-446655440002"
      ],
      "550e8400-e29b-41d4-a716-446655440099": [
        1795560000000,
        "550e8400-e29b-41d4-a716-446655440002",
        true
      ]
    }
  }
}
```

字段：

| 字段 | JSON 类型 | 说明 |
|---|---|---|
| `uid` | string / UUID | 用户 ID |
| `seq` | number / bigint | 当前已消费的流水游标 |
| `snapshot.tasks` | TaskPacked[] | 当前任务全量短键快照 |
| `snapshot.settings` | SettingsPayload | 当前同步设置 |
| `snapshot.taskMeta` | object | 任务 ID 到 LWW 元数据的映射 |

`taskMeta` 的值只有两种形状：

```ts
type OpMetaSnapshot =
  | [clientTs: number, deviceId: string]
  | [clientTs: number, deviceId: string, deleted: true];
```

规则：

- 两项数组：普通任务 LWW 基线。
- 三项数组：第三项必须为 `true`，表示删除墓碑。
- `clientTs` 必须是有限且非负的数字。
- `deviceId` 必须是字符串。
- `__proto__`、`prototype`、`constructor` 三个任务 ID 不会写入快照元数据。
- 墓碑可以对应已经不在 `snapshot.tasks` 中的任务。

TypeScript 定义：

```ts
interface CheckpointSnapshot {
  tasks: TaskPacked[];
  settings: SettingsPayload;
  taskMeta: Record<
    string,
    [number, string] | [number, string, true]
  >;
}

interface CheckpointInsert {
  uid: string;
  seq: number;
  snapshot: CheckpointSnapshot;
}
```

---

## 8. 其他云端 JSON：不属于操作类型

以下两张表也同步 JSON，但不使用 `type`，不是 `tasks_op` 操作。

### 8.1 `sync_state` 门铃

```json
{
  "uid": "3b0586da-c89b-423f-9ce4-a27b4a172a15",
  "at": 1795562000000
}
```

| 字段 | JSON 类型 | 说明 |
|---|---|---|
| `uid` | string / UUID | 用户 ID |
| `at` | number | 触发时间，Unix 毫秒 |

用途：通知其他设备来拉取新操作，不承载业务数据。

### 8.2 `sync_cursor` 每设备游标

```json
{
  "uid": "3b0586da-c89b-423f-9ce4-a27b4a172a15",
  "device_id": "550e8400-e29b-41d4-a716-446655440002",
  "last_seq": 1894,
  "updated_at": "2026-11-25T12:20:00Z"
}
```

| 字段 | JSON 类型 | 说明 |
|---|---|---|
| `uid` | string / UUID | 用户 ID |
| `device_id` | string / UUID | 设备 ID |
| `last_seq` | number / bigint | 该设备已消费到的操作序号 |
| `updated_at` | string / ISO 8601 | 游标更新时间 |

---

## 9. 操作生成规则

| 类型 | `task_id` | `payload` | `client_ts` |
|---|---|---|---|
| `add` | 新任务 ID | 完整 `TaskPacked` | `payload.u` |
| `update` | 被修改任务 ID | 变更字段 + `u` | `payload.u` |
| `delete` | 被删除任务 ID | `{}` | 单调递增的删除时间 |
| `settings` | `null` | 完整 `SettingsPayload` | `payload.modified` |

删除时间计算：

```text
桌面：
tombTs = max(Date.now(), previousTaskMetaTs + 1)

鸿蒙：
tombTs = max(
  Date.now(),
  localDeletionTs,
  previousTaskMetaTs + 1
)
```

LWW 判定：

```text
新操作通过条件：
  op.client_ts > meta.clientTs
  或
  op.client_ts === meta.clientTs 且 op.device_id > meta.deviceId
```

`seq` 更大不代表任务内容更新。

---

## 10. 回放规则

| 情况 | 处理 |
|---|---|
| `add`，任务不存在 | LWW 通过后插入 |
| `add`，任务已存在 | LWW 通过后覆盖字段并重新规范化 |
| `add`，存在更新墓碑 | LWW 不通过则跳过 |
| `update`，任务不存在 | 跳过 |
| `update`，任务存在 | 合并非 `null` 字段；`null` 删除对应 packed 字段 |
| `delete`，任务存在 | LWW 通过后删除 |
| `delete`，任务不存在 | LWW 通过后仍写墓碑 |
| `settings` | 远端 `modified` 更大时应用 |
| 未知 `type` | 忽略 |
| 重复 `op_id` | 跳过 |
| 回放期间产生的本地保存 | 不再次生成操作，避免同步回环 |

---

## 11. 完整联合类型

```ts
type CloudOpType = "add" | "update" | "delete" | "settings";

interface CloudOpInsert {
  uid: string;
  op_id: string;
  type: CloudOpType;
  task_id: string | null;
  payload: TaskPacked | TaskUpdatePayload | Record<string, never> | SettingsPayload;
  client_ts: number;
  device_id: string;
}

interface CloudOpRow extends Omit<CloudOpInsert, "payload"> {
  seq: number;
  server_ts: string;
  payload: Record<string, unknown>;
}
```

按 `type` 收窄后的约束：

```ts
type AddOp = CloudOpInsert & {
  type: "add";
  task_id: string;
  payload: TaskPacked;
};

type UpdateOp = CloudOpInsert & {
  type: "update";
  task_id: string;
  payload: TaskUpdatePayload;
};

type DeleteOp = CloudOpInsert & {
  type: "delete";
  task_id: string;
  payload: Record<string, never>;
};

type SettingsOp = CloudOpInsert & {
  type: "settings";
  task_id: null;
  payload: SettingsPayload;
};

type CloudTaskOrSettingsOp = AddOp | UpdateOp | DeleteOp | SettingsOp;
```

---

## 12. 源码依据

桌面端：

- `app.js:2269-2301`：任务短键映射、`packTask`、`unpackTask`
- `app.js:2850-2860`：同步设置子集
- `app.js:2931-2943`：操作信封
- `app.js:2945-2988`：`add`、`update`、`delete` 生成规则
- `app.js:3006-3027`：`tasks_op` 推送行
- `app.js:3075-3141`：操作回放
- `app.js:3173-3194`：检查点结构
- `todo-core.js:54-109`：墓碑元数据规范化和检查点恢复
- `.trae/documents/v5-oplog-google-login-plan.md:43-91`：数据库字段和约束

鸿蒙端：

- `TodoList/entry/src/main/ets/model/TaskModel.ets:12-31`：完整任务字段
- `TodoList/entry/src/main/ets/model/TaskModel.ets:138-197`：短键任务结构和打包
- `TodoList/entry/src/main/ets/model/TaskModel.ets:239-264`：长键和旧别名读取
- `TodoList/entry/src/main/ets/model/TaskModel.ets:279-377`：操作记录、墓碑元数据
- `TodoList/entry/src/main/ets/model/SettingsModel.ets:8-20`：设置字段
- `TodoList/entry/src/main/ets/model/SettingsModel.ets:52-74`：色板 ID
- `TodoList/entry/src/main/ets/data/CloudSyncService.ets:406-484`：设置应用和序列化
- `TodoList/entry/src/main/ets/data/CloudSyncService.ets:614-728`：四类操作生成
- `TodoList/entry/src/main/ets/data/CloudSyncService.ets:761-817`：`tasks_op` 推送行
- `TodoList/entry/src/main/ets/data/CloudSyncService.ets:933-1023`：设置和任务操作回放
- `TodoList/entry/src/main/ets/data/CloudSyncService.ets:1139-1171`：检查点结构
- `TodoList/entry/src/main/ets/data/SupabaseService.ets:108-221`：操作推送和拉取字段
