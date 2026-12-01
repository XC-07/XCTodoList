"use strict";

const test = require("node:test");
const assert = require("node:assert/strict");
const core = require("../todo-core.js");

function pack(task) {
  return {
    i: task.id,
    t: task.title,
    s: task.start,
    o: task.done,
    c: task.createdAt,
    u: task.updatedAt || task.createdAt,
    ...(typeof task.ord === "number" ? { q: task.ord } : {}),
    ...(task.due ? { d: task.due } : {}),
    ...(task.note ? { n: task.note } : {}),
    ...(Number.isFinite(task.completedAt) ? { f: task.completedAt } : {}),
  };
}

function makeTask(id = "task-1") {
  return {
    id,
    title: "首条任务",
    start: null,
    due: null,
    done: false,
    note: "",
    createdAt: 100,
    updatedAt: 100,
    ord: 0,
  };
}

function baseline(tasks) {
  return new Map(tasks.map((task) => [task.id, JSON.stringify(pack(task))]));
}

test("空基线新增首条任务产生 add，随后保存不产生回声", () => {
  const tasks = [makeTask()];
  const first = core.diffTaskSignatures(new Map(), tasks, pack, 500);
  assert.deepEqual(first.added, ["task-1"]);
  assert.deepEqual(first.changed, []);
  assert.deepEqual(first.removed, []);
  assert.equal(tasks[0].updatedAt, 500);
  assert.equal(first.next.get("task-1"), JSON.stringify(pack(tasks[0])));

  const second = core.diffTaskSignatures(first.next, tasks, pack, 900);
  assert.deepEqual(second.added, []);
  assert.deepEqual(second.changed, []);
  assert.deepEqual(second.removed, []);
  assert.equal(tasks[0].updatedAt, 500);
});

test("冷启动加载已有任务时以真实基线比对，不产生全量 add", () => {
  const tasks = [makeTask("a"), makeTask("b")];
  const previous = baseline(tasks);
  const delta = core.diffTaskSignatures(previous, tasks, pack, 500);
  assert.deepEqual(delta.added, []);
  assert.deepEqual(delta.changed, []);
  assert.deepEqual(delta.removed, []);
  assert.equal(tasks[0].updatedAt, 100);
});

test("空基线之后的更新和删除仍分别产生 changed/removed", () => {
  const tasks = [makeTask("a"), makeTask("b")];
  const previous = baseline(tasks);
  tasks[0].title = "已修改";
  tasks.pop();
  const delta = core.diffTaskSignatures(previous, tasks, pack, 700);
  assert.deepEqual(delta.added, []);
  assert.equal(delta.changed.length, 1);
  assert.equal(delta.changed[0].id, "a");
  assert.equal(delta.changed[0].oldPack.t, "首条任务");
  assert.deepEqual(delta.removed, ["b"]);
});

test("纯排序只记录 ord，不污染内容 updatedAt", () => {
  const tasks = [makeTask("a"), makeTask("b")];
  tasks[0].ord = 0;
  tasks[1].ord = 1;
  const previous = baseline(tasks);
  tasks.reverse();
  tasks[0].ord = 0;
  tasks[1].ord = 1;
  const delta = core.diffTaskSignatures(previous, tasks, pack, 500);
  assert.deepEqual(delta.changed.map((change) => change.id).sort(), ["a", "b"]);
  assert.equal(tasks[0].updatedAt, 100);
  assert.equal(tasks[1].updatedAt, 100);
});

test("内容与排序同时变化时仍盖内容 updatedAt", () => {
  const tasks = [makeTask("a"), makeTask("b")];
  tasks[0].ord = 0;
  tasks[1].ord = 1;
  const previous = baseline(tasks);
  tasks.reverse();
  tasks[0].ord = 0;
  tasks[1].ord = 1;
  tasks[1].title = "已修改";
  const delta = core.diffTaskSignatures(previous, tasks, pack, 500);
  assert.equal(delta.changed.length, 2);
  assert.equal(tasks[0].updatedAt, 100);
  assert.equal(tasks[1].updatedAt, 500);
});

test("排序 op 与内容 op 同序折叠，互不干扰（v6 无 LWW 豁免）", () => {
  const tasks = [makeTask("a"), makeTask("b"), makeTask("c")];
  const ctx = { packTask: pack, unpackTask: (v) => unpack(v), now: 999 };
  const state = { tasks: tasks.slice(), settings: {} };
  assert.equal(core.applyOp(state, { t: "set", id: "c", patch: { q: 0 } }, ctx), true);
  assert.equal(state.tasks[2].ord, 0);
  assert.equal(state.tasks[2].updatedAt, 100); // 纯排序不动内容
  assert.equal(state.tasks[2].title, "首条任务");
  assert.equal(core.applyOp(state, { t: "set", id: "c", patch: { t: "新内容" } }, ctx), true);
  assert.equal(state.tasks[2].title, "新内容");
  assert.equal(state.tasks[2].ord, 0); // 内容操作不碰排序
});

