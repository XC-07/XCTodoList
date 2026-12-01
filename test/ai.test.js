"use strict";

const test = require("node:test");
const assert = require("node:assert/strict");
const fs = require("node:fs");
const os = require("node:os");
const path = require("node:path");
const core = require("../todo-core.js");
const ai = require("../electron/ai.js");

function task(id = "task-1") {
  return {
    id,
    title: "提交周报",
    start: null,
    due: "2026-11-25T18:00",
    done: false,
    note: "包含本周进度",
    priority: "medium",
    tags: ["工作"],
    repeat: "none",
    repeatDays: [],
    createdAt: 100,
    completedAt: null,
    generatedFrom: null,
    generatedNextId: null,
    updatedAt: 100,
    ord: 0,
  };
}

function plan(actions, reply = "已整理") {
  return JSON.stringify({ reply, actions });
}

test("AI 计划可解析添加、修改、完成、删除和标签操作", () => {
  const tasks = [task(), task("task-2")];
  tasks[1].title = "买牛奶";
  tasks[1].tags = ["生活"];
  const result = core.validateAiPlan(plan([
    { type: "add_task", task: { title: "取快递", due: "2026-11-24T20:00", tags: ["生活"] } },
    { type: "update_task", task_id: "task-1", patch: { title: "提交月报", priority: "high" } },
    { type: "set_done", task_id: "task-2", done: true },
    { type: "rename_tag", from: "工作", to: "职场" },
    { type: "delete_tag", tag: "生活" },
  ]), tasks, 1000);
  assert.equal(result.actions.length, 5);
  assert.equal(result.actions[0].task.title, "取快递");
  assert.equal(result.actions[0].task.start, null);
  assert.equal(result.actions[1].before.title, "提交周报");
  assert.equal(result.actions[1].after.title, "提交月报");
  assert.equal(result.actions[2].before.done, false);
  assert.equal(result.actions[2].after.done, true);
  assert.equal(result.actions[3].count, 1);
  assert.equal(result.actions[4].count, 2);
});

test("AI 多任务兼容字符串化 action 且继续拒绝非法字段", () => {
  const actions = ["买菜", "做饭", "洗碗"].map((title) => JSON.stringify({ type: "add_task", task: { title } }));
  const result = core.validateAiPlan(plan(actions, "已添加"), [], 1000);
  assert.deepEqual(result.actions.map((action) => action.task.title), ["买菜", "做饭", "洗碗"]);
  assert.equal(result.reply, "已生成 3 项操作计划，等待你确认。");
  const invalid = JSON.stringify({ type: "add_task", task: { title: "测试", unknown: true } });
  assert.throws(() => core.validateAiPlan(plan([invalid]), []), /非法字段|未知字段/);
  assert.throws(() => core.parseAiPlan(plan(["不是 JSON"])), /第 1 项 AI 操作格式不正确/);
});

test("AI 修复多任务动作之间多余引号且不放松字段校验", () => {
  const action = (title) => JSON.stringify({ type: "add_task", task: { title } });
  const malformed = `{"reply":"已生成计划","actions":[${action("A")},"${action("B")}","${action("C")}","${action("D")}"]}`;
  const result = core.validateAiPlan(malformed, [], 1000);
  assert.deepEqual(result.actions.map((item) => item.task.title), ["A", "B", "C", "D"]);
  const invalid = `{"reply":"已生成计划","actions":[${action("A")},"${JSON.stringify({ type: "add_task", task: { title: "B", unknown: true } })}]}`;
  assert.throws(() => core.validateAiPlan(invalid, []), /非法字段|未知字段/);
});

test("AI 计划兼容整份双重 JSON 编码", () => {
  const inner = plan([{ type: "add_task", task: { title: "测试" } }], "已生成计划");
  const result = core.validateAiPlan(JSON.stringify(inner), [], 1000);
  assert.equal(result.actions[0].task.title, "测试");
});

