(function (factory) {
  const api = factory();
  if (typeof module === "object" && module.exports) module.exports = api;
  else globalThis.TodoCore = api;
})(function () {
  "use strict";

  const MAX_ARCHIVE_BYTES = 10 * 1024 * 1024;
  const MAX_ARCHIVE_TEXT_BYTES = 20 * 1024 * 1024;
  const MAX_IMPORT_TASKS = 10000;
  const NOTIFICATION_LOOKBACK_MS = 7 * 86400000;
  const NOTIFICATION_RETENTION_MS = 30 * 86400000;

  function diffTaskSignatures(previous, currentTasks, packTask, now) {
    const next = new Map();
    const added = [];
    const changed = [];
    const removed = [];

    for (const task of currentTasks) {
      const currentSig = JSON.stringify(packTask(task));
      if (previous.get(task.id) === currentSig) {
        next.set(task.id, currentSig);
        continue;
      }

      const oldSig = previous.get(task.id);
      let oldPack = null;
      if (oldSig !== undefined) {
        try {
          oldPack = JSON.parse(oldSig);
        } catch {
          // 损坏的旧签名按新增处理，避免静默丢失这次改动。
        }
      }

      if (oldPack && typeof oldPack === "object" && !Array.isArray(oldPack)) {
        const currentPack = packTask(task);
        const contentChanged = Object.keys(currentPack).some((key) =>
          key !== "q" && key !== "u" && JSON.stringify(currentPack[key]) !== JSON.stringify(oldPack[key])
        ) || Object.keys(oldPack).some((key) =>
          key !== "q" && key !== "u" && !Object.prototype.hasOwnProperty.call(currentPack, key)
        );
        if (contentChanged) task.updatedAt = now;
        next.set(task.id, JSON.stringify(packTask(task)));
        changed.push({ id: task.id, oldPack });
        continue;
      }

      // 空 Map 也是有效基线：首次新增必须产出 add；冷启动时基线来自已加载任务，
      // 签名相同，因此不会把本地已有任务整表误报成新增。
      task.updatedAt = now;
      next.set(task.id, JSON.stringify(packTask(task)));
      added.push(task.id);
    }

    for (const id of previous.keys()) {
      if (!next.has(id)) removed.push(id);
    }
    return { next, added, changed, removed };
  }

  /* ============================================================
   * v6 同步折叠引擎（纯按序执行，无任何比较/裁决）
   * op 新格式：
   *   { t:"set", id, patch:{<packTask 短键子集>} }
   *   { t:"del", id }
   *   { t:"order", ids:[<全量任务 id 按新顺序>] }
   *   { t:"settings", patch:{<设置键>} }
   * 规则（§6.4）：
   *   set 存在 → patch 逐键覆盖（数组值整体替换）；不存在 → patch+默认值新建
   *        patch 里 o=true 且缺 f → 补 f=now（沿用完成态规则）
   *   del  → 移除（不存在忽略）
   *   order → 按 ids 整体重排；ids 里不存在的跳过，未列出的排末尾；
   *        顺序变更唯一经此 op（q 只可能出现在历史行补丁里）
   *   settings → 逐键覆盖（由 ctx.applySettings 提供各端校验实现）
   * 禁止：任何时间比较、水位、拒绝执行的分支（去重只在读循环用 seq<=cursor）
   * ============================================================ */
  function applyOp(state, op, ctx) {
    if (!op || typeof op.t !== "string" || !state || !Array.isArray(state.tasks)) return false;
    const packTask = ctx.packTask;
    const unpackTask = ctx.unpackTask;
    if (op.t === "settings") {
      return ctx.applySettings ? ctx.applySettings(state.settings, op.patch || {}) : false;
    }
    if (op.t === "del") {
      const di = state.tasks.findIndex((t) => t && t.id === op.id);
      if (di < 0) return false;
      state.tasks.splice(di, 1);
      return true;
    }
    if (op.t === "order") {
      // 顺序唯一载体：ids 是拖动端当时的全量 id 数组。
      // ids 里不存在的任务（已删）跳过；本地存在但 ids 未列出的（并发新建）
      // 保持原有相对次序排在末尾；ord 镜像成数组下标，供历史 q 行折叠后收敛。
      if (!Array.isArray(op.ids)) return false;
      const pool = new Map();
      for (const t of state.tasks) if (t) pool.set(t.id, t);
      const next = [];
      for (const id of op.ids) {
        const t = pool.get(id);
        if (t) { next.push(t); pool.delete(id); }
      }
      for (const t of state.tasks) if (t && pool.has(t.id)) next.push(t);
      let changed = next.length !== state.tasks.length;
      for (let i = 0; i < next.length; i++) {
        if (next[i] !== state.tasks[i]) changed = true;
        if (next[i].ord !== i) { next[i].ord = i; changed = true; }
      }
      if (changed) state.tasks = next;
      return changed;
    }
    if (op.t === "set") {
      const patch = op.patch && isRecord(op.patch) ? op.patch : {};
      const i = state.tasks.findIndex((t) => t && t.id === op.id);
      if (i >= 0) {
        const packed = packTask(state.tasks[i]);
        for (const key of Object.keys(patch)) {
          if (patch[key] === null) delete packed[key];
          else packed[key] = patch[key];
        }
        packed.i = op.id; // 身份不可被 patch 篡改：折叠键永远是 op.id
        if (packed.o === true && packed.f === undefined) packed.f = ctx.now || 0;
        state.tasks[i] = unpackTask(packed);
        return true;
      }
      const fresh = { ...patch };
      fresh.i = op.id; // 新建任务的身份以 op.id 为准，patch 缺 i 也不会造出孤儿
      if (fresh.o === true && fresh.f === undefined) fresh.f = ctx.now || 0;
      state.tasks.push(unpackTask(fresh));
      return true;
    }
    return false;
  }

  // 从种子状态按序折叠一批 op，返回终态（测试向量与两端一致性判定的唯一依据）
  function foldOps(ops, seed, ctx) {
    const state = {
      tasks: (seed && Array.isArray(seed.tasks) ? seed.tasks : []).slice(),
      settings: Object.assign({}, seed && seed.settings ? seed.settings : {}),
    };
    for (const op of ops || []) applyOp(state, op, ctx);
    return state;
  }

  // 旧 v5 流水行 → v6 op（§6.4 兼容映射；不迁移不重写云端旧行）
  function mapLegacyRow(row) {
    if (!isRecord(row)) return null;
    const id = row.task_id;
    const payload = isRecord(row.payload) ? row.payload : {};
    if (row.type === "add") return { t: "set", id, patch: payload };
    if (row.type === "update") {
      const patch = Object.assign({}, payload);
      delete patch.u; // 去掉 v5 的 updatedAt 元数据键
      return { t: "set", id, patch };
    }
    if (row.type === "delete") return { t: "del", id };
    if (row.type === "settings") return { t: "settings", patch: payload };
    return null;
  }

  function isRecord(value) {
    return !!value && typeof value === "object" && !Array.isArray(value);
  }

  function isValidDateKey(value) {
    if (!/^\d{4}-\d{2}-\d{2}$/.test(value)) return false;
    const [y, m, d] = value.split("-").map(Number);
    const date = new Date(Date.UTC(y, m - 1, d));
    return date.getUTCFullYear() === y && date.getUTCMonth() === m - 1 && date.getUTCDate() === d;
  }

  function isValidDue(value) {
    if (!/^\d{4}-\d{2}-\d{2}T\d{2}:\d{2}$/.test(value)) return false;
    const hour = Number(value.slice(11, 13));
    const minute = Number(value.slice(14, 16));
    return hour <= 23 && minute <= 59 && isValidDateKey(value.slice(0, 10));
  }

  const UNSAFE_KEYS = new Set(["__proto__", "prototype", "constructor"]);
  const ARCHIVE_ALIASES = {
    i: "id", t: "title", s: "start", d: "due", o: "done", n: "note", p: "priority",
    g: "tags", r: "repeat", w: "repeatDays", c: "createdAt", u: "updatedAt", q: "ord",
    f: "completedAt", x: "generatedFrom", y: "generatedNextId",
  };

  function validateImportedTask(task, index) {
    const label = `第 ${index + 1} 条任务`;
    if (!isRecord(task)) throw new Error(`${label}格式不正确`);
    if (Object.keys(task).some((key) => UNSAFE_KEYS.has(key))) throw new Error(`${label}包含非法字段`);

    const value = (longKey, shortKey) => {
      if (Object.prototype.hasOwnProperty.call(task, longKey)) return task[longKey];
      return task[shortKey];
    };
    const present = (longKey, shortKey) =>
      Object.prototype.hasOwnProperty.call(task, longKey) || Object.prototype.hasOwnProperty.call(task, shortKey);
    if (Object.keys(task).some((key) =>
      ARCHIVE_ALIASES[key] && Object.prototype.hasOwnProperty.call(task, ARCHIVE_ALIASES[key])
    )) throw new Error(`${label}不能同时包含同一字段的长短键名`);
    const string = (longKey, shortKey, max, required = false) => {
      if (!present(longKey, shortKey)) {
        if (required) throw new Error(`${label}缺少${longKey}`);
        return;
      }
      const v = value(longKey, shortKey);
      if (typeof v !== "string" || v.length > max || (required && !v.trim())) {
        throw new Error(`${label}的${longKey}字段类型或长度不正确`);
      }
    };
    const nullableString = (longKey, shortKey, max) => {
      if (!present(longKey, shortKey)) return;
      const v = value(longKey, shortKey);
      if (v !== null && (typeof v !== "string" || v.length > max)) {
        throw new Error(`${label}的${longKey}字段类型不正确`);
      }
    };
    const nullableNumber = (longKey, shortKey) => {
      if (!present(longKey, shortKey)) return;
      const v = value(longKey, shortKey);
      if (v !== null && (typeof v !== "number" || !Number.isFinite(v))) {
        throw new Error(`${label}的${longKey}字段类型不正确`);
      }
    };

    string("id", "i", 128, true);
    string("title", "t", 100, true);
    nullableString("generatedFrom", "x", 128);
    nullableString("generatedNextId", "y", 128);

    if (present("start", "s")) {
      const v = value("start", "s");
      if (v !== null && (typeof v !== "string" || !isValidDateKey(v))) {
        throw new Error(`${label}的开始日期格式不正确`);
      }
    }
    if (present("due", "d")) {
      const v = value("due", "d");
      if (v !== null && (typeof v !== "string" || !isValidDue(v))) {
        throw new Error(`${label}的截止时间格式不正确`);
      }
    }
    if (present("done", "o") && typeof value("done", "o") !== "boolean") {
      throw new Error(`${label}的完成状态必须是布尔值`);
    }
    if (present("note", "n")) {
      const v = value("note", "n");
      if (typeof v !== "string" || v.length > 500) throw new Error(`${label}的备注字段类型或长度不正确`);
    }
    if (present("priority", "p") && !["high", "medium", "low", "none"].includes(value("priority", "p"))) {
      throw new Error(`${label}的优先级不正确`);
    }
    if (present("repeat", "r") && !["daily", "weekly", "none"].includes(value("repeat", "r"))) {
      throw new Error(`${label}的重复规则不正确`);
    }
    if (present("tags", "g")) {
      const tags = value("tags", "g");
      if (!Array.isArray(tags) || tags.length > 20 || tags.some((tag) => typeof tag !== "string" || !tag.trim() || tag.length > 30)) {
        throw new Error(`${label}的标签字段类型或长度不正确`);
      }
    }
    if (present("repeatDays", "w")) {
      const days = value("repeatDays", "w");
      if (!Array.isArray(days) || days.some((day) => !Number.isInteger(day) || day < 0 || day > 6)) {
        throw new Error(`${label}的重复日期不正确`);
      }
    }
    if (present("createdAt", "c")) {
      const v = value("createdAt", "c");
      if (typeof v !== "number" || !Number.isFinite(v)) throw new Error(`${label}的创建时间必须是数字`);
    }
    if (present("updatedAt", "u")) {
      const v = value("updatedAt", "u");
      if (typeof v !== "number" || !Number.isFinite(v)) throw new Error(`${label}的更新时间必须是数字`);
    }
    nullableNumber("ord", "q");
    nullableNumber("completedAt", "f");
  }

  function validateArchive(data) {
    let incoming;
    if (Array.isArray(data)) {
      incoming = data; // 兼容最早的明文任务数组
    } else {
      if (!isRecord(data) || data.app !== "todolist" || !Number.isInteger(data.v) || data.v < 1 || data.v > 3) {
        throw new Error("备份信封格式或版本不受支持");
      }
      if (presentEnvelopeField(data, "at") && typeof data.at !== "string") {
        throw new Error("备份时间字段类型不正确");
      }
      incoming = data.tasks;
    }
    if (!Array.isArray(incoming)) throw new Error("备份缺少任务数组");
    if (incoming.length > MAX_IMPORT_TASKS) throw new Error(`备份任务数量不能超过 ${MAX_IMPORT_TASKS} 条`);

    const ids = new Set();
    incoming.forEach((task, index) => {
      validateImportedTask(task, index);
      const id = Object.prototype.hasOwnProperty.call(task, "id") ? task.id : task.i;
      if (ids.has(id)) throw new Error(`备份包含重复任务 ID（第 ${index + 1} 条）`);
      ids.add(id);
    });
    return incoming;
  }

  function presentEnvelopeField(object, key) {
    return Object.prototype.hasOwnProperty.call(object, key);
  }

  function stableTaskSignature(task) {
    if (Array.isArray(task)) return `[${task.map(stableTaskSignature).join(",")}]`;
    if (isRecord(task)) {
      return `{${Object.keys(task).sort().map((key) =>
        `${JSON.stringify(key)}:${stableTaskSignature(task[key])}`
      ).join(",")}}`;
    }
    return JSON.stringify(task);
  }

  function parseNotifiedDue(raw) {
    let parsed;
    try {
      parsed = JSON.parse(raw || "{}");
    } catch {
      return Object.create(null);
    }
    if (!isRecord(parsed)) return Object.create(null);
    // 任务 ID 允许为 __proto__；普通对象会在赋值时触发原型 setter，导致去重丢失。
    const clean = Object.create(null);
    for (const [id, due] of Object.entries(parsed)) {
      if (typeof id === "string" && typeof due === "number" && Number.isFinite(due)) clean[id] = due;
    }
    return clean;
  }

  function canCommitAccountSnapshot(input) {
    return !!input && input.generation === input.currentGeneration &&
      input.sessionKey === input.key && !!input.latestAcc && !!input.latestAcc.sb &&
      input.latestAcc.sb.userId === input.expectedUserId;
  }

  function canCommitSbRefresh(input) {
    return canCommitAccountSnapshot(input) &&
      input.latestAcc.sb.refresh_token === input.expectedRefreshToken;
  }

  function shouldNotifyTask(task, notifiedDue, now, lookbackMs = NOTIFICATION_LOOKBACK_MS) {
    if (!task || task.done || !task.due || typeof task.id !== "string") return false;
    const dueTs = new Date(task.due).getTime();
    if (!Number.isFinite(dueTs) || dueTs > now || now - dueTs > lookbackMs) return false;
    return notifiedDue[task.id] !== dueTs;
  }

  const AI_TASK_FIELDS = new Set(["title", "start", "due", "note", "priority", "tags", "repeat", "repeatDays"]);
  const AI_INTERNAL_FIELDS = new Set(["id", "done", "createdAt", "updatedAt", "completedAt", "generatedFrom", "generatedNextId", "ord"]);
  const AI_ACTION_FIELDS = new Map([
    ["add_task", new Set(["type", "task"])],
    ["update_task", new Set(["type", "task_id", "patch"])],
    ["delete_task", new Set(["type", "task_id"])],
    ["set_done", new Set(["type", "task_id", "done"])],
    ["rename_tag", new Set(["type", "from", "to"])],
    ["delete_tag", new Set(["type", "tag"])],
  ]);

  function aiJsonCandidates(text) {
    const candidates = [text];
    const fenced = /```(?:json)?\s*([\s\S]*?)\s*```/gi;
    let match;
    while ((match = fenced.exec(text)) !== null) candidates.push(match[1].trim());
    for (const candidate of candidates.slice()) {
      const start = candidate.indexOf("{");
      if (start < 0) continue;
      let depth = 0;
      let inString = false;
      let escaped = false;
      for (let i = start; i < candidate.length; i++) {
        const char = candidate[i];
        if (inString) {
          if (escaped) escaped = false;
          else if (char === "\\") escaped = true;
          else if (char === '"') inString = false;
        } else if (char === '"') {
          inString = true;
        } else if (char === "{") {
          depth++;
        } else if (char === "}" && --depth === 0) {
          const objectText = candidate.slice(start, i + 1);
          if (/"actions"\s*:/.test(objectText)) candidates.push(objectText);
          break;
        }
      }
    }
    return [...new Set(candidates)];
  }

  function extractAiActions(text) {
    const actions = [];
    for (let start = 0; start < text.length; start++) {
      if (text[start] !== "{") continue;
      let depth = 0;
      let inString = false;
      let escaped = false;
      for (let end = start; end < text.length; end++) {
        const char = text[end];
        if (inString) {
          if (escaped) escaped = false;
          else if (char === "\\") escaped = true;
          else if (char === '"') inString = false;
        } else if (char === '"') {
          inString = true;
        } else if (char === "{") {
          depth++;
        } else if (char === "}" && --depth === 0) {
          const candidate = text.slice(start, end + 1);
          try {
            const value = JSON.parse(candidate);
            if (isRecord(value) && typeof value.type === "string") actions.push(value);
          } catch {
            if (/^\s*\{\s*"type"\s*:/.test(candidate)) throw new Error("AI 操作格式无法识别，请重试");
          }
          break;
        }
      }
    }
    if (!actions.length || actions.length > 30) throw new Error("AI 操作格式无法识别，请重试");
    return actions;
  }

  function aiReplyClaimsExecution(reply) {
    const text = reply.replace(/\s+/g, "");
    if (/[?？]/.test(text) || /(是否|有没有|能否|能不能)/.test(text)) return false;
    return /(?:已|已经)(?:成功|顺利)?(?:为您|帮您)?(?:添加|新增|创建|完成|删除|移除|修改|更新|重命名|保存|记录|执行|标记|设置|设为|加入|移到|调整)/.test(text) ||
      /(?:添加|新增|创建|完成|删除|移除|修改|更新|重命名|保存|记录|执行)(?:成功|完毕)/.test(text) ||
      /已(?:将|把).{0,80}(?:添加|新增|创建|完成|删除|移除|修改|更新|重命名|保存|记录|执行|标记|设置|设为|加入|移到|调整)/.test(text);
  }

  function aiPlanClaimsExecutionWithoutActions(reply, instruction) {
    const text = instruction.replace(/\s+/g, "");
    if (/(是否|有没有|多少|哪些|统计|查询|查看|看看|查一下|[?？])/.test(text)) return false;
    const requestsChange = /(添加|新增|创建|删除|移除|完成|标记|重命名|改名|修改|改到|改成|调整|设为|设置|清理|加标签|加个|移到|提前|延后|换上|换到)/.test(text) ||
      /^(?:请|帮我|麻烦)?(?:把|将)/.test(text);
    if (!requestsChange) return false;
    if (aiReplyClaimsExecution(reply)) return true;
    return !/(?:(?:请|需要).{0,8}(?:提供|补充|说明|明确)|无法确定|哪一|哪个|哪一个|尚未执行)/.test(reply.replace(/\s+/g, ""));
  }

  function aiExecutionReply(plan) {
    const labels = {
      add_task: "新增任务",
      update_task: "修改任务",
      delete_task: "删除任务",
      complete_task: "完成任务",
      restore_task: "恢复任务",
      rename_tag: "重命名标签",
      delete_tag: "删除标签",
    };
    const counts = new Map();
    for (const action of plan.actions) {
      const type = action.type === "set_done" ? (action.done ? "complete_task" : "restore_task") : action.type;
      counts.set(type, (counts.get(type) || 0) + 1);
    }
    const units = { add_task: "项", update_task: "项", delete_task: "项", complete_task: "项", restore_task: "项", rename_tag: "个", delete_tag: "个" };
    const summary = [...counts].map(([type, count]) => `${labels[type]} ${count} ${units[type]}`).join("，");
    return `已执行 ${plan.actions.length} 项操作：${summary}。`;
  }

  function parseAiPlan(content) {
    if (typeof content !== "string" || !content.trim()) throw new Error("AI 返回内容为空");
    const text = content.replace(/^[\uFEFF\u200B]+|[\uFEFF\u200B]+$/g, "").trim();
    let raw;
    let parsed = false;
    for (const candidate of aiJsonCandidates(text)) {
      try {
        raw = JSON.parse(candidate);
        parsed = true;
        break;
      } catch {
      }
    }
    if (!parsed) {
      const actions = extractAiActions(text);
      return { reply: `已生成 ${actions.length} 项操作计划，等待你确认。`, actions };
    }
    if (typeof raw === "string") {
      try {
        raw = JSON.parse(raw);
        parsed = true;
      } catch {
        throw new Error("AI 返回格式无法识别，请重试");
      }
    }
    if (!isRecord(raw) || Object.keys(raw).some((key) => UNSAFE_KEYS.has(key) ||
      (key !== "reply" && key !== "actions"))) {
      throw new Error("AI 返回格式不正确");
    }
    if (typeof raw.reply !== "string" || !raw.reply.trim() || raw.reply.length > 2000) {
      throw new Error("AI 回复格式不正确");
    }
    if (!Array.isArray(raw.actions) || raw.actions.length > 30) throw new Error("AI 操作计划为空或数量过多");
    const actions = raw.actions.map((action, index) => {
      if (typeof action !== "string") return action;
      try {
        return JSON.parse(action);
      } catch {
        throw new Error(`第 ${index + 1} 项 AI 操作格式不正确`);
      }
    });
    const reply = raw.reply.trim();
    return {
      reply: actions.length > 0 && aiReplyClaimsExecution(reply)
        ? `已生成 ${actions.length} 项操作计划，等待你确认。`
        : reply,
      actions,
    };
  }

  function aiText(value, label, max, required = false) {
    if (typeof value !== "string" || value.length > max || (required && !value.trim())) {
      throw new Error(`${label}格式或长度不正确`);
    }
    return value.trim();
  }

  function aiNullableDate(value, label, due = false) {
    if (value === null || value === undefined || value === "") return null;
    if (typeof value !== "string" || !(due ? isValidDue(value) : isValidDateKey(value))) {
      throw new Error(`${label}格式不正确`);
    }
    return value;
  }

  function aiTags(value) {
    if (!Array.isArray(value) || value.length > 20) throw new Error("标签数量不正确");
    const tags = value.map((tag) => aiText(tag, "标签", 30, true));
    return [...new Set(tags)];
  }

  function aiRepeatDays(value) {
    if (!Array.isArray(value) || value.length > 7 || value.some((day) => !Number.isInteger(day) || day < 0 || day > 6)) {
      throw new Error("每周重复日期不正确");
    }
    return [...new Set(value)].sort((a, b) => a - b);
  }

  function aiTaskDraft(raw, current = null) {
    if (!isRecord(raw) || Object.keys(raw).some((key) => UNSAFE_KEYS.has(key) || AI_INTERNAL_FIELDS.has(key))) {
      throw new Error("AI 任务包含非法字段");
    }
    if (Object.keys(raw).some((key) => !AI_TASK_FIELDS.has(key))) throw new Error("AI 任务包含未知字段");
    if (!current && Object.keys(raw).length === 0) throw new Error("AI 任务内容为空");
    const draft = {
      title: current ? current.title : "",
      start: current ? current.start : null,
      due: current ? current.due : null,
      note: current ? current.note : "",
      priority: current ? current.priority : "none",
      tags: current ? current.tags.slice() : [],
      repeat: current ? current.repeat : "none",
      repeatDays: current ? current.repeatDays.slice() : [],
    };
    if (Object.prototype.hasOwnProperty.call(raw, "title")) draft.title = aiText(raw.title, "任务标题", 100, true);
    if (Object.prototype.hasOwnProperty.call(raw, "start")) draft.start = aiNullableDate(raw.start, "开始日期");
    if (Object.prototype.hasOwnProperty.call(raw, "due")) draft.due = aiNullableDate(raw.due, "截止时间", true);
    if (Object.prototype.hasOwnProperty.call(raw, "note")) draft.note = aiText(raw.note, "备注", 500);
    if (Object.prototype.hasOwnProperty.call(raw, "priority")) {
      if (!["high", "medium", "low", "none"].includes(raw.priority)) throw new Error("优先级不正确");
      draft.priority = raw.priority;
    }
    if (Object.prototype.hasOwnProperty.call(raw, "tags")) draft.tags = aiTags(raw.tags);
    if (Object.prototype.hasOwnProperty.call(raw, "repeat")) {
      if (!["none", "daily", "weekly"].includes(raw.repeat)) throw new Error("重复规则不正确");
      draft.repeat = raw.repeat;
    }
    if (Object.prototype.hasOwnProperty.call(raw, "repeatDays")) draft.repeatDays = aiRepeatDays(raw.repeatDays);
    if (draft.start && draft.due && draft.start > draft.due.slice(0, 10)) throw new Error("开始日期不能晚于截止日期");
    if (draft.repeat !== "none" && !draft.due) throw new Error("重复任务必须设置截止时间");
    if (draft.repeat === "weekly" && draft.repeatDays.length === 0) throw new Error("每周重复任务必须选择重复日期");
    if (draft.repeat === "none") draft.repeatDays = [];
    return draft;
  }

  function cloneAiTask(task) {
    return { ...task, tags: task.tags.slice(), repeatDays: task.repeatDays.slice() };
  }

  function validateAiPlan(rawPlan, currentTasks, now = Date.now()) {
    const plan = parseAiPlan(typeof rawPlan === "string" ? rawPlan : JSON.stringify(rawPlan));
    const working = currentTasks.map(cloneAiTask);
    const byId = new Map(working.map((task) => [task.id, task]));
    const touched = new Set();
    const touchedTags = new Set();
    const actions = [];
    for (let index = 0; index < plan.actions.length; index++) {
      const raw = plan.actions[index];
      if (!isRecord(raw) || typeof raw.type !== "string" || Object.keys(raw).some((key) => UNSAFE_KEYS.has(key))) {
        throw new Error(`第 ${index + 1} 项 AI 操作格式不正确`);
      }
      const allowedKeys = AI_ACTION_FIELDS.get(raw.type);
      if (allowedKeys === undefined) {
        throw new Error(`第 ${index + 1} 项 AI 操作类型不受支持`);
      }
      if (Object.keys(raw).some((key) => !allowedKeys.has(key))) {
        throw new Error(`第 ${index + 1} 项 AI 操作包含未知字段`);
      }
      if (raw.type === "add_task") {
        const draft = aiTaskDraft(raw.task);
        const task = normalizeAiTask(draft, `ai-preview-${index + 1}`, now);
        working.push(task);
        byId.set(task.id, task);
        actions.push({ type: "add_task", task });
        continue;
      }
      if (["update_task", "delete_task", "set_done"].includes(raw.type)) {
        const id = aiText(raw.task_id, "任务 ID", 128, true);
        const before = byId.get(id);
        if (!before) throw new Error(`第 ${index + 1} 项操作找不到对应任务`);
        if (touched.has(id)) throw new Error("同一任务在一次计划中只能操作一项，请合并后重试");
        touched.add(id);
        if (raw.type === "delete_task") {
          working.splice(working.indexOf(before), 1);
          byId.delete(id);
          actions.push({ type: "delete_task", task_id: id, before: cloneAiTask(before) });
        } else if (raw.type === "set_done") {
          if (typeof raw.done !== "boolean") throw new Error("完成状态不正确");
          const beforeSnapshot = cloneAiTask(before);
          before.done = raw.done;
          before.completedAt = raw.done ? now : null;
          actions.push({ type: "set_done", task_id: id, done: raw.done, before: beforeSnapshot, after: cloneAiTask(before) });
        } else {
          const beforeSnapshot = cloneAiTask(before);
          const draft = aiTaskDraft(raw.patch, before);
          const after = normalizeAiTask(draft, id, now, before);
          Object.assign(before, after);
          actions.push({ type: "update_task", task_id: id, before: beforeSnapshot, after: cloneAiTask(after) });
        }
        continue;
      }
      if (raw.type === "rename_tag" || raw.type === "delete_tag") {
        const from = aiText(raw.type === "rename_tag" ? raw.from : raw.tag, "标签", 30, true);
        const key = `${raw.type}:${from}`;
        if (touchedTags.has(key)) throw new Error("同一标签在一次计划中只能操作一项");
        touchedTags.add(key);
        const count = working.filter((task) => task.tags.includes(from)).length;
        if (!count) throw new Error(`找不到标签「${from}」`);
        if (raw.type === "delete_tag") {
          for (const task of working) task.tags = task.tags.filter((tag) => tag !== from);
          actions.push({ type: "delete_tag", tag: from, count });
        } else {
          const to = aiText(raw.to, "新标签", 30, true);
          for (const task of working) task.tags = [...new Set(task.tags.map((tag) => tag === from ? to : tag))];
          actions.push({ type: "rename_tag", from, to, count });
        }
        continue;
      }
      throw new Error(`第 ${index + 1} 项 AI 操作类型不受支持`);
    }
    return { reply: plan.reply, actions };
  }

  function normalizeAiTask(draft, id, now, current = null) {
    return {
      id,
      title: draft.title,
      start: draft.start,
      due: draft.due,
      done: current ? current.done : false,
      note: draft.note,
      priority: draft.priority,
      tags: draft.tags,
      repeat: draft.repeat,
      repeatDays: draft.repeatDays,
      createdAt: current ? current.createdAt : now,
      completedAt: current ? current.completedAt : null,
      generatedFrom: current ? current.generatedFrom : null,
      generatedNextId: current ? current.generatedNextId : null,
      updatedAt: now,
      ord: current ? current.ord : null,
    };
  }

  return {
    MAX_ARCHIVE_BYTES,
    MAX_ARCHIVE_TEXT_BYTES,
    MAX_IMPORT_TASKS,
    NOTIFICATION_LOOKBACK_MS,
    NOTIFICATION_RETENTION_MS,
    ARCHIVE_ALIASES,
    diffTaskSignatures,
    applyOp,
    foldOps,
    mapLegacyRow,
    stableTaskSignature,
    validateArchive,
    parseNotifiedDue,
    canCommitAccountSnapshot,
    canCommitSbRefresh,
    shouldNotifyTask,
    parseAiPlan,
    validateAiPlan,
    aiPlanClaimsExecutionWithoutActions,
    aiExecutionReply,
  };
});