test("稳定签名忽略对象键顺序但保留数组顺序和实际值", () => {
  const first = { i: "a", t: "任务", s: null, o: false, c: 100, u: 100, g: ["x", "y"] };
  const reordered = { g: ["x", "y"], u: 100, c: 100, o: false, s: null, t: "任务", i: "a" };
  assert.equal(core.stableTaskSignature(first), core.stableTaskSignature(reordered));
  assert.notEqual(core.stableTaskSignature(first), core.stableTaskSignature({ ...reordered, t: "已修改" }));
  assert.notEqual(core.stableTaskSignature(first), core.stableTaskSignature({ ...reordered, g: ["y", "x"] }));
});

/* ---- v6 折叠引擎测试向量（§9 红线：两端 apply 必须通过这些同一向量） ---- */

// 与 app.js unpackTask 同构的还原：短键 → 长键 + 默认值
function unpack(v) {
  const keys = { i: "id", t: "title", s: "start", d: "due", o: "done", n: "note", p: "priority", g: "tags", r: "repeat", w: "repeatDays", c: "createdAt", u: "updatedAt", q: "ord", f: "completedAt", x: "generatedFrom", y: "generatedNextId" };
  const out = { title: "未命名任务", start: null, due: null, done: false, note: "", priority: "none", tags: [], repeat: "none", repeatDays: [], ord: null, createdAt: 0, updatedAt: 0, completedAt: null, generatedFrom: null, generatedNextId: null };
  for (const k in v) out[keys[k] || k] = v[k];
  return out;
}
const FOLD_CTX = { packTask: pack, unpackTask: unpack, now: 5000 };

test("v6 向量：set 覆盖存在字段、null 删除字段、未知键忽略", () => {
  const tasks = [makeTask("a")];
  const state = core.foldOps([
    { t: "set", id: "a", patch: { t: "改名", n: null, z: 1 } },
  ], { tasks }, FOLD_CTX);
  assert.equal(state.tasks.length, 1);
  assert.equal(state.tasks[0].title, "改名");
  assert.equal(state.tasks[0].note, ""); // n:null → 字段删除 → 解包补默认值
});

test("v6 向量：set 缺任务即新建（追加尾部）；del 删除；del 不存在幂等无害", () => {
  const tasks = [makeTask("a")];
  const state = core.foldOps([
    { t: "set", id: "b", patch: { i: "b", t: "新任务", c: 100, u: 100 } },
    { t: "del", id: "a" },
    { t: "del", id: "a" }, // 重复删除：跳过，不报错
  ], { tasks: tasks.slice() }, FOLD_CTX);
  // 引擎不排序（顺序收敛由两端 sortTasksByOrd 负责），新建任务追加在尾部
  assert.deepEqual(state.tasks.map((t) => t.id), ["b"]);
  assert.equal(state.tasks[0].title, "新任务");
});

test("v6 向量：完成态规则——patch.o=true 缺 f 时补 now，取消完成只写 o=false", () => {
  const tasks = [makeTask("a")];
  const state = core.foldOps([
    { t: "set", id: "a", patch: { o: true } },
  ], { tasks: tasks.slice() }, FOLD_CTX);
  assert.equal(state.tasks[0].done, true);
  assert.equal(state.tasks[0].completedAt, 5000);
  assert.equal(state.tasks[0].id, "a");
  const undone = core.foldOps([
    { t: "set", id: "a", patch: { o: false } },
  ], { tasks: state.tasks }, FOLD_CTX);
  assert.equal(undone.tasks[0].done, false);
  assert.equal(undone.tasks[0].completedAt, 5000); // f 保留由 patch 本身决定，引擎不额外清理
});

test("v6 向量：按序折叠天然删除赢，迟到旧 set 不会复活已删任务（只要顺序如此）", () => {
  const tasks = [makeTask("a")];
  const state = core.foldOps([
    { t: "set", id: "a", patch: { t: "第一次改名" } },
    { t: "del", id: "a" },
    { t: "set", id: "a", patch: { t: "更早发出的改名" } }, // seq 更大 → 后折 → 重建（v6 语义：后到即最新）
  ], { tasks: tasks.slice() }, FOLD_CTX);
  assert.deepEqual(state.tasks.map((t) => t.id), ["a"]);
  assert.equal(state.tasks[0].title, "更早发出的改名");
});