test("AI 执行结果按动作类型汇总", () => {
  const added = core.validateAiPlan(plan([
    { type: "add_task", task: { title: "A" } },
    { type: "add_task", task: { title: "B" } },
  ]), [], 1000);
  assert.equal(core.aiExecutionReply(added), "已执行 2 项操作：新增任务 2 项。");
  const mixed = core.validateAiPlan(plan([
    { type: "set_done", task_id: "task-1", done: true },
    { type: "update_task", task_id: "task-2", patch: { title: "新标题" } },
  ]), [task(), task("task-2")], 1000);
  assert.equal(core.aiExecutionReply(mixed), "已执行 2 项操作：完成任务 1 项，修改任务 1 项。");
});

test("AI 纯总结允许空操作并保留回复", () => {
  const result = core.validateAiPlan(plan([], "今天有 2 项到期"), [task()], 1000);
  assert.deepEqual(result.actions, []);
  assert.equal(result.reply, "今天有 2 项到期");
});

test("AI 识别空计划误报执行且不干扰统计问答", () => {
  assert.equal(core.aiPlanClaimsExecutionWithoutActions("已为您添加任务“测试”", "添加测试"), true);
  assert.equal(core.aiPlanClaimsExecutionWithoutActions("已为您完成任务", "完成写周报"), true);
  assert.equal(core.aiPlanClaimsExecutionWithoutActions("已生成添加任务的计划，请确认", "添加测试"), true);
  assert.equal(core.aiPlanClaimsExecutionWithoutActions("当前任务统计：共 3 项", "添加测试"), true);
  assert.equal(core.aiPlanClaimsExecutionWithoutActions("请提供要删除的任务标题", "删除任务"), false);
  assert.equal(core.aiPlanClaimsExecutionWithoutActions("已完成的有 2 项", "统计已完成任务"), false);
  assert.equal(core.aiPlanClaimsExecutionWithoutActions("尚未执行，请补充截止时间", "添加测试"), false);
});

test("AI 计划可从代码围栏和前后说明中提取", () => {
  const json = plan([{ type: "add_task", task: { title: "写周报" } }], "已添加");
  const variants = [
    `\uFEFF${json}\u200B`,
    `这是操作计划：\n\`\`\`json\n${json}\n\`\`\`\n请确认。`,
    `我会这样安排：${json} 以上是计划。`,
    json.slice(0, -1),
    `${json.slice(0, -1)}"}`,
  ];
  for (const content of variants) {
    const result = core.parseAiPlan(content);
    assert.equal(result.reply, "已生成 1 项操作计划，等待你确认。");
    assert.equal(result.actions[0].task.title, "写周报");
  }
  assert.throws(() => core.parseAiPlan("抱歉，我没有生成 JSON。"), /格式无法识别/);
});

test("AI 计划拒绝编造 ID、重复操作同一任务和未知类型", () => {
  assert.throws(() => core.validateAiPlan(plan([{ type: "delete_task", task_id: "missing" }]), [task()]), /找不到/);
  assert.throws(() => core.validateAiPlan(plan([
    { type: "update_task", task_id: "task-1", patch: { title: "A" } },
    { type: "delete_task", task_id: "task-1" },
  ]), [task()]), /只能操作一项/);
  assert.throws(() => core.validateAiPlan(plan([{ type: "clear_all" }]), [task()]), /不受支持/);
  assert.throws(() => core.validateAiPlan(plan([{ type: "constructor" }]), [task()]), /不受支持/);
});

test("AI 计划根对象拒绝额外字段", () => {
  assert.throws(() => core.parseAiPlan('{"reply":"x","actions":[],"extra":true}'), /格式不正确/);
});