test("v6 向量：settings op 走 applySettings 回调，逐键覆盖", () => {
  const applied = {};
  const ctx = { ...FOLD_CTX, applySettings: (target, patch) => { Object.assign(applied, patch); return true; } };
  core.foldOps([{ t: "settings", patch: { theme: "dark" } }], { tasks: [], settings: { theme: "light" } }, ctx);
  assert.deepEqual({ ...applied }, { theme: "dark" });
});

test("v6.3 向量：order op 整体重排；ids 里未知 id 跳过；未列出的保持相对次序排末尾；ord 镜像下标", () => {
  const tasks = [makeTask("a"), makeTask("b"), makeTask("c")];
  tasks[0].ord = 0; tasks[1].ord = 1; tasks[2].ord = 2;
  const state = core.foldOps([
    { t: "order", ids: ["c", "ghost", "a"] },
  ], { tasks: tasks.slice() }, FOLD_CTX);
  assert.deepEqual(state.tasks.map((t) => t.id), ["c", "a", "b"]);
  assert.deepEqual(state.tasks.map((t) => t.ord), [0, 1, 2]);
});

test("v6.3 向量：order 之后再新建追加尾部，下一条 order 重新收敛；非法 ids 忽略", () => {
  const tasks = [makeTask("a"), makeTask("b")];
  let state = core.foldOps([
    { t: "order", ids: ["b", "a"] },
    { t: "set", id: "c", patch: { i: "c", t: "新任务", c: 100, u: 100 } },
    { t: "order", ids: "不是数组" }, // 载荷异常：越过不报错
  ], { tasks: tasks.slice() }, FOLD_CTX);
  assert.deepEqual(state.tasks.map((t) => t.id), ["b", "a", "c"]);
  state = core.foldOps([
    { t: "order", ids: ["c", "b", "a"] },
  ], { tasks: state.tasks }, FOLD_CTX);
  assert.deepEqual(state.tasks.map((t) => t.id), ["c", "b", "a"]);
  assert.deepEqual(state.tasks.map((t) => t.ord), [0, 1, 2]);
});

test("v6 兼容映射：旧 add/update/delete/settings 行折成 set/del/settings", () => {
  assert.deepEqual(core.mapLegacyRow({ type: "add", task_id: "a", payload: { t: "任务", u: 123 } }),
    { t: "set", id: "a", patch: { t: "任务", u: 123 } });
  assert.deepEqual(core.mapLegacyRow({ type: "update", task_id: "a", payload: { t: "改", u: 123, q: 2 } }),
    { t: "set", id: "a", patch: { t: "改", q: 2 } }); // update 去掉 u 元数据键
  assert.deepEqual(core.mapLegacyRow({ type: "delete", task_id: "a", payload: {} }),
    { t: "del", id: "a" });
  assert.deepEqual(core.mapLegacyRow({ type: "settings", task_id: null, payload: { theme: "dark" } }),
    { t: "settings", patch: { theme: "dark" } });
  assert.equal(core.mapLegacyRow({ type: "unknown", task_id: "a", payload: {} }), null);
  assert.equal(core.mapLegacyRow(null), null);
});

test("导入接受 v3 压缩字段信封和旧明文任务数组", () => {
  const packed = { app: "todolist", v: 3, at: new Date().toISOString(), tasks: [pack(makeTask())] };
  assert.deepEqual(core.validateArchive(packed), packed.tasks);
  assert.deepEqual(core.validateArchive([makeTask()]), [makeTask()]);
});

test("导入拒绝错误信封、非数组 tasks 和超量任务", () => {
  assert.throws(() => core.validateArchive({ v: 3, tasks: [] }), /信封/);
  assert.throws(() => core.validateArchive({ app: "todolist", v: 99, tasks: [] }), /版本/);
  assert.throws(() => core.validateArchive({ app: "todolist", v: 3, tasks: {} }), /任务数组/);
  assert.throws(
    () => core.validateArchive(Array.from({ length: core.MAX_IMPORT_TASKS + 1 }, () => makeTask())),
    /任务数量/
  );
});

test("导入校验字段类型、日期和枚举", () => {
  const invalid = [
    { ...makeTask(), done: "false" },
    { ...makeTask(), note: 12 },
    { ...makeTask(), tags: ["ok", 3] },
    { ...makeTask(), repeatDays: [0, 7] },
    { ...makeTask(), createdAt: null },
    { ...makeTask(), updatedAt: "100" },
    { ...makeTask(), ord: "0" },
    { ...makeTask(), priority: "urgent" },
    { ...makeTask(), repeat: "monthly" },
    { ...makeTask(), start: "2026-02-30" },
    { ...makeTask(), due: "2026-11-23T25:00" },
    { ...makeTask(), title: "" },
  ];
  for (const task of invalid) {
    assert.throws(() => core.validateArchive([task]), undefined, JSON.stringify(task));
  }
  const packed = pack(makeTask());
  packed.o = 0;
  assert.throws(() => core.validateArchive({ app: "todolist", v: 3, tasks: [packed] }), /布尔值/);
});