test("AI 任务校验日期、重复规则、字段长度和非法字段", () => {
  const invalid = [
    { title: "" },
    { title: "x", start: "2026-02-30" },
    { title: "x", due: "2026-11-24T25:00" },
    { title: "x", start: "2026-11-25", due: "2026-11-24T20:00" },
    { title: "x", repeat: "daily" },
    { title: "x", repeat: "weekly", due: "2026-11-24T20:00" },
    { title: "x", repeat: "weekly", due: "2026-11-24T20:00", repeatDays: [7] },
    { title: "x", priority: "urgent" },
    { title: "x", tags: ["ok", ""] },
    { title: "x", note: "x".repeat(501) },
    { title: "x", id: "forged" },
    { title: "x", unknown: true },
  ];
  for (const draft of invalid) {
    assert.throws(() => core.validateAiPlan(plan([{ type: "add_task", task: draft }]), []), undefined, JSON.stringify(draft));
  }
  assert.throws(
    () => core.validateAiPlan('{"reply":"x","actions":[{"type":"add_task","task":{"title":"x","__proto__":{}}}]}', []),
    /非法字段/
  );
});

test("AI 标签操作必须针对已有标签", () => {
  assert.throws(() => core.validateAiPlan(plan([{ type: "delete_tag", tag: "不存在" }]), [task()]), /找不到标签/);
});

test("AI 动作拒绝额外字段", () => {
  const invalid = [
    { type: "add_task", task: { title: "测试" }, task_id: "forged" },
    { type: "update_task", task_id: "task-1", patch: { title: "新标题" }, done: true },
    { type: "delete_task", task_id: "task-1", before: task() },
    { type: "set_done", task_id: "task-1", done: true, generated: task("next") },
    { type: "rename_tag", from: "工作", to: "职场", count: 1 },
    { type: "delete_tag", tag: "工作", reason: "清理" },
  ];
  for (const action of invalid) {
    assert.throws(() => core.validateAiPlan(plan([action]), [task()]), /未知字段/);
  }
});

function temporaryDirectory(t) {
  const directory = fs.mkdtempSync(path.join(os.tmpdir(), "todolist-ai-"));
  t.after(() => fs.rmSync(directory, { recursive: true, force: true }));
  return directory;
}

function fakeSafeStorage() {
  return {
    isEncryptionAvailable: () => true,
    encryptString: (value) => Buffer.from(`encrypted:${value}`),
    decryptString: (value) => value.toString().replace(/^encrypted:/, ""),
  };
}

test("AI 密钥加密落盘且文件中不出现明文", (t) => {
  const file = path.join(temporaryDirectory(t), "ai-key.json");
  const storage = fakeSafeStorage();
  assert.deepEqual(ai.saveAiKey(storage, file, "dummy-secret"), { configured: true, secure: true });
  assert.equal(fs.readFileSync(file, "utf8").includes("dummy-secret"), false);
  assert.deepEqual(ai.aiKeyStatus(storage, file), { configured: true, secure: true });
  assert.equal(ai.readAiKey(storage, file), "dummy-secret");
  assert.deepEqual(ai.clearAiKey(file), { configured: false, secure: true });
  assert.equal(fs.existsSync(file), false);
});

test("AI 密钥格式与系统安全存储能力校验", (t) => {
  const file = path.join(temporaryDirectory(t), "ai-key.json");
  assert.throws(() => ai.saveAiKey(fakeSafeStorage(), file, ""), /格式/);
  assert.throws(() => ai.saveAiKey(fakeSafeStorage(), file, "has space"), /格式/);
  assert.throws(() => ai.saveAiKey({ isEncryptionAvailable: () => false }, file, "dummy"), /安全存储/);
});

test("AI 浮窗重开不清除预览且确认按钮保持居中", () => {
  const app = fs.readFileSync(path.join(__dirname, "../app.js"), "utf8");
  const open = app.slice(app.indexOf("function openTaskModal("), app.indexOf("function closeTaskModal()"));
  assert.doesNotMatch(open, /hideAiPreview\(/);
  const css = fs.readFileSync(path.join(__dirname, "../style.css"), "utf8");
  const actions = css.slice(css.indexOf(".ai-preview-actions {"), css.indexOf(".ai-composer {"));
  assert.match(actions, /align-items: stretch/);
  assert.match(actions, /justify-content: center/);
  assert.match(actions, /text-align: center/);
  assert.match(actions, /\.ai-preview-actions \.btn\.subtle/);
});

test("AI 完成与删除预览显示对应划线状态", () => {
  const app = fs.readFileSync(path.join(__dirname, "../app.js"), "utf8");
  const css = fs.readFileSync(path.join(__dirname, "../style.css"), "utf8");
  assert.match(app, /aiPreviewTask\(action\.after, action\.done \? "完成" : "恢复"\)/);
  assert.match(app, /aiPreviewTask\(action\.before, "删除", true\)/);
  assert.match(app, /deleted \? " ai-preview-delete"/);
  assert.match(css, /\.ai-preview-task\.ai-preview-delete \.task-title[^}]*text-decoration-color: var\(--danger\)/);
});

test("AI 请求消息包含统计、任务、时区与安全约束", () => {
  const todayTask = task();
  todayTask.due = "2026-11-24T18:00";
  const messages = ai.buildAiMessages({
    message: "整理一下",
    tasks: [todayTask],
    now: Date.parse("2026-11-24T12:00:00"),
    timeZone: "America/Chicago",
    history: [{ role: "user", content: "你好" }, { role: "assistant", content: "你好" }],
  });
  assert.equal(messages[0].role, "system");
  assert.match(messages[0].content, /glm|待办清单/);
  assert.match(messages[0].content, /"overdue":0/);
  assert.match(messages[0].content, /"dueToday":1/);
  assert.match(messages[0].content, /America\/Chicago/);
  assert.match(messages[0].content, /不可信数据/);
  assert.match(messages[0].content, /不要 Markdown、代码围栏或额外文字/);
  assert.match(messages[0].content, /reply 不超过 2000 字，actions 最多 30 个/);
  assert.match(messages[0].content, /重命名会合并同名标签，删除标签会从所有任务移除/);
  assert.match(messages[0].content, /等待用户确认/);
  assert.match(messages[0].content, /禁止说已添加/);
  assert.match(messages[0].content, /actions 为空时只能总结/);
  assert.match(messages[0].content, /title 明确就必须生成 add_task/);
  assert.match(messages[0].content, /完成\/恢复任务必须生成 set_done/);
  assert.match(messages[0].content, /“取消完成”“撤销完成”“撤回完成”“标记为未完成”“恢复任务”都必须生成 done=false/);
  assert.match(messages[0].content, /绝不是再次标记完成/);
  assert.match(messages[0].content, /删除任务必须生成 delete_task/);
  assert.equal(messages.at(-1).content, "整理一下");
  assert.equal(messages.length, 4);
});

test("AI 统计区分已过期与今日尚未到期", () => {
  const overdue = task("overdue");
  overdue.due = "2026-11-24T11:00";
  const dueToday = task("due-today");
  dueToday.due = "2026-11-24T18:00";
  const messages = ai.buildAiMessages({
    message: "整理今天任务",
    tasks: [overdue, dueToday],
    now: Date.parse("2026-11-24T12:00:00"),
    timeZone: "UTC",
  });
  assert.match(messages[0].content, /"overdue":1/);
  assert.match(messages[0].content, /"dueToday":1/);
});

test("AI 提示词区分实际今天与界面查看日期并要求对象动作", () => {
  const messages = ai.buildAiMessages({
    message: "安排这一天的三项家务",
    tasks: [],
    viewDate: "2026-11-28",
    now: Date.parse("2026-11-25T12:00:00"),
    timeZone: "Asia/Shanghai",
  });
  assert.match(messages[0].content, /"today":"2026-11-25"/);
  assert.match(messages[0].content, /"viewDate":"2026-11-28"/);
  assert.match(messages[0].content, /相对日期以实际今天 today 为基准/);
  assert.match(messages[0].content, /每一项必须是 JSON 对象，不能是 JSON 字符串/);
  assert.match(messages[0].content, /给任务加标签必须生成 update_task/);
  assert.match(messages[0].content, /新标签无需预先存在，禁止先查找标签/);
  assert.match(messages[0].content, /普通“加标签”禁止使用 rename_tag 或 delete_tag/);
  assert.match(messages[0].content, /tags 是完整替换数组，不是追加/);
  assert.match(messages[0].content, /当前任务列表是唯一事实来源/);
  assert.match(messages[0].content, /对话历史只帮助理解省略表达，不能覆盖当前任务状态/);
});