test("导入拒绝重复 ID 和非法对象字段", () => {
  assert.throws(() => core.validateArchive([makeTask("same"), makeTask("same")]), /重复任务 ID/);
  assert.throws(
    () => core.validateArchive({ app: "todolist", v: 3, tasks: [pack(makeTask("same")), { ...pack(makeTask("other")), i: "same" }] }),
    /重复任务 ID/
  );
  assert.throws(() => core.validateArchive([JSON.parse('{"id":"x","title":"x","__proto__":{}}')]), /非法字段/);
  assert.throws(
    () => core.validateArchive([{ ...makeTask("same"), i: "other" }]),
    /长短键名/
  );
});

test("云端令牌刷新只在账号代次、当前账号和原会话都一致时写回", () => {
  const input = {
    key: "account-a",
    generation: 3,
    currentGeneration: 3,
    sessionKey: "account-a",
    latestAcc: { sb: { userId: "user-a", refresh_token: "dummy-old-value" } },
    expectedUserId: "user-a",
    expectedRefreshToken: "dummy-old-value",
  };
  assert.equal(core.canCommitSbRefresh(input), true);
  assert.equal(core.canCommitSbRefresh({ ...input, currentGeneration: 4 }), false);
  assert.equal(core.canCommitSbRefresh({ ...input, sessionKey: "account-b" }), false);
  assert.equal(core.canCommitSbRefresh({ ...input, latestAcc: null }), false);
  assert.equal(core.canCommitSbRefresh({ ...input, expectedUserId: "user-b" }), false);
  assert.equal(core.canCommitSbRefresh({ ...input, expectedRefreshToken: "dummy-new-value" }), false);
});

test("账号快照只属于原代次、当前账号和同一云端用户", () => {
  const input = {
    key: "account-a",
    generation: 3,
    currentGeneration: 3,
    sessionKey: "account-a",
    latestAcc: { sb: { userId: "user-a", refresh_token: "old" } },
    expectedUserId: "user-a",
  };
  assert.equal(core.canCommitAccountSnapshot(input), true);
  assert.equal(core.canCommitAccountSnapshot({ ...input, currentGeneration: 4 }), false);
  assert.equal(core.canCommitAccountSnapshot({ ...input, sessionKey: "account-b" }), false);
  assert.equal(core.canCommitAccountSnapshot({ ...input, latestAcc: null }), false);
  assert.equal(core.canCommitAccountSnapshot({ ...input, expectedUserId: "user-b" }), false);
  // 同账号续期后的新令牌仍可接收头像/迁移标记，旧快照不能覆盖它。
  assert.equal(core.canCommitAccountSnapshot({
    ...input,
    latestAcc: { sb: { userId: "user-a", refresh_token: "new" } },
  }), true);
});

test("通知去重状态可跨重启解析，长回溯按截止时间去重", () => {
  const now = Date.parse("2026-11-23T12:00:00Z");
  const due = new Date(now - 2 * 86400000).toISOString();
  const task = { id: "a", title: "提醒", done: false, due };
  const state = core.parseNotifiedDue(JSON.stringify({ a: new Date(due).getTime() }));
  assert.equal(core.shouldNotifyTask(task, {}, now), true);
  assert.equal(core.shouldNotifyTask(task, state, now), false);
  assert.equal(core.shouldNotifyTask({ ...task, due: new Date(now - 86400000).toISOString() }, state, now), true);
  assert.equal(core.shouldNotifyTask({ ...task, done: true }, {}, now), false);
  assert.equal(core.shouldNotifyTask({ ...task, due: new Date(now - 8 * 86400000).toISOString() }, {}, now), false);
  assert.deepEqual(JSON.parse(JSON.stringify(core.parseNotifiedDue("not-json"))), {});
});

test("通知去重支持 __proto__ 任务 ID 且可持久化", () => {
  const now = Date.parse("2026-11-23T12:00:00Z");
  const due = new Date(now - 1000).toISOString();
  const task = { id: "__proto__", title: "特殊 ID", done: false, due };
  const state = core.parseNotifiedDue("{}");
  assert.equal(core.shouldNotifyTask(task, state, now), true);
  state[task.id] = new Date(due).getTime();
  assert.equal(core.shouldNotifyTask(task, state, now), false);
  const restored = core.parseNotifiedDue(JSON.stringify(state));
  assert.equal(restored[task.id], new Date(due).getTime());
  assert.equal(core.shouldNotifyTask(task, restored, now), false);
});