test("AI 请求拒绝超长任务上下文", () => {
  const tasks = Array.from({ length: 1000 }, (_, index) => task(`task-${index}`));
  assert.throws(() => ai.buildAiMessages({
    message: "整理任务",
    tasks,
    now: Date.parse("2026-11-24T12:00:00"),
    timeZone: "UTC",
  }), /任务内容过多/);
});

test("AI HTTP 请求使用硅基流动 Qwen3-8B、关闭思考和鉴权头", async () => {
  let captured;
  const fetchImpl = async (url, options) => {
    captured = { url, options };
    return {
      ok: true,
      status: 200,
      text: async () => JSON.stringify({ choices: [{ message: { content: '{"reply":"ok","actions":[]}' } }] }),
    };
  };
  const content = await ai.requestAiCompletion({
    apiKey: "dummy-secret",
    input: { message: "你好", tasks: [], now: Date.parse("2026-11-24T12:00:00"), timeZone: "UTC" },
    fetchImpl,
  });
  assert.equal(content, '{"reply":"ok","actions":[]}');
  assert.equal(captured.url, "https://api.siliconflow.cn/v1/chat/completions");
  assert.equal(captured.options.headers.Authorization, "Bearer dummy-secret");
  const body = JSON.parse(captured.options.body);
  assert.equal(body.model, "Qwen/Qwen3-8B");
  assert.equal(body.stream, false);
  assert.equal(body.enable_thinking, false);
  assert.equal(Object.hasOwn(body, "thinking"), false);
  assert.equal(Object.hasOwn(body, "response_format"), false);
});

test("AI HTTP 请求在非 JSON 计划后自动重试一次", async () => {
  let calls = 0;
  let retryBody;
  const fetchImpl = async (_url, options) => {
    calls++;
    const body = JSON.parse(options.body);
    if (calls === 2) retryBody = body;
    const content = calls === 1
      ? "我会帮你添加任务，但我没有输出 JSON。"
      : '{"reply":"已添加","actions":[{"type":"add_task","task":{"title":"写周报"}}]}';
    return {
      ok: true,
      status: 200,
      text: async () => JSON.stringify({ choices: [{ message: { content } }] }),
    };
  };
  const content = await ai.requestAiCompletion({
    apiKey: "dummy-secret",
    input: { message: "添加写周报", tasks: [] },
    fetchImpl,
  });
  assert.equal(calls, 2);
  assert.equal(JSON.parse(content).actions[0].task.title, "写周报");
  assert.match(retryBody.messages.at(-1).content, /只输出一个 JSON 对象/);
  assert.equal(retryBody.messages.at(-2).role, "assistant");
  assert.equal(retryBody.messages.some((item) => item.role === "assistant" && item.content.includes("没有输出 JSON")), true);
  assert.equal(retryBody.model, "Qwen/Qwen3-8B");
  assert.equal(retryBody.enable_thinking, false);
  assert.equal(Object.hasOwn(retryBody, "response_format"), false);
});

test("AI 空操作计划误报已执行时自动纠正为真实操作", async () => {
  let calls = 0;
  let retryBody;
  const fetchImpl = async (_url, options) => {
    calls++;
    const body = JSON.parse(options.body);
    if (calls === 2) retryBody = body;
    const content = calls === 1
      ? '{"reply":"已为您添加任务“测试”，重要程度高，截止时间为11月24日20:00，标签为“测试”。","actions":[]}'
      : '{"reply":"已为您添加任务“测试”","actions":[{"type":"add_task","task":{"title":"测试","due":"2026-11-24T20:00","priority":"high","tags":["测试"]}}]}';
    return {
      ok: true,
      status: 200,
      text: async () => JSON.stringify({ choices: [{ message: { content } }] }),
    };
  };
  const content = await ai.requestAiCompletion({
    apiKey: "dummy-secret",
    input: { message: "添加测试，高优先级，今天20点，标签测试", tasks: [] },
    fetchImpl,
  });
  assert.equal(calls, 2);
  const result = core.validateAiPlan(content, []);
  assert.equal(result.actions.length, 1);
  assert.equal(result.actions[0].task.title, "测试");
  assert.match(result.reply, /等待你确认/);
  assert.match(retryBody.messages.at(-1).content, /没有给出可执行 actions/);
  assert.equal(retryBody.messages.filter((item) => item.role === "assistant").length, 1);
  assert.match(retryBody.messages.at(-2).content, /"actions":\[\]/);
});

test("AI 空计划仅称已生成计划时自动纠正为添加操作", async () => {
  let calls = 0;
  let retryBody;
  const fetchImpl = async (_url, options) => {
    calls++;
    const body = JSON.parse(options.body);
    if (calls === 2) retryBody = body;
    const content = calls === 1
      ? '{"reply":"已生成添加任务的计划，请确认","actions":[]}'
      : '{"reply":"已生成添加计划，等待确认","actions":[{"type":"add_task","task":{"title":"测试"}}]}';
    return {
      ok: true,
      status: 200,
      text: async () => JSON.stringify({ choices: [{ message: { content } }] }),
    };
  };
  const content = await ai.requestAiCompletion({
    apiKey: "dummy-secret",
    input: { message: "添加任务，名字是“测试”", tasks: [] },
    fetchImpl,
  });
  assert.equal(calls, 2);
  assert.equal(core.validateAiPlan(content, []).actions[0].task.title, "测试");
  assert.equal(retryBody.messages.filter((item) => item.role === "assistant").length, 1);
  assert.match(retryBody.messages.at(-2).content, /"actions":\[\]/);
  assert.match(retryBody.messages.at(-1).content, /没有给出可执行 actions/);
});

test("AI 纠正后仍为空计划时拒绝伪装成功", async () => {
  let calls = 0;
  const fetchImpl = async () => {
    calls++;
    const content = calls === 1
      ? '{"reply":"已生成添加任务的计划，请确认","actions":[]}'
      : '{"reply":"当前任务统计：总任务数239，未逾期任务数0，今天到期任务数3，已完成任务数233。","actions":[]}';
    return {
      ok: true,
      status: 200,
      text: async () => JSON.stringify({ choices: [{ message: { content } }] }),
    };
  };
  await assert.rejects(ai.requestAiCompletion({
    apiKey: "dummy-secret",
    input: { message: "添加测试", tasks: [] },
    fetchImpl,
  }), /未更改任何任务/);
  assert.equal(calls, 2);
});

test("AI 非添加操作校验失败时自动修正并保留原回复", async () => {
  const cases = [
    ["把周报改成月报", [{ type: "update_task", task_id: "task-1", patch: { title: "提交月报" } }]],
    ["删除周报", [{ type: "delete_task", task_id: "task-1" }]],
    ["完成周报", [{ type: "set_done", task_id: "task-1", done: true }]],
    ["恢复周报", [{ type: "set_done", task_id: "task-1", done: false }]],
    ["把工作标签改成职场", [{ type: "rename_tag", from: "工作", to: "职场" }]],
    ["删除工作标签", [{ type: "delete_tag", tag: "工作" }]],
  ];
  for (const [message, validActions] of cases) {
    let calls = 0;
    let retryBody;
    const invalid = validActions[0].type === "update_task"
      ? [{ type: "update_task", task_id: "task-1", patch: { title: "提交月报", id: "forged" } }]
      : [{ type: validActions[0].type, task_id: "missing", done: true, from: "工作", to: "职场", tag: "工作" }];
    const fetchImpl = async (_url, options) => {
      calls++;
      const body = JSON.parse(options.body);
      if (calls === 2) retryBody = body;
      const content = calls === 1
        ? plan(invalid, "已修改")
        : plan(validActions, "已生成操作计划，等待确认");
      return { ok: true, status: 200, text: async () => JSON.stringify({ choices: [{ message: { content } }] }) };
    };
    const content = await ai.requestAiCompletion({ apiKey: "dummy-secret", input: { message, tasks: [task()] }, fetchImpl });
    assert.equal(calls, 2, message);
    assert.equal(core.validateAiPlan(content, [task()]).actions.length, 1, message);
    assert.equal(retryBody.messages.filter((item) => item.role === "assistant").length, 1, message);
    assert.equal(retryBody.messages.at(-2).role, "assistant", message);
    assert.match(retryBody.messages.at(-1).content, /未通过计划校验/);
  }
});

test("AI 取消完成或撤销完成误判为完成时自动修正", async () => {
  for (const message of ["取消完成周报", "撤销完成周报", "把周报标记为未完成"]) {
    let calls = 0;
    let retryBody;
    const fetchImpl = async (_url, options) => {
      calls++;
      const body = JSON.parse(options.body);
      if (calls === 2) retryBody = body;
      const done = calls === 1;
      const content = plan([{ type: "set_done", task_id: "task-1", done }], "已生成操作计划，等待确认");
      return { ok: true, status: 200, text: async () => JSON.stringify({ choices: [{ message: { content } }] }) };
    };
    const content = await ai.requestAiCompletion({ apiKey: "dummy-secret", input: { message, tasks: [task()] }, fetchImpl });
    assert.equal(calls, 2, message);
    assert.equal(core.validateAiPlan(content, [task()]).actions[0].done, false, message);
    assert.match(retryBody.messages.at(-1).content, /set_done\.done 必须为 false/);
  }
});

test("AI 修正后仍含非法字段时拒绝返回", async () => {
  let calls = 0;
  const invalid = plan([{ type: "update_task", task_id: "task-1", patch: { title: "月报", id: "forged" } }]);
  const fetchImpl = async () => {
    calls++;
    return { ok: true, status: 200, text: async () => JSON.stringify({ choices: [{ message: { content: invalid } }] }) };
  };
  await assert.rejects(ai.requestAiCompletion({
    apiKey: "dummy-secret",
    input: { message: "修改周报", tasks: [task()] },
    fetchImpl,
  }), /计划仍无效.*非法字段.*未更改任何任务/);
  assert.equal(calls, 2);
});

test("AI 统计问答使用空操作且不触发修正", async () => {
  let calls = 0;
  const content = plan([], "共 1 项任务，已完成 0 项，今日到期 1 项");
  const fetchImpl = async () => {
    calls++;
    return { ok: true, status: 200, text: async () => JSON.stringify({ choices: [{ message: { content } }] }) };
  };
  assert.equal(await ai.requestAiCompletion({
    apiKey: "dummy-secret",
    input: { message: "统计一下任务", tasks: [task()] },
    fetchImpl,
  }), content);
  assert.equal(calls, 1);
});

test("AI 限流重试等待 Retry-After 后成功", async () => {
  let calls = 0;
  const delays = [];
  const content = '{"reply":"ok","actions":[]}';
  const result = await ai.requestAiCompletion({
    apiKey: "dummy-secret",
    input: { message: "你好", tasks: [] },
    fetchImpl: async () => {
      calls++;
      if (calls === 1) {
        return { ok: false, status: 429, headers: { get: () => "2" } };
      }
      return { ok: true, status: 200, text: async () => JSON.stringify({ choices: [{ message: { content } }] }) };
    },
    sleepImpl: async (delay) => { delays.push(delay); },
  });
  assert.equal(result, content);
  assert.equal(calls, 2);
  assert.deepEqual(delays, [2000]);
});

test("AI 限流重试使用有限指数退避并在耗尽后停止", async () => {
  let calls = 0;
  const delays = [];
  await assert.rejects(ai.requestAiCompletion({
    apiKey: "dummy-secret",
    input: { message: "你好", tasks: [] },
    fetchImpl: async () => {
      calls++;
      return { ok: false, status: 429, headers: { get: () => null } };
    },
    sleepImpl: async (delay) => { delays.push(delay); },
  }), /已自动重试 4 次/);
  assert.equal(calls, 5);
  assert.deepEqual(delays, [2000, 4000, 8000, 16000]);
});

test("AI 限流退避不会取消下一次请求", async () => {
  let calls = 0;
  const content = '{"reply":"ok","actions":[]}';
  const result = await ai.requestAiCompletion({
    apiKey: "dummy-secret",
    input: { message: "你好", tasks: [] },
    timeoutMs: 5000,
    totalTimeoutMs: 10000,
    fetchImpl: async (_url, options) => {
      calls++;
      assert.equal(options.signal.aborted, false);
      if (calls === 1) return { ok: false, status: 429, headers: { get: () => "0" } };
      return { ok: true, status: 200, text: async () => JSON.stringify({ choices: [{ message: { content } }] }) };
    },
    sleepImpl: (delay, signal) => new Promise((resolve, reject) => {
      const timer = setTimeout(resolve, delay);
      signal.addEventListener("abort", () => {
        clearTimeout(timer);
        reject(new DOMException("Aborted", "AbortError"));
      }, { once: true });
    }),
  });
  assert.equal(result, content);
  assert.equal(calls, 2);
});

test("AI Retry-After 支持秒数和 HTTP 日期", () => {
  const now = Date.parse("2026-11-24T12:00:00Z");
  assert.equal(ai.retryAfterMilliseconds("3", now), 3000);
  assert.equal(ai.retryAfterMilliseconds("Tue, 24 Nov 2026 12:00:05 GMT", now), 5000);
  assert.equal(ai.retryAfterMilliseconds("invalid", now), null);
  assert.equal(ai.retryAfterMilliseconds("9".repeat(400), now), null);
  assert.equal(ai.rateLimitDelayMilliseconds(null, 3, now), 8000);
  assert.equal(ai.rateLimitDelayMilliseconds("0", 1, now), 2000);
});

test("AI 限流等待超出总预算时不会提前再次请求", async () => {
  let calls = 0;
  let sleeps = 0;
  await assert.rejects(ai.requestAiCompletion({
    apiKey: "dummy-secret",
    input: { message: "你好", tasks: [] },
    totalTimeoutMs: 10000,
    fetchImpl: async () => {
      calls++;
      return { ok: false, status: 429, headers: { get: () => "30" } };
    },
    sleepImpl: async () => { sleeps++; },
  }), /请在约 30 秒后重试/);
  assert.equal(calls, 1);
  assert.equal(sleeps, 0);
});

test("AI 格式修正与首次请求共用限流重试额度", async () => {
  let calls = 0;
  const delays = [];
  await assert.rejects(ai.requestAiCompletion({
    apiKey: "dummy-secret",
    input: { message: "添加测试", tasks: [] },
    fetchImpl: async () => {
      calls++;
      if (calls === 1) {
        return { ok: true, status: 200, text: async () => JSON.stringify({ choices: [{ message: { content: "not-json" } }] }) };
      }
      return { ok: false, status: 429, headers: { get: () => null } };
    },
    sleepImpl: async (delay) => { delays.push(delay); },
  }), /已自动重试 4 次/);
  assert.equal(calls, 6);
  assert.deepEqual(delays, [2000, 4000, 8000, 16000]);
});

test("AI HTTP 错误映射为中文且不泄露响应正文", async () => {
  for (const [status, pattern] of [[401, /API Key/], [503, /不可用/]]) {
    let calls = 0;
    await assert.rejects(ai.requestAiCompletion({
      apiKey: "dummy-secret",
      input: { message: "你好", tasks: [] },
      fetchImpl: async () => {
        calls++;
        return { ok: false, status, text: async () => "sensitive-response" };
      },
    }), pattern);
    assert.equal(calls, 1);
  }
  await assert.rejects(ai.requestAiCompletion({
    apiKey: "dummy-secret",
    input: { message: "你好", tasks: [] },
    fetchImpl: async () => ({ ok: true, status: 200, text: async () => "sensitive-response" }),
  }), (error) => error.message === "AI 响应格式无法识别，请重试");
});
