"use strict";

/* ============================================================
 * 待办清单 - Web 内核
 * M1：添加 / 编辑 / 删除 / 完成 / 筛选 / 排序 / 本地持久化
 * M2：备注 / 批量清理 / 拖拽排序 / 到期提醒 / 标签 / 优先级
 *     主题切换 / 搜索 / 导入导出 / 重复任务（每日 / 每周指定星期）
 * 按天日程：任务可设开始日期，每天一栏，左右切换 + 小日历选择
 * ============================================================ */

/* ---------------- 存储层 ----------------
 * Electron：整份快照经 IPC 落盘 userData/todolist-data.json（防抖 250ms，关窗前同步刷盘）；
 * 浏览器开发模式：自动回退 localStorage。接口与 localStorage 一致。 */
const LS = (() => {
  const api = typeof window !== "undefined" ? window.electronAPI : null;
  if (api && api.storeRead) {
    const snap = api.storeRead() || {};
    let timer = null;
    let storageFailed = false;
    const dump = () => JSON.stringify(snap);
    const reportFailure = (error) => {
      storageFailed = true;
      console.error("本地存档写入失败", error);
      if (typeof toast === "function") toast("存档写入失败，请检查磁盘空间或文件权限");
    };
    const schedule = () => {
      clearTimeout(timer);
      timer = setTimeout(() => {
        Promise.resolve(api.storeWrite(dump())).then((ok) => {
          if (ok !== true) reportFailure(new Error("主进程未确认存档写入"));
          else storageFailed = false;
        }, reportFailure);
      }, 250);
    };
    window.addEventListener("beforeunload", () => {
      clearTimeout(timer);
      const ok = api.storeFlush(dump());
      if (ok !== true) reportFailure(new Error("关窗前同步刷盘失败"));
    });
    return {
      getItem: (k) => (Object.prototype.hasOwnProperty.call(snap, k) ? snap[k] : null),
      setItem: (k, v) => { snap[k] = String(v); schedule(); },
      removeItem: (k) => { delete snap[k]; schedule(); },
    };
  }
  return localStorage;
})();

/* ---------------- 数据层 ---------------- */
const STORAGE_KEY = "todo.tasks.v1";
const SETTINGS_KEY = "todo.settings.v1";
const ACCOUNTS_KEY = "todolist_accounts";
const SESSION_KEY = "todolist_session";
const ACCOUNT_DATA_KEY = "todolist.accountData.v1";
const LOCAL_ACCOUNT_KEY = "local";
const CORE = globalThis.TodoCore;
if (!CORE) throw new Error("缺少 todo-core.js，应用无法启动");
/* v6 同步层存储键：必须在此声明（启动时即会用到，
 * 若放在文件后段的 v6 区块会触发 TDZ ReferenceError 中断整个脚本）。
 * v6 只保留 outbox（待推流水）与 cursor（已折叠到的服务端 seq），
 * 旧的 applied 去重环 / taskMeta LWW 元数据 / ckpt 检查点状态全部删除，
 * 设备上遗留的旧键不再读取（无害残留，下次重置数据自然消失）。 */
const OP_OUTBOX_KEY = "todolist.ops.outbox.v1";
const OP_CURSOR_KEY = "todolist.ops.cursor.v1";
/* 设备标识：安装级、全局键（不随账号变），仅用于 tasks_op.device_id 观测列，
 * 不参与任何定序/合并判断（v6 定序完全靠服务端 seq）。首次推送时惰性生成。 */
const DEVICE_ID_KEY = "todolist.deviceId.v1";

let tasks = loadTasks();
const DEFAULT_SETTINGS = {
  theme: "light", sortMode: "due", sound: true, notifications: true, closeBehavior: "tray", style: "things", accent: "blue",
};
let settings = Object.assign({}, DEFAULT_SETTINGS, loadSettings());
if (!["things", "soft"].includes(settings.style)) settings.style = "things";
let activeDataKey = LS.getItem(SESSION_KEY) || LOCAL_ACCOUNT_KEY;
let currentFilter = "all";
let reminderDismissed = false;
let activeTags = new Set(); // 当前标签筛选（多选）
let tagsOpen = false;        // 标签悬浮窗是否打开
let tagManaging = false;     // 悬浮窗当前是管理视图（false 为筛选视图）
let tagsExpanded = false;    // 是否展开全部标签
let tagQuery = "";           // 标签搜索关键词
let tagAction = null;        // 当前标签操作 { kind, from }
let searchQuery = "";        // 搜索关键词（小写）
let editingId = null;        // 当前编辑的任务 id（null 表示新建）
let composerMode = "manual";
let confirmCallback = null;  // 确认弹窗回调
let dragId = null;           // 正在拖拽的任务 id
let dropPos = null;          // 拖拽落点 { id, before }
let selectedDate = todayKey(); // 当前查看的日期（YYYY-MM-DD）
let calMonth = new Date();     // 小日历显示的月份

function loadTasks() {
  try {
    const raw = LS.getItem(STORAGE_KEY);
    const arr = raw ? JSON.parse(raw) : [];
    const list = Array.isArray(arr)
      ? arr.filter((t) => t && typeof t === "object").map(normalizeTask)
      : [];
    list.forEach((t, i) => { if (typeof t.ord !== "number") t.ord = i; }); // 旧数据补序号
    return list;
  } catch {
    return [];
  }
}

function saveTasks() {
  if (!applyingRemote) {
    // 逐条比对签名：内容变了的盖 updatedAt
    // v6：diff 的同时产出 set/del op 入 outbox（纯按序流水，无墓碑/LWW 元数据）
    const now = Date.now();
    const recordOps = oplogActive();
    const delta = CORE.diffTaskSignatures(lastSig, tasks, packTask, now);
    const added = delta.added;
    const changed = delta.changed;
    const removed = delta.removed;
    // lastSig 在入队时推进（而非推送 2xx 后）：防抖窗口内多次改动若基线不前进，
    // 中间状态会丢失、删除会被漏记；outbox 才是重试依据，签名只负责变更检测。
    lastSig = delta.next;
    if (recordOps) emitTaskOps(added, changed, removed, now);
  } else {
    lastSig = new Map(tasks.map((t) => [t.id, JSON.stringify(packTask(t))]));
  }
  LS.setItem(STORAGE_KEY, JSON.stringify(tasks));
  persistAccountData();
  if (onTasksSaved) onTasksSaved();
}

function loadSettings() {
  try {
    return JSON.parse(LS.getItem(SETTINGS_KEY)) || {};
  } catch {
    return {};
  }
}

function saveSettings() {
  if (!applyingRemote) {
    settings.modified = Date.now();
    // v6：设置内容变了才记一条 settings op（modified 本身不参与比较）
    if (oplogActive()) {
      const sig = settingsContentSig();
      if (sig !== lastSettingsSig) {
        lastSettingsSig = sig;
        enqueueOp({ type: "settings", task_id: null, payload: settingsSubset() });
      }
    }
  }
  LS.setItem(SETTINGS_KEY, JSON.stringify(settings));
  persistAccountData();
  if (onTasksSaved) onTasksSaved();
}

/* ---------------- 历史快照（撤销依据）已退役 ----------------
 * v4 的 deletions 墓碑表与"合并撤销快照"一并删除：
 * v6 删除信号只走 del op（按序回放天然生效）；撤销快照从未有消费方。
 */

let lastSig = new Map(tasks.map((t) => [t.id, JSON.stringify(packTask(t))]));
let applyingRemote = false;
let onTasksSaved = null; // 云同步模块注入：数据变更后调度自动推送
var getSyncStatus = null; // 云同步模块注入：查询同步状态

function normalizeTask(t) {
  return {
    id: t.id || uid(),
    title: String(t.title || "未命名任务"),
    // start: 开始日期 "YYYY-MM-DD"（任务从这天起出现在日程里）
    start: /^\d{4}-\d{2}-\d{2}$/.test(t.start) ? t.start : null,
    due: t.due || null,
    done: !!t.done,
    note: typeof t.note === "string" ? t.note : "",
    priority: ["high", "medium", "low"].includes(t.priority) ? t.priority : "none",
    tags: Array.isArray(t.tags) ? [...new Set(t.tags.filter(Boolean))] : [],
    repeat: ["daily", "weekly"].includes(t.repeat) ? t.repeat : "none",
    // repeatDays: 每周重复时选中的星期（0=周日 … 6=周六）
    repeatDays: Array.isArray(t.repeatDays)
      ? [...new Set(t.repeatDays.filter((d) => Number.isInteger(d) && d >= 0 && d <= 6))].sort()
      : [],
    // 排序序号（手动模式位置，跨端同步；旧数据加载时补）
    ord: typeof t.ord === "number" ? t.ord : null,
    createdAt: t.createdAt || Date.now(),
    // updatedAt: 最后修改时刻（v4 云同步合并依据），旧数据回退创建时间
    updatedAt: typeof t.updatedAt === "number" ? t.updatedAt : (typeof t.createdAt === "number" ? t.createdAt : Date.now()),
    // completedAt: 完成时刻（毫秒），用于让已完成任务保留在完成当天的栏目
    completedAt: typeof t.completedAt === "number" ? t.completedAt : null,
    // 重复任务链的内部记录：generatedFrom=由哪个任务生成；generatedNextId=完成时生成的下一期
    generatedFrom: t.generatedFrom || null,
    generatedNextId: t.generatedNextId || null,
  };
}

function uid() {
  return typeof crypto !== "undefined" && crypto.randomUUID
    ? crypto.randomUUID()
    : Date.now().toString(36) + Math.random().toString(36).slice(2, 10);
}

// 设备标识：惰性生成一个安装级随机串并持久化，之后每条 op 推送都带上它。
// 仅供云端 tasks_op.device_id 观测列使用，绝不参与定序/合并（那是服务端 seq 的职责）。
function deviceId() {
  let id = LS.getItem(DEVICE_ID_KEY);
  if (!id) {
    id = uid();
    LS.setItem(DEVICE_ID_KEY, id);
  }
  return id;
}

/* ---------------- 工具函数 ---------------- */
const $ = (sel) => document.querySelector(sel);

const WEEKDAY_CN = ["日", "一", "二", "三", "四", "五", "六"];

function todayKey() {
  const d = new Date();
  return `${d.getFullYear()}-${pad(d.getMonth() + 1)}-${pad(d.getDate())}`;
}

// "YYYY-MM-DDTHH:mm" 或 "YYYY-MM-DD" → "YYYY-MM-DD"
function dateKeyOf(dtStr) {
  return String(dtStr).slice(0, 10);
}

function shiftDateKey(key, delta) {
  const [y, m, d] = key.split("-").map(Number);
  const dt = new Date(y, m - 1, d + delta);
  return `${dt.getFullYear()}-${pad(dt.getMonth() + 1)}-${pad(dt.getDate())}`;
}

function dayLabel(key) {
  const [y, m, d] = key.split("-").map(Number);
  const wd = WEEKDAY_CN[new Date(y, m - 1, d).getDay()];
  const base = `${m}月${d}日 · 周${wd}`;
  if (key === todayKey()) return `今天 · ${base}`;
  if (key === shiftDateKey(todayKey(), 1)) return `明天 · ${base}`;
  if (key === shiftDateKey(todayKey(), -1)) return `昨天 · ${base}`;
  return `${y}年${base}`;
}

function isOverdue(task) {
  return !task.done && task.due && new Date(task.due).getTime() < Date.now();
}

function isDueToday(task) {
  if (task.done || !task.due || isOverdue(task)) return false;
  return dateKeyOf(task.due) === todayKey();
}

function pad(n) {
  return String(n).padStart(2, "0");
}

// 毫秒时间戳 → 本地 "YYYY-MM-DD"
function tsKey(ts) {
  const d = new Date(ts);
  return `${d.getFullYear()}-${pad(d.getMonth() + 1)}-${pad(d.getDate())}`;
}

function formatDue(due) {
  const d = new Date(due);
  const now = new Date();
  const startToday = new Date(now.getFullYear(), now.getMonth(), now.getDate());
  const startDue = new Date(d.getFullYear(), d.getMonth(), d.getDate());
  const diffDays = Math.round((startDue - startToday) / 86400000);
  const time = `${pad(d.getHours())}:${pad(d.getMinutes())}`;
  if (diffDays === 0) return `今天 ${time}`;
  if (diffDays === 1) return `明天 ${time}`;
  if (diffDays === -1) return `昨天 ${time}`;
  return `${d.getFullYear()}-${pad(d.getMonth() + 1)}-${pad(d.getDate())} ${time}`;
}

function toLocalInputValue(d) {
  return `${d.getFullYear()}-${pad(d.getMonth() + 1)}-${pad(d.getDate())}T${pad(d.getHours())}:${pad(d.getMinutes())}`;
}

// 计算重复任务的下一期截止时间
function nextDue(dueStr, repeat, repeatDays) {
  const d = new Date(dueStr);
  if (repeat === "daily") {
    d.setDate(d.getDate() + 1);
  } else if (repeat === "weekly") {
    const days = repeatDays && repeatDays.length ? repeatDays : [d.getDay()];
    for (let i = 1; i <= 7; i++) {
      const c = new Date(d);
      c.setDate(d.getDate() + i);
      if (days.includes(c.getDay())) {
        d.setDate(d.getDate() + i);
        break;
      }
    }
  }
  return toLocalInputValue(d);
}

const PRIORITY_LABEL = { high: "高", medium: "中", low: "低", none: "无" };

function repeatLabel(t) {
  if (t.repeat === "daily") return "每日";
  if (t.repeat === "weekly") {
    const days = t.repeatDays.length
      ? t.repeatDays.map((d) => WEEKDAY_CN[d]).join("")
      : "?";
    return `每周${days}`;
  }
  return "";
}

let toastTimer = null;
function toast(msg) {
  const el = $("#toast");
  el.textContent = msg;
  el.classList.add("show");
  clearTimeout(toastTimer);
  toastTimer = setTimeout(() => el.classList.remove("show"), 2600);
}

/* ---------------- 完成动效：音效 + 彩带 ---------------- */
let audioCtx = null;
function playCompleteSound() {
  try {
    audioCtx = audioCtx || new (window.AudioContext || window.webkitAudioContext)();
    if (audioCtx.state === "suspended") audioCtx.resume();
    const t0 = audioCtx.currentTime;
    // 轻快的上滑"啵"声
    const o1 = audioCtx.createOscillator();
    const g1 = audioCtx.createGain();
    o1.type = "triangle";
    o1.frequency.setValueAtTime(520, t0);
    o1.frequency.exponentialRampToValueAtTime(880, t0 + 0.08);
    g1.gain.setValueAtTime(0.1, t0);
    g1.gain.exponentialRampToValueAtTime(0.001, t0 + 0.18);
    o1.connect(g1).connect(audioCtx.destination);
    o1.start(t0);
    o1.stop(t0 + 0.2);
    // 高频"叮"的星光音
    const o2 = audioCtx.createOscillator();
    const g2 = audioCtx.createGain();
    o2.type = "sine";
    o2.frequency.setValueAtTime(1318, t0 + 0.06);
    g2.gain.setValueAtTime(0.0001, t0);
    g2.gain.setValueAtTime(0.07, t0 + 0.06);
    g2.gain.exponentialRampToValueAtTime(0.001, t0 + 0.38);
    o2.connect(g2).connect(audioCtx.destination);
    o2.start(t0 + 0.06);
    o2.stop(t0 + 0.42);
  } catch {}
}

const CONFETTI_COLORS = ["#4f6ef2", "#f59e0b", "#ef4444", "#10b981", "#8b5cf6", "#f43f5e"];

function burstConfetti(x, y) {
  const n = 14;
  for (let i = 0; i < n; i++) {
    const p = document.createElement("span");
    p.className = "confetti-piece";
    const angle = (Math.PI * 2 * i) / n + Math.random() * 0.6;
    const dist = 48 + Math.random() * 55;
    p.style.left = x + "px";
    p.style.top = y + "px";
    p.style.setProperty("--tx", Math.cos(angle) * dist + "px");
    p.style.setProperty("--ty", Math.sin(angle) * dist - 36 + "px");
    p.style.setProperty("--rot", Math.round(Math.random() * 540 - 270) + "deg");
    p.style.background = CONFETTI_COLORS[i % CONFETTI_COLORS.length];
    p.style.width = 5 + Math.random() * 3 + "px";
    p.style.height = 8 + Math.random() * 4 + "px";
    if (Math.random() < 0.4) p.style.borderRadius = "50%";
    p.style.animationDelay = Math.round(Math.random() * 60) + "ms";
    p.addEventListener("animationend", () => p.remove());
    document.body.appendChild(p);
  }
}

/* ---------------- 按天归属与筛选 ---------------- */
// 任务是否出现在 selectedDate 这一天的栏目里
function inSelectedDay(t) {
  const D = selectedDate;
  const s = t.start;
  const e = t.due ? dateKeyOf(t.due) : null;
  // 已完成的任务额外保留在"完成当天"的栏目里，不会点完就凭空消失
  const doneHere = t.done && t.completedAt && tsKey(t.completedAt) === D;
  if (!s && !e) return true; // 未安排日期的任务：每天都显示（列表末尾单独分组）
  if (s && !e) return t.done ? D === s || doneHere : D >= s; // 只有开始日期：从开始日起持续显示
  // 有截止时间（可能还有开始日期）
  const inWindow = s ? D >= s && D <= e : D === e;
  // 未完成且已过期的任务，额外显示在"今天"这一栏，避免被漏掉
  const overdueOnToday = !t.done && D === todayKey() && e < D;
  return inWindow || overdueOnToday || doneHere;
}

function matchTask(t) {
  // 搜索时跨所有日期查找，否则限定在当前日期栏
  if (!searchQuery && !inSelectedDay(t)) return false;
  switch (currentFilter) {
    case "active": if (t.done) return false; break;
    case "completed": if (!t.done) return false; break;
    case "overdue": if (!isOverdue(t)) return false; break;
  }
  if (activeTags.size && !t.tags.some((x) => activeTags.has(x))) return false;
  if (searchQuery) {
    const inTitle = t.title.toLowerCase().includes(searchQuery);
    const inNote = t.note.toLowerCase().includes(searchQuery);
    if (!inTitle && !inNote) return false;
  }
  return true;
}

const PRIORITY_WEIGHT = { high: 0, medium: 1, low: 2, none: 3 };

function sortedVisible() {
  const visible = tasks.filter(matchTask);
  if (settings.sortMode === "manual") return visible; // 保持数组顺序（自定义）
  if (settings.sortMode === "priority") {
    // 混合排序：优先级为主，截止时间为辅
    visible.sort((a, b) => {
      const w = PRIORITY_WEIGHT[a.priority] - PRIORITY_WEIGHT[b.priority];
      if (w !== 0) return w;
      if (a.due && b.due) return a.due.localeCompare(b.due);
      if (a.due) return -1;
      if (b.due) return 1;
      return b.createdAt - a.createdAt;
    });
    return visible;
  }
  // 默认：按截止时间由近到远，无截止时间排最后
  visible.sort((a, b) => {
    if (a.due && b.due) return a.due.localeCompare(b.due);
    if (a.due) return -1;
    if (b.due) return 1;
    return b.createdAt - a.createdAt;
  });
  return visible;
}

/* ---------------- 渲染 ---------------- */
const EDIT_SVG =
  '<svg viewBox="0 0 24 24" width="15" height="15" fill="none" stroke="currentColor" stroke-width="2" stroke-linecap="round" stroke-linejoin="round"><path d="M17 3a2.83 2.83 0 1 1 4 4L7.5 20.5 2 22l1.5-5.5Z"/></svg>';
const TRASH_SVG =
  '<svg viewBox="0 0 24 24" width="15" height="15" fill="none" stroke="currentColor" stroke-width="2" stroke-linecap="round" stroke-linejoin="round"><path d="M3 6h18"/><path d="M19 6v14a2 2 0 0 1-2 2H7a2 2 0 0 1-2-2V6"/><path d="M8 6V4a2 2 0 0 1 2-2h4a2 2 0 0 1 2 2v2"/></svg>';
const REPEAT_SVG =
  '<svg viewBox="0 0 24 24" fill="none" stroke="currentColor" stroke-width="2" stroke-linecap="round" stroke-linejoin="round"><path d="m17 2 4 4-4 4"/><path d="M3 11v-1a4 4 0 0 1 4-4h14"/><path d="m7 22-4-4 4-4"/><path d="M21 13v1a4 4 0 0 1-4 4H3"/></svg>';
const MERGE_SVG =
  '<svg viewBox="0 0 24 24" fill="none" stroke="currentColor" stroke-width="2" stroke-linecap="round" stroke-linejoin="round"><path d="m8 6 4-4 4 4M12 2v13M4 18l4 4M4 18v4h4M20 18l-4 4M20 18v4h-4"/></svg>';

function render() {
  const list = $("#taskList");
  const scrollTop = list.scrollTop;
  // FLIP 下沉到 render：任何来源（本机/云端回放）导致的行位置变化统一播位移动画
  const previousRects = new Map(
    [...list.querySelectorAll(".task-item")].map((el) => [el.dataset.id, el.getBoundingClientRect()])
  );
  $("#dateLabelText").textContent = dayLabel(selectedDate);
  $("#todayBtn").classList.toggle("hidden", selectedDate === todayKey());
  renderList();
  renderCounts();
  renderTagPanel();
  checkReminders(); // 任务增删改后即时刷新到期提醒横幅
  list.scrollTop = scrollTop; // 定期刷新/云同步重绘时不跳动列表
  animateTaskReorder(previousRects);
}

function renderList() {
  const list = $("#taskList");
  list.innerHTML = "";
  const visible = sortedVisible();
  $("#emptyState").classList.toggle("hidden", visible.length > 0);
  $(".empty-text").textContent = emptyText();
  // 有日期的任务在前，未安排日期的任务归到"未安排"分组
  const scheduled = visible.filter((t) => t.start || t.due);
  const unscheduled = visible.filter((t) => !t.start && !t.due);
  for (const t of scheduled) list.appendChild(renderTask(t));
  if (unscheduled.length > 0) {
    const div = document.createElement("li");
    div.className = "day-divider";
    div.textContent = "未安排日期";
    list.appendChild(div);
    for (const t of unscheduled) list.appendChild(renderTask(t));
  }
}

function emptyText() {
  if (searchQuery) return "没有匹配的任务";
  if (tasks.length === 0) return "还没有任务，点右下角 + 添加";
  if (activeTags.size) return `标签「${[...activeTags].join("、")}」下暂无任务`;
  switch (currentFilter) {
    case "active": return "这一天没有未完成的任务，干得漂亮";
    case "completed": return "这一天还没有已完成的任务";
    case "overdue": return "没有过期任务";
    default: return "这一天没有任务，切换日期看看";
  }
}

function renderCounts() {
  const dayTasks = tasks.filter(inSelectedDay);
  const counts = { all: dayTasks.length, active: 0, completed: 0, overdue: 0 };
  for (const t of dayTasks) {
    if (t.done) {
      counts.completed++;
    } else {
      counts.active++;
      if (isOverdue(t)) counts.overdue++;
    }
  }
  for (const [key, n] of Object.entries(counts)) {
    const el = $(`#filters [data-filter="${key}"] .count`);
    if (el) el.textContent = n;
  }
  updateSegPill($("#filters"));
}

function tagUsage() {
  const counts = new Map();
  for (const t of tasks) {
    for (const tag of new Set(t.tags)) counts.set(tag, (counts.get(tag) || 0) + 1);
  }
  return [...counts.entries()].sort((a, b) => b[1] - a[1] || a[0].localeCompare(b[0], "zh-CN"));
}

function syncTagFilterModal(focus = true) {
  const modal = $("#tagFilterModal");
  const shouldOpen = tagsOpen && tagUsage().length > 0;
  if (shouldOpen) {
    if (modal.classList.contains("hidden")) showModal("tagFilterModal", "#tagSearchInput", "#tagToggleBtn", focus);
    return true;
  }
  if (modal.classList.contains("hidden")) return false;
  tagManaging = false;
  syncTagView();
  if (!focus) {
    clearTimeout(modal.closeTimer);
    modal.classList.remove("closing");
    modal.classList.add("hidden");
    syncChromeTheme();
    return false;
  }
  hideModal("tagFilterModal");
  return false;
}

// 在同一个悬浮窗内切换筛选视图与管理视图。
function syncTagView() {
  const manage = tagManaging;
  const panel = $("#tagPanel");
  if (panel) panel.setAttribute("data-view", manage ? "manage" : "filter");
  const modal = $("#tagFilterModal");
  if (modal) modal.setAttribute("aria-label", manage ? "标签管理" : "标签筛选");
  $("#tagFilterHead").classList.toggle("hidden", manage);
  $("#tagManageHead").classList.toggle("hidden", !manage);
  $("#tagFilterBody").classList.toggle("hidden", manage);
  $("#tagFilterFoot").classList.toggle("hidden", manage);
  $("#tagManageBody").classList.toggle("hidden", !manage);
  $("#tagManageFoot").classList.toggle("hidden", !manage);
}

function renderTagPanel() {
  const btn = $("#tagToggleBtn");
  const usage = tagUsage();
  const known = new Set(usage.map(([tag]) => tag));
  for (const tag of [...activeTags]) if (!known.has(tag)) activeTags.delete(tag);
  btn.classList.toggle("disabled", usage.length === 0);
  btn.classList.toggle("on", tagsOpen || activeTags.size > 0);
  if (!tagsOpen && usage.length === 0) syncTagFilterModal(false);
  if (tagsOpen) syncTagView();

  const query = tagQuery.trim().toLowerCase();
  const filtered = usage.filter(([tag]) => tag.toLowerCase().includes(query));
  const common = query ? [] : usage.slice(0, 4);
  const all = tagsExpanded || query ? filtered : filtered.slice(0, 6);
  $("#tagCommonGroup").classList.toggle("hidden", common.length === 0);
  $("#tagAllGroup").classList.toggle("hidden", filtered.length === 0);
  $("#tagSearchEmpty").classList.toggle("hidden", filtered.length > 0);
  $("#tagCommonChips").replaceChildren(...common.map(([tag, count]) => tagChip(tag, count)));
  $("#tagAllChips").replaceChildren(...all.map(([tag, count]) => tagChip(tag, count)));
  const more = $("#tagMoreBtn");
  more.classList.toggle("hidden", query.length > 0 || filtered.length <= 6);
  more.textContent = tagsExpanded ? "收起 ▴" : `展开全部 ${filtered.length} 个 ▾`;
  $("#tagSelectionText").textContent = `已选 ${activeTags.size} 个标签`;
  $("#tagClearBtn").classList.toggle("disabled", activeTags.size === 0);
  if (tagManaging) renderTagManage();
}

function tagChip(tag, count) {
  const chip = document.createElement("button");
  chip.type = "button";
  chip.className = "tp-chip" + (activeTags.has(tag) ? " selected" : "");
  chip.setAttribute("aria-pressed", String(activeTags.has(tag)));
  if (activeTags.has(tag)) {
    const mark = document.createElement("span");
    mark.className = "selected-mark";
    mark.textContent = "✓";
    chip.appendChild(mark);
  }
  const name = document.createElement("span");
  name.textContent = tag;
  const badge = document.createElement("span");
  badge.className = "tag-count";
  badge.textContent = count;
  chip.append(name, badge);
  chip.addEventListener("click", () => {
    if (activeTags.has(tag)) activeTags.delete(tag);
    else activeTags.add(tag);
    render();
  });
  return chip;
}

function openTagManage() {
  if (!tagsOpen) return;
  closeTagAction();
  tagManaging = true;
  renderTagManage();
  syncTagView();
  const back = $("#tagManageBack");
  if (back) back.focus();
}

function exitTagManage() {
  closeTagAction();
  tagManaging = false;
  syncTagView();
  const manageBtn = $("#tagManageBtn");
  if (manageBtn) manageBtn.focus();
}

function closeTagAction() {
  tagAction = null;
  $("#tagActionEditor").classList.add("hidden");
  $("#tagActionInput").value = "";
  $("#tagActionField").classList.remove("hidden");
  $("#tagMergeTargets").classList.add("hidden");
  $("#tagMergeTargets").replaceChildren();
  $("#tagMergeTarget").replaceChildren();
}

function selectMergeTarget(tag) {
  $("#tagMergeTarget").value = tag;
  for (const chip of $("#tagMergeTargets").children) {
    const selected = chip.dataset.tag === tag;
    chip.classList.toggle("selected", selected);
    chip.setAttribute("aria-pressed", String(selected));
  }
}

function renderMergeTargetChips(targets, selectedTag) {
  $("#tagMergeTarget").replaceChildren(...targets.map((tag) => {
    const option = document.createElement("option");
    option.value = tag;
    option.textContent = tag;
    return option;
  }));
  $("#tagMergeTargets").replaceChildren(...targets.map((tag) => {
    const chip = document.createElement("button");
    chip.type = "button";
    chip.className = "tp-chip" + (tag === selectedTag ? " selected" : "");
    chip.dataset.tag = tag;
    chip.setAttribute("aria-pressed", String(tag === selectedTag));
    chip.textContent = tag;
    chip.addEventListener("click", () => selectMergeTarget(tag));
    return chip;
  }));
}

function openTagAction(kind, from) {
  tagAction = { kind, from };
  const editor = $("#tagActionEditor");
  const field = $("#tagActionField");
  const input = $("#tagActionInput");
  const targetsWrap = $("#tagMergeTargets");
  editor.classList.remove("hidden");
  if (kind === "rename") {
    field.classList.remove("hidden");
    targetsWrap.classList.add("hidden");
    targetsWrap.replaceChildren();
    input.classList.remove("hidden");
    $("#tagActionTitle").textContent = `重命名「${from}」`;
    $("#tagActionConfirm").textContent = "保存";
    input.value = from;
    requestAnimationFrame(() => { input.focus(); input.select(); });
  } else {
    field.classList.add("hidden");
    targetsWrap.classList.remove("hidden");
    input.classList.add("hidden");
    $("#tagActionTitle").textContent = `合并「${from}」到`;
    $("#tagActionConfirm").textContent = "合并";
    const targets = tagUsage().map(([tag]) => tag).filter((tag) => tag !== from);
    renderMergeTargetChips(targets, targets[0] || "");
    targetsWrap.querySelector(".tp-chip")?.focus();
  }
}

function confirmTagAction() {
  if (!tagAction) return;
  const { kind, from } = tagAction;
  if (kind === "rename") {
    const to = $("#tagActionInput").value.trim();
    if (!to || to.length > 30) {
      toast("标签长度需为 1–30 个字符");
      return;
    }
    if (to === from) {
      closeTagAction();
      return;
    }
    if (tagUsage().some(([tag]) => tag === to)) {
      toast("该标签已存在，请使用合并");
      return;
    }
    let count = 0;
    for (const task of tasks) {
      if (!task.tags.includes(from)) continue;
      task.tags = [...new Set(task.tags.map((tag) => tag === from ? to : tag))];
      count += 1;
    }
    if (activeTags.delete(from)) activeTags.add(to);
    saveTasks();
    closeTagAction();
    renderTagManage();
    renderTagPanel();
    render();
    toast(`已将「${from}」重命名为「${to}」，更新 ${count} 个任务`);
    return;
  }
  const to = $("#tagMergeTarget").value;
  if (!to) {
    toast("没有可合并的目标标签");
    return;
  }
  let count = 0;
  for (const task of tasks) {
    if (!task.tags.includes(from)) continue;
    task.tags = [...new Set(task.tags.map((tag) => tag === from ? to : tag))];
    count += 1;
  }
  if (activeTags.delete(from)) activeTags.add(to);
  saveTasks();
  closeTagAction();
  renderTagManage();
  renderTagPanel();
  render();
  toast(`已将「${from}」合并到「${to}」，更新 ${count} 个任务`);
}

function deleteTagAction(tag) {
  openConfirm("删除标签", `确定从所有任务中删除标签「${tag}」吗？任务本身不会被删除。`, () => {
    let count = 0;
    for (const task of tasks) {
      if (!task.tags.includes(tag)) continue;
      task.tags = task.tags.filter((item) => item !== tag);
      count += 1;
    }
    activeTags.delete(tag);
    saveTasks();
    closeTagAction();
    renderTagManage();
    renderTagPanel();
    render();
    toast(`已删除标签「${tag}」，更新 ${count} 个任务`);
  }, "删除");
}

function renderTagManage() {
  const list = $("#tagManageList");
  const usage = tagUsage();
  const count = $("#tagManageCount");
  if (count) count.textContent = `共 ${usage.length} 个标签`;
  list.replaceChildren();
  if (usage.length === 0) {
    const empty = document.createElement("p");
    empty.className = "manage-empty";
    empty.textContent = "还没有标签，可在新建或编辑任务时添加";
    list.appendChild(empty);
    return;
  }
  const colors = ["var(--accent)", "var(--accent2)", "var(--warn)", "var(--ok)", "var(--p-low)", "var(--danger)"];
  usage.forEach(([tag, count], index) => {
    const row = document.createElement("div");
    row.className = "manage-row";
    const dot = document.createElement("span");
    dot.className = "manage-dot";
    dot.style.background = colors[index % colors.length];
    const name = document.createElement("span");
    name.className = "manage-name";
    name.textContent = tag;
    const badge = document.createElement("span");
    badge.className = "manage-count";
    badge.textContent = `${count} 个任务`;
    const ops = document.createElement("div");
    ops.className = "manage-ops";
    for (const [kind, label, svg] of [["rename", "重命名", EDIT_SVG], ["merge", "合并", MERGE_SVG], ["delete", "删除", TRASH_SVG]]) {
      const button = document.createElement("button");
      button.type = "button";
      button.className = kind === "delete" ? "delete" : "";
      button.title = label;
      button.setAttribute("aria-label", `${label}标签 ${tag}`);
      button.innerHTML = svg;
      button.addEventListener("click", () => {
        if (kind === "delete") deleteTagAction(tag);
        else openTagAction(kind, tag);
      });
      ops.appendChild(button);
    }
    row.append(dot, name, badge, ops);
    list.appendChild(row);
  });
}

function iconButton(kind, title) {
  const b = document.createElement("button");
  b.type = "button";
  b.className = `icon-btn icon-${kind}`;
  b.title = title;
  b.setAttribute("aria-label", title);
  b.innerHTML = kind === "edit" ? EDIT_SVG : TRASH_SVG;
  return b;
}

function renderTask(t) {
  const li = document.createElement("li");
  li.className =
    "task-item" +
    (t.done ? " done" : "") +
    (isOverdue(t) ? " overdue" : "") +
    (t.priority !== "none" ? " p-" + t.priority : "");
  if (t.priority !== "none") li.title = `优先级：${PRIORITY_LABEL[t.priority]}`;
  li.dataset.id = t.id;
  li.draggable = true;

  // 完成复选框
  const cb = document.createElement("input");
  cb.type = "checkbox";
  cb.className = "task-check";
  cb.checked = t.done;
  cb.title = t.done ? "标记为未完成" : "标记为完成";
  cb.setAttribute("aria-label", "标记完成");
  cb.addEventListener("change", () => toggleDone(t, cb.checked, cb));

  // 主体
  const main = document.createElement("div");
  main.className = "task-main";

  // 标题行（优先级用卡片左侧色条表达，见 CSS .p-*）
  const titleRow = document.createElement("div");
  titleRow.className = "task-title-row";
  const title = document.createElement("span");
  title.className = "task-title";
  title.textContent = t.title;
  titleRow.appendChild(title);

  // 元信息行：开始日期 + 截止时间 + 标签 + 重复
  const meta = document.createElement("div");
  meta.className = "task-meta";
  if (t.start && (!t.due || dateKeyOf(t.due) !== t.start)) {
    const st = document.createElement("span");
    st.className = "task-start";
    st.textContent = `自 ${t.start.slice(5)}`;
    st.title = `开始日期：${t.start}`;
    meta.appendChild(st);
  }
  const due = document.createElement("span");
  due.className = "task-due" + (t.due ? "" : " no-due");
  due.textContent = t.due ? formatDue(t.due) : "无截止时间";
  meta.appendChild(due);
  for (const tag of t.tags) {
    const pill = document.createElement("span");
    pill.className = "tag-pill";
    pill.textContent = tag;
    meta.appendChild(pill);
  }
  if (t.repeat !== "none") {
    const rp = document.createElement("span");
    rp.className = "repeat-pill";
    rp.innerHTML = REPEAT_SVG;
    rp.append(repeatLabel(t));
    rp.title = `重复：${repeatLabel(t)}，完成后自动生成下一期`;
    meta.appendChild(rp);
  }

  main.append(titleRow, meta);

  // 备注（有内容才显示，默认折叠一行）；button 原生支持 Enter/空格，并保留展开状态。
  if (t.note) {
    const note = document.createElement("button");
    note.type = "button";
    note.className = "task-note" + (expandedNoteIds.has(t.id) ? " expanded" : "");
    note.textContent = t.note;
    note.title = "点击或按 Enter / 空格展开 / 折叠备注";
    note.setAttribute("aria-expanded", String(expandedNoteIds.has(t.id)));
    note.addEventListener("click", () => {
      const expanded = note.classList.toggle("expanded");
      if (expanded) expandedNoteIds.add(t.id);
      else expandedNoteIds.delete(t.id);
      note.setAttribute("aria-expanded", String(expanded));
    });
    main.appendChild(note);
  }

  // 操作按钮
  const actions = document.createElement("div");
  actions.className = "task-actions";
  const editBtn = iconButton("edit", "编辑");
  editBtn.addEventListener("click", () => openTaskModal(t.id));
  const delBtn = iconButton("trash", "删除");
  delBtn.addEventListener("click", () =>
    openConfirm("删除任务", `确定删除任务「${t.title}」吗？`, () => {
      const index = tasks.findIndex((x) => x.id === t.id);
      if (index < 0) return;
      tasks.splice(index, 1);
      if (dragId === t.id) dragId = null;
      saveTasks();
      render();
      toast("已删除任务");
    })
  );
  actions.append(editBtn, delBtn);

  // 拖拽排序
  li.addEventListener("dragstart", (e) => {
    if (settings.sortMode !== "manual") {
      settings.sortMode = "manual";
      saveSettings();
      $("#sortSelect").value = "manual";
      toast("已切换为自定义排序，可拖拽调整顺序");
    }
    dragId = t.id;
    li.classList.add("dragging");
    e.dataTransfer.effectAllowed = "move";
    try {
      e.dataTransfer.setData("text/plain", t.id);
    } catch {}
  });
  li.addEventListener("dragover", (e) => {
    e.preventDefault();
    if (!dragId || li.dataset.id === dragId) return;
    const rect = li.getBoundingClientRect();
    const before = e.clientY - rect.top < rect.height / 2;
    markDropTarget(li, before);
    dropPos = { id: li.dataset.id, before };
  });
  li.addEventListener("drop", (e) => {
    e.preventDefault();
    commitDrop();
  });
  li.addEventListener("dragend", () => {
    li.classList.remove("dragging");
    clearDropMarkers();
    commitDrop();
    dragId = null;
  });

  li.append(cb, main, actions);
  return li;
}

// 容器级兜底：拖到任务间隙 / 列表末尾时，li 上的 drop 不会触发，由 ul 接收
$("#taskList").addEventListener("dragover", (e) => e.preventDefault());
$("#taskList").addEventListener("drop", (e) => {
  e.preventDefault();
  commitDrop();
});

// ---------- 拖拽自动滚动（对齐鸿蒙：拖到列表上/下边缘时列表持续滚动） ----------
// 只作用于拖拽排序过程，不碰滚轮、不碰 transform，手动滚动仍是浏览器原生行为。
const taskListEl = $("#taskList");
const AS_EDGE = 56;   // 边缘触发区高度（px）
const AS_SPEED = 12;  // 每帧滚动量（px）
let autoScrollDir = 0;     // -1 向上滚 / 0 停止 / 1 向下滚
let autoScrollRaf = null;
let asPointer = null;      // 拖拽时指针位置（自动滚动后据此刷新落点）

function stopAutoScroll() {
  autoScrollDir = 0;
  asPointer = null;
  if (autoScrollRaf) {
    cancelAnimationFrame(autoScrollRaf);
    autoScrollRaf = null;
  }
}

function stepAutoScroll() {
  if (!autoScrollDir || !dragId) { stopAutoScroll(); return; }
  const before = taskListEl.scrollTop;
  taskListEl.scrollTop = before + autoScrollDir * AS_SPEED;
  if (taskListEl.scrollTop === before) { stopAutoScroll(); return; } // 已到顶/底
  // 列表滚动了但鼠标没动，按当前指针位置重算落点，避免指示线和实际插入位置脱节
  if (asPointer) {
    const under = document.elementFromPoint(asPointer.x, asPointer.y);
    const li = under && under.closest ? under.closest("#taskList .task-item") : null;
    if (li && li.dataset.id !== dragId) {
      const r = li.getBoundingClientRect();
      const before2 = asPointer.y - r.top < r.height / 2;
      markDropTarget(li, before2);
      dropPos = { id: li.dataset.id, before: before2 };
    }
  }
  autoScrollRaf = requestAnimationFrame(stepAutoScroll);
}

taskListEl.addEventListener("dragover", (e) => {
  if (!dragId) { stopAutoScroll(); return; }
  asPointer = { x: e.clientX, y: e.clientY };
  if (taskListEl.scrollHeight <= taskListEl.clientHeight) { stopAutoScroll(); return; } // 不满一屏没得滚
  const rect = taskListEl.getBoundingClientRect();
  let dir = 0;
  if (e.clientY - rect.top < AS_EDGE) dir = -1;
  else if (rect.bottom - e.clientY < AS_EDGE) dir = 1;
  autoScrollDir = dir;
  if (dir && !autoScrollRaf) autoScrollRaf = requestAnimationFrame(stepAutoScroll);
});

// 指针移出列表 / 拖拽结束时立刻停，避免鼠标停在边缘外列表还在滚
taskListEl.addEventListener("dragleave", (e) => {
  if (!taskListEl.contains(e.relatedTarget)) stopAutoScroll();
});
document.addEventListener("dragend", stopAutoScroll);
document.addEventListener("drop", stopAutoScroll);

// 拖拽落点视觉指示线
function clearDropMarkers() {
  const list = $("#taskList");
  list.classList.remove("drop-active");
  list.style.removeProperty("--drop-y");
}

function markDropTarget(li, before) {
  const list = $("#taskList");
  clearDropMarkers();
  const gap = 8;
  const lineHeight = 3;
  const y = before
    ? Math.max(0, li.offsetTop - (gap + lineHeight) / 2)
    : li.offsetTop + li.offsetHeight + (gap - lineHeight) / 2;
  list.style.setProperty("--drop-y", `${y}px`);
  list.classList.add("drop-active");
}

// 松手时按记录的落点直接重排 tasks 数组（幂等：drop / dragend 先后触发安全）
function commitDrop() {
  const pos = dropPos;
  dropPos = null;
  if (!dragId || !pos) return;
  const from = tasks.findIndex((x) => x.id === dragId);
  if (from === -1) return;
  const [moved] = tasks.splice(from, 1);
  let to = tasks.findIndex((x) => x.id === pos.id);
  if (to === -1) {
    tasks.splice(from, 0, moved);
    return;
  }
  if (!pos.before) to++;
  tasks.splice(to, 0, moved);
  tasks.forEach((x, i) => { x.ord = i; }); // ord 纯本地镜像数组位置（历史 q 行折叠仍需要它）
  // v6.3：顺序变更唯一经一条 order op（替代旧版整表 q set 刷屏）
  if (oplogActive()) {
    enqueueOp({ type: "order", task_id: null, payload: { ids: tasks.map((x) => x.id) } });
  }
  saveTasks();
  render(); // 位移动画已下沉到 render 内统一处理
}

function animateTaskReorder(previousRects) {
  if (window.matchMedia("(prefers-reduced-motion: reduce)").matches) return;
  requestAnimationFrame(() => {
    for (const el of document.querySelectorAll("#taskList .task-item")) {
      const previous = previousRects.get(el.dataset.id);
      if (!previous) continue;
      const current = el.getBoundingClientRect();
      const x = previous.left - current.left;
      const y = previous.top - current.top;
      if (Math.abs(x) < 0.5 && Math.abs(y) < 0.5) continue;
      el.animate(
        [{ transform: `translate(${x}px, ${y}px)` }, { transform: "translate(0, 0)" }],
        { duration: 240, easing: "cubic-bezier(0.2, 0.8, 0.2, 1)" }
      );
    }
  });
}

// 新任务的排序序号：排最后
function nextOrd() {
  let m = -1;
  for (const t of tasks) if (typeof t.ord === "number" && t.ord > m) m = t.ord;
  return m + 1;
}

/* ---------------- 完成切换 & 重复任务 ---------------- */
function setTaskDoneState(t, done) {
  t.done = done;
  t.completedAt = done ? Date.now() : null;
  let next = null;
  let withdrawn = false;

  if (done && t.repeat !== "none") {
    // 历史数据可能存在没有截止时间的重复任务：以今天 23:59 为锚点生成下一期
    let anchor = t.due;
    if (!anchor) {
      const d = new Date();
      d.setHours(23, 59, 0, 0);
      anchor = toLocalInputValue(d);
    }
    // 幂等生成：本期完成生成的"下一期"已存在时不再重复生成，
    // 防止反复勾选/取消堆积出多个相同副本
    if (!t.generatedNextId || !tasks.find((x) => x.id === t.generatedNextId)) {
      const nextDueStr = nextDue(anchor, t.repeat, t.repeatDays);
      next = normalizeTask({
        ...t,
        id: uid(),
        due: nextDueStr,
        // 新一期出现在它自己的截止日期那一栏
        start: t.start ? dateKeyOf(nextDueStr) : null,
        done: false,
        completedAt: null,
        createdAt: Date.now(),
        ord: nextOrd(),
        generatedFrom: t.id,
        generatedNextId: null,
      });
      tasks.push(next);
      t.generatedNextId = next.id;
    }
  }

  // 取消完成时，撤回由本次完成生成的"下一期"（它还没被完成），避免堆积
  if (!done && t.generatedNextId) {
    const gen = tasks.find((x) => x.id === t.generatedNextId);
    if (gen && !gen.done) {
      tasks = tasks.filter((x) => x.id !== gen.id);
      withdrawn = true;
    }
    t.generatedNextId = null;
  }
  return { next, withdrawn };
}

function toggleDone(t, done, cb) {
  // 记录复选框位置，用于完成时的彩带动效
  let fx = null;
  if (done && cb) {
    const r = cb.getBoundingClientRect();
    fx = { x: r.left + r.width / 2, y: r.top + r.height / 2 };
  }

  const result = setTaskDoneState(t, done);
  if (result.next) toast(`已生成下一期：${result.next.title}（${formatDue(result.next.due)}）`);
  if (result.withdrawn) toast("已撤回自动生成的下一期");

  saveTasks();
  render();

  // 完成瞬间：音效 + 彩带 + 弹跳划线动效
  if (done) {
    if (settings.sound !== false) playCompleteSound();
    if (fx) burstConfetti(fx.x, fx.y);
    const li = document.querySelector(`.task-item[data-id="${CSS.escape(t.id)}"]`);
    if (li) {
      li.classList.add("celebrate");
      setTimeout(() => li.classList.remove("celebrate"), 600);
    }
  }
}

/* ---------------- 新建 / 编辑弹窗 ---------------- */
const expandedNoteIds = new Set();
const modalReturnFocus = new Map();

/* 弹窗遮罩或深色主题时，让系统标题栏一起变深（原生标题栏无法被网页遮罩覆盖） */
function syncChromeTheme() {
  const api = window.electronAPI;
  if (!api || typeof api.setChromeDark !== "function") return;
  const anyModal = Boolean(document.querySelector(".modal-backdrop:not(.hidden)"));
  api.setChromeDark(anyModal || settings.theme === "dark");
}

function showModal(id, focusSelector, fallbackSelector, focus = true) {
  const modal = document.getElementById(id);
  clearTimeout(modal.closeTimer);
  modal.classList.remove("closing");
  if (modal.classList.contains("hidden")) {
    modalReturnFocus.set(id, {
      element: document.activeElement,
      fallbackSelector,
    });
  }
  modal.classList.remove("hidden");
  syncChromeTheme();
  const target = focus ? $(focusSelector) : null;
  // preventScroll：焦点给"完成"按钮（位于弹层底部）时浏览器会自动滚到底，
  // 导致设置页每次打开都停在最底下；保留可访问性焦点但不触发滚动。
  if (target) target.focus({ preventScroll: true });
}

function hideModal(id) {
  const modal = document.getElementById(id);
  if (modal.classList.contains("hidden") || modal.classList.contains("closing")) return;
  const finish = () => {
    modal.classList.add("hidden");
    modal.classList.remove("closing");
    syncChromeTheme();
    const saved = modalReturnFocus.get(id);
    modalReturnFocus.delete(id);
    if (!saved) return;
    // 回调可能重绘并移除原触发按钮；等当前调用栈结束后，若没有其他弹窗接管焦点，
    // 则尽量回到原触发元素，否则回到该弹窗的合理备选按钮。
    queueMicrotask(() => {
      if (document.querySelector(".modal-backdrop:not(.hidden)")) return;
      const previous = saved.element;
      const canFocus = previous && previous !== document.body && previous !== document.documentElement &&
        previous.isConnected && typeof previous.focus === "function" && !previous.closest(".hidden");
      const target = canFocus ? previous : $(saved.fallbackSelector);
      if (target && typeof target.focus === "function") target.focus({ preventScroll: true });
    });
  };
  modal.classList.add("closing");
  modal.closeTimer = setTimeout(finish, 160);
}

function setComposerMode(mode) {
  composerMode = mode;
  $("#manualPane").classList.toggle("hidden", mode !== "manual");
  $("#naturalPane").classList.toggle("hidden", mode !== "natural");
}

function syncCustomSelect(input) {
  const root = input.closest(".custom-select");
  const options = [...root.querySelectorAll(".custom-select-option")];
  const selected = options.find((option) => option.dataset.value === input.value) || options[0];
  root.querySelector(".custom-select-value").textContent = selected.textContent.trim();
  root.dataset.value = input.value;
  for (const option of options) {
    option.setAttribute("aria-selected", String(option === selected));
  }
  root.querySelector(".custom-select-trigger").setAttribute("aria-activedescendant", selected.id);
}

function closeCustomSelects(except = null) {
  for (const root of document.querySelectorAll(".custom-select.open")) {
    if (root === except) continue;
    root.classList.remove("open");
    root.querySelector(".custom-select-menu").hidden = true;
    root.querySelector(".custom-select-trigger").setAttribute("aria-expanded", "false");
    for (const option of root.querySelectorAll(".custom-select-option")) option.classList.remove("is-active");
  }
}

function setCustomSelectValue(input, value) {
  input.value = value;
  syncCustomSelect(input);
}

function initCustomSelect(input) {
  const root = input.closest(".custom-select");
  const trigger = root.querySelector(".custom-select-trigger");
  const menu = root.querySelector(".custom-select-menu");
  const options = [...root.querySelectorAll(".custom-select-option")];
  let activeIndex = 0;

  const setActive = (index) => {
    activeIndex = (index + options.length) % options.length;
    for (const [optionIndex, option] of options.entries()) {
      option.classList.toggle("is-active", optionIndex === activeIndex);
    }
    trigger.setAttribute("aria-activedescendant", options[activeIndex].id);
  };

  const open = () => {
    closeCustomSelects(root);
    menu.hidden = false;
    root.classList.add("open");
    trigger.setAttribute("aria-expanded", "true");
    setActive(options.findIndex((option) => option.dataset.value === input.value));
  };

  const close = () => {
    menu.hidden = true;
    root.classList.remove("open");
    trigger.setAttribute("aria-expanded", "false");
    for (const option of options) option.classList.remove("is-active");
  };

  const choose = (option) => {
    setCustomSelectValue(input, option.dataset.value);
    input.dispatchEvent(new Event("change", { bubbles: true }));
    close();
    trigger.focus();
  };

  trigger.addEventListener("click", () => {
    if (root.classList.contains("open")) close();
    else open();
  });
  trigger.addEventListener("keydown", (e) => {
    if (["ArrowDown", "ArrowUp", "Home", "End"].includes(e.key)) {
      e.preventDefault();
      if (!root.classList.contains("open")) open();
      else if (e.key === "ArrowDown") setActive(activeIndex + 1);
      else if (e.key === "ArrowUp") setActive(activeIndex - 1);
      else if (e.key === "Home") setActive(0);
      else setActive(options.length - 1);
      return;
    }
    if (root.classList.contains("open") && (e.key === "Enter" || e.key === " ")) {
      e.preventDefault();
      choose(options[activeIndex]);
    } else if (e.key === "Escape" && root.classList.contains("open")) {
      e.preventDefault();
      close();
    } else if (e.key === "Tab") {
      close();
    }
  });
  menu.addEventListener("click", (e) => {
    const option = e.target.closest(".custom-select-option");
    if (option) choose(option);
  });
  syncCustomSelect(input);
}

for (const input of document.querySelectorAll(".custom-select > input[type='hidden']")) {
  initCustomSelect(input);
}

document.addEventListener("click", (e) => {
  for (const root of document.querySelectorAll(".custom-select.open")) {
    if (!root.contains(e.target)) closeCustomSelects();
  }
});

function openTaskModal(id = null, mode = "manual") {
  editingId = id;
  if (id) mode = "manual";
  $("#taskModal .task-compose-modal").classList.toggle("editing", Boolean(id));
  setComposerMode(mode);
  const t = id ? tasks.find((x) => x.id === id) : null;
  $("#modalTitle").textContent = id ? "编辑任务" : mode === "natural" ? "AI 助手" : "新建任务";
  $("#submitBtn").textContent = id ? "保存修改" : "创建";
  $("#taskTitleInput").value = t ? t.title : "";
  $("#taskStartInput").value = t && t.start ? t.start : "";
  $("#taskDueDateInput").value = t && t.due ? dateKeyOf(t.due) : "";
  $("#taskDueTimeInput").value = t && t.due ? t.due.slice(11, 16) : "";
  setCustomSelectValue($("#taskPriorityInput"), t ? t.priority : "none");
  setCustomSelectValue($("#taskRepeatInput"), t ? t.repeat : "none");
  $("#taskTagsInput").value = t ? t.tags.join(", ") : "";
  $("#taskNoteInput").value = t ? t.note : "";
  syncWeekdayPicker(t ? t.repeatDays : []);
  toggleRepeatDaysField();
  hideTitleError();
  $("#repeatDaysError").classList.add("hidden");
  showModal("taskModal", mode === "natural" ? "#aiInput" : "#taskTitleInput", mode === "natural" ? "#aiAssistantBtn" : "#addTaskBtn");
}

function closeTaskModal() {
  closeCustomSelects();
  closeDatePicker();
  closeTimePicker();
  editingId = null;
  hideModal("taskModal");
}

function showTitleError(msg) {
  const el = $("#titleError");
  el.textContent = msg;
  el.classList.remove("hidden");
  $("#taskTitleInput").classList.add("invalid");
}

function hideTitleError() {
  $("#titleError").classList.add("hidden");
  $("#taskTitleInput").classList.remove("invalid");
}

/* 每周重复日选择器 */
function toggleRepeatDaysField() {
  const isWeekly = $("#taskRepeatInput").value === "weekly";
  $("#repeatDaysField").classList.toggle("hidden", !isWeekly);
  // 刚切到每周且未勾选任何一天时，按截止时间所在星期预勾选
  if (isWeekly && readWeekdayPicker().length === 0) {
    const dueVal = $("#taskDueDateInput").value;
    const day = dueVal
      ? new Date(`${dueVal}T00:00:00`).getDay()
      : new Date().getDay();
    const btn = $(`#weekdayPicker [data-day="${day}"]`);
    if (btn) btn.classList.add("on");
  }
}

function readWeekdayPicker() {
  return [...document.querySelectorAll("#weekdayPicker .on")]
    .map((b) => Number(b.dataset.day))
    .sort((a, b) => a - b);
}

function syncWeekdayPicker(days) {
  for (const b of document.querySelectorAll("#weekdayPicker button")) {
    b.classList.toggle("on", days.includes(Number(b.dataset.day)));
  }
}

$("#weekdayPicker").addEventListener("click", (e) => {
  const b = e.target.closest("button[data-day]");
  if (!b) return;
  b.classList.toggle("on");
  $("#repeatDaysError").classList.add("hidden");
});

$("#taskRepeatInput").addEventListener("change", toggleRepeatDaysField);

$("#taskForm").addEventListener("submit", (e) => {
  e.preventDefault();
  const title = $("#taskTitleInput").value.trim();
  if (!title) {
    showTitleError("任务名称不能为空");
    $("#taskTitleInput").focus();
    return;
  }
  const start = $("#taskStartInput").value || null;
  const dueDate = $("#taskDueDateInput").value;
  const dueTime = $("#taskDueTimeInput").value;
  if (!dueDate && dueTime) {
    toast("请先选择截止日期");
    return;
  }
  // 只选日期未选时间时，默认当天 23:59 截止
  const due = dueDate ? `${dueDate}T${dueTime || "23:59"}` : null;
  if (start && due && start > dateKeyOf(due)) {
    toast("开始日期不能晚于截止日期");
    $("#taskStartInput").focus();
    return;
  }
  const note = $("#taskNoteInput").value.trim();
  const priority = $("#taskPriorityInput").value;
  const repeat = $("#taskRepeatInput").value;
  const repeatDays = repeat === "weekly" ? readWeekdayPicker() : [];
  if (repeat === "weekly" && repeatDays.length === 0) {
    $("#repeatDaysError").classList.remove("hidden");
    return;
  }
  // 重复任务必须有截止时间，否则完成后无法推算下一期
  if (repeat !== "none" && !dueDate) {
    toast("重复任务需要设置截止日期");
    return;
  }
  const tags = [
    ...new Set(
      $("#taskTagsInput").value
        .split(/[,，]/)
        .map((s) => s.trim())
        .filter(Boolean)
    ),
  ];

  if (editingId) {
    const t = tasks.find((x) => x.id === editingId);
    Object.assign(t, { title, start, due, note, priority, repeat, repeatDays, tags });
  } else {
    tasks.push(
      normalizeTask({
        id: uid(),
        title,
        start,
        due,
        note,
        priority,
        repeat,
        repeatDays,
        tags,
        createdAt: Date.now(),
        ord: nextOrd(),
      })
    );
  }
  saveTasks();
  closeTaskModal();
  render();
});

$("#taskTitleInput").addEventListener("input", hideTitleError);
$("#addTaskBtn").addEventListener("click", () => openTaskModal());
$("#aiAssistantBtn").addEventListener("click", () => openTaskModal(null, "natural"));
$("#cancelTaskModal").addEventListener("click", closeTaskModal);
$("#closeComposerBtn").addEventListener("click", closeTaskModal);

/* ---------------- 标签管理视图（与筛选同一悬浮窗） ---------------- */
$("#tagActionCancel").addEventListener("click", closeTagAction);
$("#tagActionConfirm").addEventListener("click", confirmTagAction);
$("#tagActionInput").addEventListener("keydown", (event) => {
  if (event.key === "Enter" && !event.isComposing) confirmTagAction();
});

$("#tagManageBtn").addEventListener("click", openTagManage);
$("#tagManageBack").addEventListener("click", exitTagManage);
$("#tagManageDone").addEventListener("click", exitTagManage);
$("#tagManageClose").addEventListener("click", () => {
  setTagFilterOpen(false);
  $("#tagToggleBtn").focus();
});

/* ---------------- 自然语言助手（单按钮悬浮窗内的独立模式） ---------------- */
let aiBusy = false;
let aiPlan = null;
let aiPlanBase = null;
let aiPlanInstruction = "";
let aiPlanMessage = null;
let aiHistory = [];

function settleAiPlanMessage(text) {
  if (!aiPlanMessage) return;
  aiPlanMessage.querySelector(".msg-bubble").textContent = text;
  aiPlanMessage = null;
}

function appendAiMessage(text, fromUser) {
  const row = document.createElement("div");
  row.className = fromUser ? "msg-user" : "msg-assistant";
  const bubble = document.createElement("div");
  bubble.className = "msg-bubble";
  bubble.textContent = text;
  if (!fromUser) {
    const avatar = document.createElement("span");
    avatar.className = "ai-avatar";
    avatar.innerHTML = '<svg viewBox="0 0 24 24" fill="none" stroke="currentColor" stroke-width="2" stroke-linecap="round" stroke-linejoin="round"><path d="M12 3l1.9 5.1L19 10l-5.1 1.9L12 17l-1.9-5.1L5 10l5.1-1.9Z"/></svg>';
    row.append(avatar, bubble);
  } else {
    row.appendChild(bubble);
  }
  $("#aiMessages").appendChild(row);
  row.scrollIntoView({ block: "nearest" });
  return row;
}

function aiHistoryContent(plan) {
  const summary = plan.actions.map((action) => {
    if (action.type === "add_task") return { type: action.type, title: action.task.title, due: action.task.due };
    if (action.type === "update_task") return { type: action.type, task_id: action.task_id, title: action.after.title, due: action.after.due };
    if (action.type === "delete_task") return { type: action.type, task_id: action.task_id, title: action.before.title };
    if (action.type === "set_done") return { type: action.type, task_id: action.task_id, title: action.before.title, done: action.done };
    if (action.type === "rename_tag") return { type: action.type, from: action.from, to: action.to };
    return { type: action.type, tag: action.tag };
  });
  const content = `${plan.reply}\n操作计划：${JSON.stringify(summary)}`;
  return content.length <= 4000 ? content : `${plan.reply}\n已生成 ${plan.actions.length} 项操作，请结合当前任务列表理解。`;
}

function hideAiPreview() {
  aiPlan = null;
  aiPlanBase = null;
  aiPlanInstruction = "";
  $("#aiPreview").classList.add("hidden");
  $("#aiPreviewList").replaceChildren();
  $("#aiPreviewConfirm").disabled = true;
  $("#aiPreviewConfirm").textContent = "确认执行";
  $("#aiPreviewConfirm").classList.remove("danger");
}

function aiPreviewTask(task, label, deleted = false) {
  const item = document.createElement("div");
  item.className = "task-item ai-preview-task" + (task.done ? " done" : "") + (deleted ? " ai-preview-delete" : "") + (task.priority !== "none" ? ` p-${task.priority}` : "");
  const check = document.createElement("input");
  check.type = "checkbox";
  check.className = "task-check";
  check.disabled = true;
  check.checked = task.done;
  check.setAttribute("aria-label", deleted ? "预览删除任务，未执行" : "预览任务，未执行");
  const main = document.createElement("div");
  main.className = "task-main";
  const titleRow = document.createElement("div");
  titleRow.className = "task-title-row";
  const title = document.createElement("span");
  title.className = "task-title";
  title.textContent = task.title;
  titleRow.appendChild(title);
  const meta = document.createElement("div");
  meta.className = "task-meta";
  const due = document.createElement("span");
  due.className = "task-due" + (task.due ? "" : " no-due");
  due.textContent = task.due ? formatDue(task.due) : "无截止时间";
  meta.appendChild(due);
  for (const tag of task.tags) {
    const pill = document.createElement("span");
    pill.className = "tag-pill";
    pill.textContent = tag;
    meta.appendChild(pill);
  }
  if (task.repeat !== "none") {
    const repeat = document.createElement("span");
    repeat.className = "repeat-pill";
    repeat.innerHTML = REPEAT_SVG;
    repeat.append(repeatLabel(task));
    meta.appendChild(repeat);
  }
  const badge = document.createElement("span");
  badge.className = "tag-pill ai-action-badge";
  badge.textContent = label;
  meta.appendChild(badge);
  main.append(titleRow, meta);
  item.append(check, main);
  return item;
}

function showAiPreview(plan, baseSignature, instruction) {
  aiPlan = plan;
  aiPlanBase = baseSignature;
  aiPlanInstruction = instruction;
  const list = $("#aiPreviewList");
  list.replaceChildren();
  let hasDelete = false;
  for (const action of plan.actions) {
    if (action.type === "add_task") {
      list.appendChild(aiPreviewTask(action.task, "添加"));
    } else if (action.type === "update_task") {
      const wrap = document.createElement("div");
      wrap.className = "ai-change-group";
      const before = document.createElement("div");
      before.className = "ai-change-label";
      before.textContent = "修改前";
      const after = document.createElement("div");
      after.className = "ai-change-label";
      after.textContent = "修改后";
      wrap.append(before, aiPreviewTask(action.before, "原任务"), after, aiPreviewTask(action.after, "修改"));
      list.appendChild(wrap);
    } else if (action.type === "delete_task") {
      hasDelete = true;
      list.appendChild(aiPreviewTask(action.before, "删除", true));
    } else if (action.type === "set_done") {
      list.appendChild(aiPreviewTask(action.after, action.done ? "完成" : "恢复"));
      if (action.done && action.before.repeat !== "none") {
        const existingNext = action.before.generatedNextId
          ? tasks.find((task) => task.id === action.before.generatedNextId)
          : null;
        if (existingNext) {
          const row = document.createElement("div");
          row.className = "ai-tag-change";
          row.textContent = "下一期已存在，不会重复生成。";
          list.appendChild(row);
        } else {
          let due = action.before.due;
          if (!due) {
            const endOfDay = new Date();
            endOfDay.setHours(23, 59, 0, 0);
            due = toLocalInputValue(endOfDay);
          }
          const nextDueValue = nextDue(due, action.before.repeat, action.before.repeatDays);
          const next = normalizeTask({
            ...action.before,
            id: `ai-preview-next-${action.task_id}`,
            due: nextDueValue,
            start: action.before.start ? dateKeyOf(nextDueValue) : null,
            done: false,
            completedAt: null,
            generatedFrom: action.before.id,
            generatedNextId: null,
          });
          list.appendChild(aiPreviewTask(next, "下一期"));
        }
      } else if (!action.done && action.before.generatedNextId) {
        const generatedNext = tasks.find((task) => task.id === action.before.generatedNextId);
        if (generatedNext && !generatedNext.done) {
          list.appendChild(aiPreviewTask(generatedNext, "撤回下一期"));
        } else {
          const row = document.createElement("div");
          row.className = "ai-tag-change";
          row.textContent = generatedNext ? "下一期已完成，保留不撤回。" : "没有可撤回的自动下一期。";
          list.appendChild(row);
        }
      }
    } else {
      const row = document.createElement("div");
      row.className = "ai-tag-change";
      const badge = document.createElement("span");
      badge.className = "tag-pill ai-action-badge";
      badge.textContent = action.type === "rename_tag" ? "重命名标签" : "删除标签";
      const text = document.createElement("span");
      text.textContent = action.type === "rename_tag"
        ? `「${action.from}」→「${action.to}」（影响 ${action.count} 个任务）`
        : `删除「${action.tag}」（影响 ${action.count} 个任务）`;
      row.append(badge, text);
      list.appendChild(row);
    }
  }
  const onlyAdds = plan.actions.every((action) => action.type === "add_task");
  $("#aiPreviewTitle").textContent = onlyAdds ? "待添加任务 · 预览" : "操作预览";
  $("#aiPreviewSummary").textContent = onlyAdds
    ? `已解析 ${plan.actions.length} 个任务，确认后才会写入并同步。`
    : `已解析 ${plan.actions.length} 项操作，确认后才会写入并同步。`;
  $("#aiPreviewState").textContent = `${plan.actions.length} 项操作 · 未写入`;
  $("#aiPreviewConfirm").textContent = hasDelete
    ? `确认执行 ${plan.actions.length} 项（含删除）`
    : onlyAdds ? `确认添加 ${plan.actions.length} 项` : `确认执行 ${plan.actions.length} 项`;
  $("#aiPreviewConfirm").classList.toggle("danger", hasDelete);
  $("#aiPreviewConfirm").disabled = false;
  const preview = $("#aiPreview");
  $("#aiMessages").appendChild(preview);
  preview.classList.remove("hidden");
  preview.scrollIntoView({ block: "nearest" });
}

function applyAiPlan(plan) {
  const now = Date.now();
  let added = 0;
  for (const action of plan.actions) {
    if (action.type === "add_task") {
      tasks.push(normalizeTask({ ...action.task, id: uid(), createdAt: now, updatedAt: now, ord: nextOrd() }));
      added++;
    } else if (action.type === "update_task") {
      const task = tasks.find((item) => item.id === action.task_id);
      if (task) Object.assign(task, action.after, { updatedAt: now });
    } else if (action.type === "delete_task") {
      tasks = tasks.filter((item) => item.id !== action.task_id);
      if (dragId === action.task_id) dragId = null;
    } else if (action.type === "set_done") {
      const task = tasks.find((item) => item.id === action.task_id);
      if (task) setTaskDoneState(task, action.done);
    } else if (action.type === "rename_tag") {
      for (const task of tasks) task.tags = [...new Set(task.tags.map((tag) => tag === action.from ? action.to : tag))];
      activeTags = new Set([...activeTags].map((tag) => tag === action.from ? action.to : tag));
    } else if (action.type === "delete_tag") {
      for (const task of tasks) task.tags = task.tags.filter((tag) => tag !== action.tag);
      activeTags.delete(action.tag);
    }
  }
  saveTasks();
  render();
  hideAiPreview();
  toast(added ? `已添加 ${added} 个任务` : "AI 操作已执行");
}

async function sendAiInput() {
  if (aiBusy) return;
  const input = $("#aiInput");
  const text = input.value.trim();
  if (!text) {
    input.focus();
    return;
  }
  if (!ELECTRON?.aiChat) {
    appendAiMessage("AI 助手仅在桌面端可用，请在桌面版设置中配置硅基流动 API Key。", false);
    return;
  }
  settleAiPlanMessage("已取消，未执行任何操作。");
  aiBusy = true;
  $("#aiSendBtn").disabled = true;
  input.disabled = true;
  appendAiMessage(text, true);
  input.value = "";
  hideAiPreview();
  const thinking = appendAiMessage("正在理解并整理…", false);
  const baseSignature = JSON.stringify(tasks.map((task) => JSON.stringify(packTask(task))));
  try {
    const result = await ELECTRON.aiChat({
      message: text,
      tasks: tasks.filter(inSelectedDay),
      viewDate: selectedDate,
      now: Date.now(),
      timeZone: Intl.DateTimeFormat().resolvedOptions().timeZone,
      history: aiHistory,
    });
    thinking.remove();
    if (!result?.ok) throw new Error(result?.error || "AI 请求失败");
    const plan = CORE.validateAiPlan(result.content, tasks);
    const planMessage = appendAiMessage(plan.reply, false);
    if (plan.actions.length) {
      aiPlanMessage = planMessage;
      showAiPreview(plan, baseSignature, text);
    } else {
      aiHistory.push({ role: "user", content: text });
      aiHistory.push({ role: "assistant", content: aiHistoryContent(plan) });
      aiHistory = aiHistory.slice(-12);
    }
  } catch (error) {
    thinking.remove();
    appendAiMessage(error.message || "AI 暂时无法处理，请重试", false);
  } finally {
    aiBusy = false;
    $("#aiSendBtn").disabled = false;
    input.disabled = false;
    input.focus();
  }
}

$("#aiSendBtn").addEventListener("click", sendAiInput);
$("#aiPreviewCancel").addEventListener("click", () => {
  hideAiPreview();
  settleAiPlanMessage("已取消，未执行任何操作。");
});
$("#aiPreviewConfirm").addEventListener("click", () => {
  if (!aiPlan) return;
  const currentSignature = JSON.stringify(tasks.map((task) => JSON.stringify(packTask(task))));
  if (currentSignature !== aiPlanBase) {
    hideAiPreview();
    settleAiPlanMessage("预览已失效，未执行任何操作。请重新发送指令。");
    return;
  }
  const plan = aiPlan;
  const instruction = aiPlanInstruction;
  hideAiPreview();
  applyAiPlan(plan);
  settleAiPlanMessage(CORE.aiExecutionReply(plan));
  aiHistory.push({ role: "user", content: instruction });
  aiHistory.push({ role: "assistant", content: aiHistoryContent(plan) });
  aiHistory = aiHistory.slice(-12);
});
$("#aiInput").addEventListener("keydown", (e) => {
  if (e.key === "Enter" && !e.isComposing) sendAiInput();
});
/* ---------------- 通用确认弹窗 ---------------- */
function openConfirm(title, text, cb, yesLabel = "删除") {
  $("#confirmTitle").textContent = title;
  $("#confirmText").textContent = text;
  $("#confirmYes").textContent = yesLabel;
  confirmCallback = cb;
  showModal("confirmModal", "#confirmNo", "#addTaskBtn");
}

function closeConfirmModal() {
  confirmCallback = null;
  hideModal("confirmModal");
}

$("#confirmYes").addEventListener("click", () => {
  const cb = confirmCallback;
  closeConfirmModal();
  if (cb) cb();
});
$("#confirmNo").addEventListener("click", closeConfirmModal);

/* ---------------- 日期切换栏 + 小日历 ---------------- */
function shiftDay(delta) {
  selectedDate = shiftDateKey(selectedDate, delta);
  calMonth = new Date(`${selectedDate}T00:00:00`);
  render();
}

$("#prevDayBtn").addEventListener("click", () => shiftDay(-1));
$("#nextDayBtn").addEventListener("click", () => shiftDay(1));
$("#todayBtn").addEventListener("click", () => {
  selectedDate = todayKey();
  calMonth = new Date();
  render();
});

function closeCalendar() {
  $("#calendarPop").classList.add("hidden");
}

$("#dateLabelBtn").addEventListener("click", (e) => {
  e.stopPropagation();
  const pop = $("#calendarPop");
  if (pop.classList.contains("hidden")) {
    calMonth = new Date(`${selectedDate}T00:00:00`);
    renderCalendar();
    pop.classList.remove("hidden");
  } else {
    pop.classList.add("hidden");
  }
});

document.addEventListener("mousedown", (e) => {
  const pop = $("#calendarPop");
  if (pop.classList.contains("hidden")) return;
  if (!pop.contains(e.target) && !$("#dateLabelBtn").contains(e.target)) closeCalendar();
});

// 哪些日期上有任务（用于日历小圆点）
function taskDayMarks() {
  const marks = new Set();
  for (const t of tasks) {
    if (t.start) marks.add(t.start);
    if (t.due) marks.add(dateKeyOf(t.due));
  }
  return marks;
}

function selectCalendarDate(key) {
  const previous = $("#calendarPop .cal-cell.selected")?.getBoundingClientRect();
  selectedDate = key;
  renderCalendar();
  render();
  if (!previous || window.matchMedia("(prefers-reduced-motion: reduce)").matches) return;
  const current = $("#calendarPop .cal-cell.selected");
  if (!current) return;
  const next = current.getBoundingClientRect();
  const x = previous.left - next.left;
  const y = previous.top - next.top;
  if (Math.abs(x) < 0.5 && Math.abs(y) < 0.5) return;
  current.animate(
    [
      { transform: `translate(${x}px, ${y}px) scale(0.92)`, opacity: 0.72 },
      { transform: "translate(0, 0) scale(1)", opacity: 1 }
    ],
    { duration: 200, easing: "cubic-bezier(0.2, 0.8, 0.2, 1)" }
  );
}

/* 共享月网格骨架构建：首页小日历与表单日期选择器复用（差异全部走参数）。
 * opts: { month, selectedKey, marks=null, minKey=null, disablePastMonth=false, onMonthNav(delta), onPick(key) } */
function buildMonthGrid(opts) {
  const { month, selectedKey, marks = null, minKey = null, disablePastMonth = false, onMonthNav, onPick } = opts;
  const y = month.getFullYear();
  const m = month.getMonth();

  const head = document.createElement("div");
  head.className = "cal-head";
  const prevM = document.createElement("button");
  prevM.type = "button";
  prevM.className = "cal-nav";
  prevM.setAttribute("aria-label", "上个月");
  prevM.textContent = "‹";
  if (disablePastMonth) {
    const nowRef = new Date();
    if (y === nowRef.getFullYear() && m === nowRef.getMonth()) {
      prevM.disabled = true;
      prevM.classList.add("cal-nav-off");
    }
  }
  prevM.addEventListener("click", () => onMonthNav(-1));
  const title = document.createElement("span");
  title.className = "cal-title";
  title.textContent = `${y}年${m + 1}月`;
  const nextM = document.createElement("button");
  nextM.type = "button";
  nextM.className = "cal-nav";
  nextM.setAttribute("aria-label", "下个月");
  nextM.textContent = "›";
  nextM.addEventListener("click", () => onMonthNav(1));
  head.append(prevM, title, nextM);

  const grid = document.createElement("div");
  grid.className = "cal-grid";
  for (const wd of WEEKDAY_CN) {
    const dow = document.createElement("span");
    dow.className = "cal-dow";
    dow.textContent = wd;
    grid.appendChild(dow);
  }

  const tKey = todayKey();
  const startDow = new Date(y, m, 1).getDay();
  const daysInMonth = new Date(y, m + 1, 0).getDate();
  for (let i = 0; i < startDow; i++) {
    const blank = document.createElement("span");
    blank.className = "cal-cell blank";
    grid.appendChild(blank);
  }
  for (let d = 1; d <= daysInMonth; d++) {
    const key = `${y}-${pad(m + 1)}-${pad(d)}`;
    const cell = document.createElement("button");
    cell.type = "button";
    cell.className = "cal-cell";
    cell.textContent = d;
    if (key === tKey) cell.classList.add("today");
    if (key === selectedKey) cell.classList.add("selected");
    if (marks && marks.has(key)) cell.classList.add("has-task");
    if (minKey && key < minKey) {
      cell.disabled = true;
      cell.classList.add("cal-cell-off");
    } else {
      cell.addEventListener("click", () => onPick(key));
    }
    grid.appendChild(cell);
  }
  return { head, grid };
}

function renderCalendar() {
  const pop = $("#calendarPop");
  pop.innerHTML = "";
  const y = calMonth.getFullYear();
  const m = calMonth.getMonth();
  const { head, grid } = buildMonthGrid({
    month: calMonth,
    selectedKey: selectedDate,
    marks: taskDayMarks(),
    onMonthNav: (delta) => {
      calMonth = new Date(y, m + delta, 1);
      renderCalendar();
    },
    onPick: selectCalendarDate,
  });
  pop.append(head, grid);
}

/* ---------------- 表单日期选择器（复用首页小日历样式） ---------------- */
let dpMonth = new Date();
let dpTarget = null; // 当前回填的输入框
let tpTarget = null; // 当前回填的时间输入框
let tpH = null;      // 时间选择器：时
let tpM = null;      // 时间选择器：分

function openDatePicker(input) {
  closeTimePicker();
  dpTarget = input;
  dpMonth = input.value ? new Date(`${input.value}T00:00:00`) : new Date();
  renderDatePicker();
  const pop = $("#datePickerPop");
  pop.classList.remove("hidden");
  const r = input.getBoundingClientRect();
  pop.style.left = `${Math.max(8, Math.min(r.left, window.innerWidth - 292))}px`;
  pop.style.top = `${r.bottom + 6}px`;
}

function closeDatePicker() {
  $("#datePickerPop").classList.add("hidden");
  dpTarget = null;
}

function renderDatePicker() {
  const pop = $("#datePickerPop");
  pop.innerHTML = "";
  const y = dpMonth.getFullYear();
  const m = dpMonth.getMonth();
  const { head, grid } = buildMonthGrid({
    month: dpMonth,
    selectedKey: dpTarget ? dpTarget.value : "",
    minKey: todayKey(), // 禁止选择早于系统当天的日期
    disablePastMonth: true, // 禁止翻到早于当前月（以系统本地日期为准）
    onMonthNav: (delta) => {
      dpMonth = new Date(y, m + delta, 1);
      renderDatePicker();
    },
    onPick: (key) => {
      if (dpTarget) dpTarget.value = key;
      closeDatePicker();
    },
  });
  pop.append(head, grid);
}

/* ---------------- 表单时间选择器（滚轮滑动式） ---------------- */
const TIME_OPT_H = 36; // 单个选项高度（与 CSS .tp-opt 保持同步）
let tpDirty = false;   // 本次打开后用户是否真正滑动过（防止初始定位误提交）

function openTimePicker(input) {
  closeDatePicker();
  tpTarget = input;
  const v = input.value;
  tpH = v ? Number(v.slice(0, 2)) : null;
  tpM = v ? Number(v.slice(3, 5)) : null;
  tpDirty = false;
  renderTimePicker();
  const pop = $("#timePickerPop");
  pop.classList.remove("hidden");
  const r = input.getBoundingClientRect();
  pop.style.left = `${Math.max(8, Math.min(r.left, window.innerWidth - 276))}px`;
  pop.style.top = `${r.bottom + 6}px`;
  // 定位到当前值（须在可见后设置，display:none 时无布局高度）
  const wheels = pop.querySelectorAll(".tp-wheel");
  wheels[0].scrollTop = (tpH ?? 12) * TIME_OPT_H;
  wheels[1].scrollTop = (tpM ?? 0) * TIME_OPT_H;
}

function closeTimePicker() {
  $("#timePickerPop").classList.add("hidden");
  tpTarget = null;
}

function writeTimeValue() {
  if (tpTarget) tpTarget.value = `${pad(tpH ?? 12)}:${pad(tpM ?? 0)}`;
}

function renderTimePicker() {
  const pop = $("#timePickerPop");
  pop.innerHTML = "";

  const head = document.createElement("div");
  head.className = "tp-head";
  const title = document.createElement("span");
  title.className = "tp-title";
  title.textContent = "选择时间";
  const clear = document.createElement("button");
  clear.type = "button";
  clear.className = "tp-clear";
  clear.textContent = "清空";
  clear.addEventListener("click", () => {
    if (tpTarget) tpTarget.value = "";
    closeTimePicker();
  });
  head.append(title, clear);

  const cols = document.createElement("div");
  cols.className = "tp-cols";
  const mkCol = (labelText, count, isHour) => {
    const col = document.createElement("div");
    col.className = "tp-col";
    const lab = document.createElement("span");
    lab.className = "tp-col-label";
    lab.textContent = labelText;

    const wrap = document.createElement("div");
    wrap.className = "tp-wheel-wrap";
    const band = document.createElement("div");
    band.className = "tp-band";
    const wheel = document.createElement("div");
    wheel.className = "tp-wheel";
    for (let i = 0; i < count; i++) {
      const opt = document.createElement("div");
      opt.className = "tp-opt" + ((isHour ? tpH : tpM) === i ? " on" : "");
      opt.textContent = pad(i);
      wheel.appendChild(opt);
    }

    // 滑动过程中实时高亮居中的选项
    const highlight = (idx) => {
      for (let i = 0; i < wheel.children.length; i++) {
        wheel.children[i].classList.toggle("on", i === idx);
      }
    };
    let timer = null;
    wheel.addEventListener("scroll", () => {
      const idx = Math.max(0, Math.min(count - 1, Math.round(wheel.scrollTop / TIME_OPT_H)));
      highlight(idx);
      // 停稳后提交（tpDirty 过滤打开时的程序化滚动）
      clearTimeout(timer);
      timer = setTimeout(() => {
        if (!tpDirty) return;
        if (isHour) tpH = idx;
        else tpM = idx;
        writeTimeValue();
      }, 130);
    });
    wheel.addEventListener("pointerdown", () => (tpDirty = true));
    wheel.addEventListener("wheel", () => (tpDirty = true));

    wrap.append(band, wheel);
    col.append(lab, wrap);
    return col;
  };
  cols.append(mkCol("时", 24, true), mkCol("分", 60, false));
  pop.append(head, cols);
}

for (const sel of ["#taskStartInput", "#taskDueDateInput"]) {
  $(sel).addEventListener("click", () => {
    const input = $(sel);
    const pop = $("#datePickerPop");
    if (!pop.classList.contains("hidden") && dpTarget === input) {
      closeDatePicker();
    } else {
      openDatePicker(input);
    }
  });
}

$("#taskDueTimeInput").addEventListener("click", () => {
  const input = $("#taskDueTimeInput");
  const pop = $("#timePickerPop");
  if (!pop.classList.contains("hidden") && tpTarget === input) {
    closeTimePicker();
  } else {
    openTimePicker(input);
  }
});

document.addEventListener("mousedown", (e) => {
  const dpPop = $("#datePickerPop");
  if (
    !dpPop.classList.contains("hidden") &&
    !dpPop.contains(e.target) &&
    e.target !== $("#taskStartInput") &&
    e.target !== $("#taskDueDateInput")
  ) {
    closeDatePicker();
  }
  const tpPop = $("#timePickerPop");
  if (
    !tpPop.classList.contains("hidden") &&
    !tpPop.contains(e.target) &&
    e.target !== $("#taskDueTimeInput")
  ) {
    closeTimePicker();
  }
});

/* ---------------- 设置弹窗 ---------------- */
function openSettingsModal() {
  $("#setSound").checked = settings.sound !== false;
  $("#setNotify").checked = settings.notifications !== false;
  $("#setCloseBehavior").value = settings.closeBehavior === "quit" ? "quit" : "tray";
  $("#deviceIdValue").textContent = deviceId();
  renderStyleSeg();
  renderAccentSwatches();
  if (ELECTRON) {
    $("#electronOnlyFields").classList.remove("hidden");
    ELECTRON.getVersion().then((v) => {
      $("#versionInfo").textContent =
        `待办清单 v${v.app} · Electron ${v.electron} · Chromium ${v.chrome} · Node ${v.node}`;
    });
  } else {
    $("#electronOnlyFields").classList.add("hidden");
    $("#versionInfo").textContent = "待办清单 Web 版（浏览器模式，托盘与桌面通知不可用）";
  }
  showModal("settingsModal", "#closeSettingsBtn", "#settingsBtn");
  requestAnimationFrame(() => updateSegPill($("#styleSeg")));
}

function closeSettingsModal() {
  hideModal("settingsModal");
}

$("#settingsBtn").addEventListener("click", openSettingsModal);
$("#closeSettingsBtn").addEventListener("click", closeSettingsModal);

/* ---------------- 账户中心（华为登录 / 匿名体验；云端接入后替换存储层即可） ---------------- */
const ANON_KEY = "anonymous";
// 每次退出或切换账号都递增；刷新令牌的网络请求返回后据此判断是否已过期。
let accountGeneration = 0;

function readStoredJson(key, fallback) {
  const raw = LS.getItem(key);
  if (raw === null) return fallback;
  try {
    return JSON.parse(raw);
  } catch {
    return fallback;
  }
}

function loadAccountDataStore() {
  const stored = readStoredJson(ACCOUNT_DATA_KEY, null);
  if (stored && stored.v === 1 && stored.accounts && typeof stored.accounts === "object") {
    return stored;
  }
  return { v: 1, accounts: {} };
}

function persistAccountData() {
  const store = loadAccountDataStore();
  store.accounts[activeDataKey] = {
    tasks: JSON.parse(JSON.stringify(tasks)),
    settings: JSON.parse(JSON.stringify(settings)),
    outbox: JSON.parse(JSON.stringify(opOutbox)),
    cursor: opCursor,
    notified: readStoredJson(NOTIFIED_KEY, {}),
    updatedAt: Date.now(),
  };
  LS.setItem(ACCOUNT_DATA_KEY, JSON.stringify(store));
}

function applyAccountData(data) {
  const source = data && typeof data === "object" ? data : {};
  const rawTasks = Array.isArray(source.tasks) ? source.tasks : [];
  tasks = rawTasks.filter((task) => task && typeof task === "object").map(normalizeTask);
  tasks.forEach((task, index) => { if (typeof task.ord !== "number") task.ord = index; });
  settings = Object.assign({}, DEFAULT_SETTINGS, source.settings && typeof source.settings === "object" ? source.settings : {});
  if (!["things", "soft"].includes(settings.style)) settings.style = "things";
  opOutbox = Array.isArray(source.outbox) ? source.outbox : [];
  opCursor = Number(source.cursor) || 0;
  lastSig = new Map(tasks.map((task) => [task.id, JSON.stringify(packTask(task))]));
  lastSettingsSig = settingsContentSig();
  for (const id of Object.keys(notifiedDue)) delete notifiedDue[id];
  const notified = CORE.parseNotifiedDue(
    source.notified && typeof source.notified === "object" ? JSON.stringify(source.notified) : "{}"
  );
  Object.assign(notifiedDue, notified);

  LS.setItem(STORAGE_KEY, JSON.stringify(tasks));
  LS.setItem(SETTINGS_KEY, JSON.stringify(settings));
  LS.setItem(OP_OUTBOX_KEY, JSON.stringify(opOutbox));
  LS.setItem(OP_CURSOR_KEY, String(opCursor));
  LS.setItem(NOTIFIED_KEY, JSON.stringify(notifiedDue));
  activeTags.clear();
  searchQuery = "";
  tagQuery = "";
  editingId = null;
  reminderDismissed = false;
  applyTheme();
  const sortSelect = $("#sortSelect");
  if (sortSelect) sortSelect.value = settings.sortMode;
  render();
  checkReminders();
}

function switchAccountData(nextKey, inheritLocal) {
  if (nextKey === activeDataKey) return;
  persistAccountData();
  const store = loadAccountDataStore();
  let data = store.accounts[nextKey];
  if (!data && inheritLocal) data = store.accounts[activeDataKey];
  activeDataKey = nextKey;
  applyAccountData(data);
  persistAccountData();
}

function initializeAccountData() {
  const store = loadAccountDataStore();
  if (store.accounts[activeDataKey]) applyAccountData(store.accounts[activeDataKey]);
  else persistAccountData(); // 从现有全局键无损迁移到当前账号空间
}

function setCurrentSession(key) {
  const nextKey = key || LOCAL_ACCOUNT_KEY;
  const inheritLocal = activeDataKey === LOCAL_ACCOUNT_KEY || activeDataKey === ANON_KEY;
  switchAccountData(nextKey, inheritLocal);
  accountGeneration += 1;
  if (key) LS.setItem(SESSION_KEY, key);
  else LS.removeItem(SESSION_KEY);
}

function loadAccounts() {
  try {
    return JSON.parse(LS.getItem(ACCOUNTS_KEY)) || {};
  } catch {
    return {};
  }
}
function saveAccounts(a) {
  LS.setItem(ACCOUNTS_KEY, JSON.stringify(a));
}
function currentUser() {
  const key = LS.getItem(SESSION_KEY);
  if (!key) return null;
  const acc = loadAccounts()[key];
  if (!acc) return null;
  return {
    key,
    name: acc.name || key,
    provider: acc.provider || "",
    createdAt: acc.createdAt,
    // 陪伴起点唯一来源：云端 profiles.first_at（登录/启动时随会话缓存，本地不独立存储）
    cloudFirstAt: (acc.sb && acc.sb.cloudFirstAt) || 0,
    avatar: (acc.sb && acc.sb.avatar) || "",
  };
}

function renderAccountModal() {
  const user = currentUser();
  $("#accountGuest").classList.toggle("hidden", !!user);
  $("#accountUser").classList.toggle("hidden", !user);
  if (user) {
    // 头像：云端有华为头像则显示图片，否则回退名字首字母
    const avEl = $("#acctAvatar");
    if (user.avatar) {
      avEl.textContent = "";
      avEl.style.backgroundImage = `url("${user.avatar}")`;
      avEl.classList.add("has-img");
    } else {
      avEl.classList.remove("has-img");
      avEl.style.backgroundImage = "";
      avEl.textContent = (user.name || user.key).trim().charAt(0).toUpperCase();
    }
    // 旧版本创建的匿名账户名沿用显示为「匿名用户」
    $("#acctNick").textContent = user.name === "匿名旅人" ? "匿名用户" : user.name;
    // 与鸿蒙版一致：账户副标题展示 UID 前 12 位（key 格式 hwid:openID / ggl:sub）
    $("#acctMail").textContent =
      user.provider === "hwid"
        ? "华为账号 · UID: " + user.key.slice(5, 17)
        : user.provider === "google"
          ? "谷歌账号 · UID: " + user.key.slice(4, 16)
          : user.provider === "anon" ? "匿名体验" : "本地账户";
    $("#acctStatTasks").textContent = tasks.length;
    $("#acctStatDone").textContent = tasks.filter((t) => t.done).length;
    // 陪伴天数只认云端起点；无云端起点（匿名/未连云）隐藏该栏（同鸿蒙版）
    $("#acctStatDays").closest(".acct-stat").classList.toggle("hidden", !user.cloudFirstAt);
    if (user.cloudFirstAt) {
      $("#acctStatDays").textContent = Math.max(1, Math.ceil((Date.now() - user.cloudFirstAt) / 86400000));
    }
    // 云服务状态：华为/谷歌账号且已建立 Supabase 会话时自动同步生效
    const acc = loadAccounts()[user.key] || {};
    const hasCloud = ["hwid", "google"].includes(user.provider) && acc.sb && acc.sb.userId;
    const st = getSyncStatus ? getSyncStatus() : { pending: false, busy: false, connected: false };
    $("#cloudSyncBadge").classList.toggle("on", !!hasCloud);
    $("#cloudSyncBadge").textContent = hasCloud ? "已连接" : "待开启";
    $("#cloudSyncDesc").textContent = !hasCloud
      ? ["hwid", "google"].includes(user.provider)
        ? "云端会话未建立，重新登录可重试"
        : "登录华为/谷歌账号后自动开启云同步"
      : st.busy
        ? "同步中…"
        : st.pending
          ? "有改动待推送…"
          : acc.lastSyncMs
            ? "自动同步 · 上次 " + new Date(acc.lastSyncMs).toLocaleString()
            : "自动同步已开启，等待首次同步";
  }
  // 图标保持常态（与设置一致，悬停才高亮）；登录状态通过悬浮提示体现
  $("#accountBtn").classList.remove("on");
  $("#accountBtn").title = user ? `账户中心 · ${user.name}` : "账户中心";
}

function openAccountModal() {
  renderAccountModal();
  showModal("accountModal", "[data-close-account]", "#accountBtn");
}
function closeAccountModal() {
  hideModal("accountModal");
}

$("#accountBtn").addEventListener("click", openAccountModal);
document
  .querySelectorAll("[data-close-account]")
  .forEach((b) => b.addEventListener("click", closeAccountModal));
$("#accountModal").addEventListener("click", (e) => {
  if (e.target === $("#accountModal")) closeAccountModal();
});

// 匿名体验：进入游客身份（同样拥有陪伴起点，后续登录华为账号可升级接续）
$("#anonEnterBtn").addEventListener("click", () => {
  const accounts = loadAccounts();
  if (!accounts[ANON_KEY]) {
    accounts[ANON_KEY] = { name: "匿名用户", provider: "anon", createdAt: Date.now() };
    saveAccounts(accounts);
  }
  setCurrentSession(ANON_KEY);
  closeAccountModal();
  renderAccountModal();
  toast("已进入匿名模式，随时可在账户中心登录华为账号");
});

$("#logoutBtn").addEventListener("click", () => {
  openConfirm(
    "退出登录",
    "退出后仅清除云端登录凭证，当前账号的本地任务、设置和未同步修改都会保留。确定退出？",
    () => {
      // 先掐断一切自动同步：退出过程中绝不允许任何网络操作
      accountGeneration += 1; // 立即使已在途的令牌刷新结果失效
      stopRealtime();
      clearTimeout(pushTimer);
      clearTimeout(pushRetryTimer);
      clearTimeout(remoteTimer);
      cloudPending = false;
      cloudBusy = false;
      const cur = currentUser();
      const accounts = loadAccounts();
      const acc = cur ? accounts[cur.key] : null;
      if (acc) {
        delete acc.sb; // 只清除凭证；任务、设置、outbox、游标和墓碑继续属于该账号
        saveAccounts(accounts);
      }
      setCurrentSession(null); // 保存当前账号空间，并切回独立的本地空间
      closeAccountModal();
      renderAccountModal();
      toast("已退出登录，本地数据已保留");
    },
    "退出"
  );
});

renderAccountModal();

$("#setSound").addEventListener("change", (e) => {
  settings.sound = e.target.checked;
  saveSettings();
});

$("#setNotify").addEventListener("change", (e) => {
  settings.notifications = e.target.checked;
  saveSettings();
});

$("#setCloseBehavior").addEventListener("change", (e) => {
  settings.closeBehavior = e.target.value;
  saveSettings();
  if (ELECTRON) setDesktopConfig("closeBehavior", e.target.value);
});

// 设备标识：点击复制（本地观测值，不参与同步）
$("#deviceIdValue").addEventListener("click", async () => {
  const id = deviceId();
  try {
    await navigator.clipboard.writeText(id);
    toast("设备标识已复制");
  } catch {
    toast("复制失败：" + id);
  }
});

/* ---------------- 弹窗通用关闭 ---------------- */
const MODAL_CLOSE = {
  taskModal: closeTaskModal,
  tagFilterModal: () => { if (tagManaging) exitTagManage(); else setTagFilterOpen(false); },
  confirmModal: closeConfirmModal,
  settingsModal: closeSettingsModal,
  accountModal: closeAccountModal,
};

for (const id of Object.keys(MODAL_CLOSE)) {
  document.getElementById(id).addEventListener("mousedown", (e) => {
    if (e.target === e.currentTarget) MODAL_CLOSE[id]();
  });
}

document.addEventListener("keydown", (e) => {
  if (e.key !== "Escape") return;
  closeCalendar();
  closeDatePicker();
  closeTimePicker();
  // 只关闭最顶层的弹窗：确认窗压在标签窗上时先关确认窗，标签窗处于管理视图时先退回筛选。
  for (const id of Object.keys(MODAL_CLOSE).reverse()) {
    if (!document.getElementById(id).classList.contains("hidden")) {
      MODAL_CLOSE[id]();
      return;
    }
  }
});

/* ---------------- 筛选切换 ---------------- */
function setFilter(filter) {
  currentFilter = filter;
  $("#filters .active").classList.remove("active");
  $(`#filters [data-filter="${filter}"]`).classList.add("active");
  render();
}

$("#filters").addEventListener("click", (e) => {
  const btn = e.target.closest("button[data-filter]");
  if (!btn || btn.classList.contains("active")) return;
  setFilter(btn.dataset.filter);
});

/* ---------------- 搜索 ---------------- */
$("#searchInput").addEventListener("input", (e) => {
  searchQuery = e.target.value.trim().toLowerCase();
  render();
});

$("#searchToggleBtn").addEventListener("click", () => {
  const row = $("#searchRow");
  const show = row.classList.contains("hidden");
  row.classList.toggle("hidden", !show);
  $("#searchToggleBtn").classList.toggle("on", show);
  if (show) {
    $("#searchInput").focus();
  } else if (searchQuery) {
    $("#searchInput").value = "";
    searchQuery = "";
    render();
  }
});

/* ---------------- 标签面板 ---------------- */
function setTagFilterOpen(open) {
  if (open && tagUsage().length === 0) return;
  tagsOpen = open;
  if (!open) tagManaging = false;
  syncTagView();
  render();
  syncTagFilterModal(true);
}

$("#tagToggleBtn").addEventListener("click", () => setTagFilterOpen(!tagsOpen));
$("#tagPanelClose").addEventListener("click", () => {
  setTagFilterOpen(false);
  $("#tagToggleBtn").focus();
});
$("#tagSearchInput").addEventListener("input", (e) => {
  tagQuery = e.target.value;
  renderTagPanel();
});
$("#tagMoreBtn").addEventListener("click", () => {
  tagsExpanded = !tagsExpanded;
  renderTagPanel();
});
$("#tagClearBtn").addEventListener("click", () => {
  activeTags.clear();
  render();
});

/* ---------------- 排序方式 ---------------- */
$("#sortSelect").addEventListener("change", (e) => {
  settings.sortMode = e.target.value;
  saveSettings();
  render();
  if (settings.sortMode === "manual") toast("自定义排序：直接拖拽任务调整顺序");
});

/* ---------------- 主题风格 / 主题色 / 深浅色 ---------------- */
// 两套风格各自的色板：things=单强调色（浅/深各一版），soft=渐变双色
const ACCENT_PALETTES = {
  things: [
    { id: "blue", name: "蓝色", light: "#5a7bd6", dark: "#8aa6e8" },
    { id: "indigo", name: "靛蓝", light: "#6b62d6", dark: "#9a92ec" },
    { id: "purple", name: "紫色", light: "#a05fc8", dark: "#c08ee0" },
    { id: "pink", name: "粉色", light: "#d162a4", dark: "#e893c6" },
    { id: "red", name: "红色", light: "#d65a5a", dark: "#e88f8f" },
    { id: "orange", name: "橙色", light: "#dd8544", dark: "#eab07c", ink: true },
    { id: "yellow", name: "黄色", light: "#c99a2e", dark: "#e3c375", ink: true },
    { id: "green", name: "绿色", light: "#5aa06b", dark: "#92c7a1" },
    { id: "teal", name: "青色", light: "#46a3a8", dark: "#83c8cc" },
    { id: "brown", name: "棕色", light: "#9c7a55", dark: "#c2a179" },
  ],
  soft: [
    { id: "violet", name: "紫蓝", l: ["#6c7ff5", "#a78bfa"], d: ["#8b9bff", "#b79bfa"] },
    { id: "sunset", name: "粉橙", l: ["#f06292", "#ff9e57"], d: ["#ff8fb0", "#ffb97a"] },
    { id: "ocean", name: "蓝青", l: ["#4aa3f0", "#34d1c0"], d: ["#6cb8f5", "#5fe3d2"] },
    { id: "mint", name: "薄荷", l: ["#2fbf87", "#6fd06f"], d: ["#4ad4a4", "#8fe38f"] },
    { id: "amber", name: "琥珀", l: ["#f5a623", "#f7c948"], d: ["#fbbf5f", "#ffd97a"], ink: true },
    { id: "rose", name: "玫红", l: ["#ef5f7e", "#e26bc0"], d: ["#ff7d95", "#f08fd0"] },
  ],
};

function currentPalette() {
  return ACCENT_PALETTES[settings.style] || ACCENT_PALETTES.things;
}

// 云同步校验用：两套色板的全部合法强调色 id
const VALID_ACCENTS = new Set(
  [...ACCENT_PALETTES.things, ...ACCENT_PALETTES.soft].map((c) => c.id)
);

// 把所选主题色注入 CSS 变量（--accent / --accent2 / --grad），全局联动
function applyStyle() {
  const root = document.documentElement;
  root.dataset.style = settings.style;
  const pal = currentPalette();
  const c = pal.find((x) => x.id === settings.accent) || pal[0];
  settings.accent = c.id;
  const dark = settings.theme === "dark";
  if (settings.style === "things") {
    const a = dark ? c.dark : c.light;
    root.style.setProperty("--accent", a);
    root.style.setProperty("--accent2", a);
    root.style.setProperty("--grad", `linear-gradient(135deg, ${a}, ${a})`);
  } else {
    const [c1, c2] = dark ? c.d : c.l;
    root.style.setProperty("--accent", c1);
    root.style.setProperty("--accent2", c2);
    root.style.setProperty("--grad", `linear-gradient(135deg, ${c1}, ${c2})`);
  }
  // 深色主题下强调色是浅色粉彩，其上的勾/图标/文字需改用深色墨保证对比度
  root.dataset.accentInk = c.ink || dark ? "1" : "0";
}

function applyTheme() {
  document.documentElement.dataset.theme = settings.theme;
  syncChromeTheme();
  const sd = $("#setDark");
  if (sd) sd.checked = settings.theme === "dark";
  applyStyle();
}

// 设置弹窗内的风格分段器 + 色板渲染
function updateSegPill(container) {
  const pill = container?.querySelector(".seg-pill");
  const active = container?.querySelector("button.active");
  if (!pill || !active || active.offsetWidth === 0) return;
  pill.style.width = `${active.offsetWidth}px`;
  pill.style.height = `${active.offsetHeight}px`;
  pill.style.transform = `translate(${active.offsetLeft}px, ${active.offsetTop}px)`;
}

function renderStyleSeg() {
  for (const b of $("#styleSeg").querySelectorAll("button[data-style]")) {
    b.classList.toggle("active", b.dataset.style === settings.style);
  }
  requestAnimationFrame(() => updateSegPill($("#styleSeg")));
}

window.addEventListener("resize", () => {
  updateSegPill($("#filters"));
  updateSegPill($("#styleSeg"));
});

function renderAccentSwatches() {
  const box = $("#accentSwatches");
  box.innerHTML = "";
  const dark = settings.theme === "dark";
  for (const c of currentPalette()) {
    const b = document.createElement("button");
    b.type = "button";
    b.className = "swatch" + (c.id === settings.accent ? " on" : "");
    b.title = c.name;
    b.setAttribute("aria-label", c.name);
    b.style.background =
      settings.style === "things"
        ? dark
          ? c.dark
          : c.light
        : `linear-gradient(135deg, ${dark ? c.d[0] : c.l[0]}, ${dark ? c.d[1] : c.l[1]})`;
    b.addEventListener("click", () => {
      settings.accent = c.id;
      saveSettings();
      applyStyle();
      renderAccentSwatches();
    });
    box.appendChild(b);
  }
}

$("#styleSeg").addEventListener("click", (e) => {
  const b = e.target.closest("button[data-style]");
  if (!b || b.dataset.style === settings.style) return;
  settings.style = b.dataset.style;
  if (!currentPalette().some((x) => x.id === settings.accent)) settings.accent = currentPalette()[0].id;
  saveSettings();
  applyStyle();
  renderStyleSeg();
  renderAccentSwatches();
});

$("#setDark").addEventListener("change", (e) => {
  settings.theme = e.target.checked ? "dark" : "light";
  saveSettings();
  applyTheme();
  renderAccentSwatches();
});

/* ARCHIVE-CODEC-START ---------------- 存档编解码（v3：短键名 + 省略默认值） ----------------
 * 备份存档格式：JSON.stringify({app,v:3,at,tasks:[packTask...]})
 * 注：陪伴起点只认云端 profiles.first_at（本地不存，导别人的包不影响自己的起点）
 * 本地存储（LS 快照文件）仍为原始全字段 JSON（loadTasks/saveTasks 不变，零迁移）
 * 导入自动识别：gzip 魔数 → v3 存档；否则 → 旧版明文 JSON（长键名，同样兼容）
 * ============================================================ */
/* 长短键名映射单源：todo-core 的 ARCHIVE_ALIASES（短→长），与导入校验共用一张表 */
const ARCHIVE_ALIASES = CORE.ARCHIVE_ALIASES;

// 打包单条任务：短键名 + 省略 null/默认值（createdAt 参与排序，始终保留）
function packTask(t) {
  const o = { i: t.id, t: t.title, s: t.start, o: t.done, c: t.createdAt, u: t.updatedAt || t.createdAt };
  if (typeof t.ord === "number") o.q = t.ord;
  if (t.due) o.d = t.due;
  if (t.note) o.n = t.note;
  if (t.priority !== "none") o.p = t.priority;
  if (t.tags && t.tags.length) o.g = t.tags;
  if (t.repeat !== "none") {
    o.r = t.repeat;
    if (t.repeatDays && t.repeatDays.length) o.w = t.repeatDays;
  }
  if (Number.isFinite(t.completedAt)) o.f = t.completedAt;
  if (t.generatedFrom) o.x = t.generatedFrom;
  if (t.generatedNextId) o.y = t.generatedNextId;
  return o;
}

// 解包单条任务：还原键名后交给 normalizeTask 补默认值（长键名旧格式也直接透传）
function unpackTask(o) {
  const t = {};
  for (const k in o) t[ARCHIVE_ALIASES[k] || k] = o[k];
  return normalizeTask(t);
}

async function gunzipBytes(buf, maxBytes = CORE.MAX_ARCHIVE_TEXT_BYTES) {
  const stream = new Blob([buf]).stream().pipeThrough(new DecompressionStream("gzip"));
  const reader = stream.getReader();
  const decoder = new TextDecoder();
  const encoder = new TextEncoder();
  let text = "";
  let bytes = 0;
  try {
    for (;;) {
      const { value, done } = await reader.read();
      if (done) break;
      const chunk = decoder.decode(value, { stream: true });
      bytes += encoder.encode(chunk).byteLength;
      if (bytes > maxBytes) {
        await reader.cancel();
        throw new Error("备份解压后超过大小限制");
      }
      text += chunk;
    }
    const tail = decoder.decode();
    bytes += encoder.encode(tail).byteLength;
    if (bytes > maxBytes) throw new Error("备份解压后超过大小限制");
    return text + tail;
  } finally {
    reader.releaseLock();
  }
}

function buildArchiveBlob(taskList) {
  const payload = JSON.stringify({
    app: "todolist", v: 3, at: new Date().toISOString(), tasks: taskList.map(packTask),
  });
  return new Blob([payload], { type: "application/json" });
}
/* ARCHIVE-CODEC-END */

/* ---------------- 导入 / 导出 ---------------- */
$("#exportBtn").addEventListener("click", async () => {
  const blob = buildArchiveBlob(tasks);
  const url = URL.createObjectURL(blob);
  const a = document.createElement("a");
  const d = new Date();
  a.href = url;
  a.download = `todo-backup-${d.getFullYear()}${pad(d.getMonth() + 1)}${pad(d.getDate())}.json`;
  a.click();
  URL.revokeObjectURL(url);
  toast(`已导出 ${tasks.length} 条任务备份`);
});

$("#importBtn").addEventListener("click", () => $("#importFile").click());

$("#importFile").addEventListener("change", (e) => {
  const file = e.target.files[0];
  e.target.value = ""; // 允许重复选择同一文件
  if (!file) return;
  if (file.size > CORE.MAX_ARCHIVE_BYTES) {
    toast("导入失败：备份文件不能超过 10 MB");
    return;
  }
  closeSettingsModal(); // 先关设置弹窗，避免遮挡导入确认框
  const reader = new FileReader();
  reader.onload = async () => {
    try {
      const buf = new Uint8Array(reader.result);
      let text;
      if (buf[0] === 0x1f && buf[1] === 0x8b) {
        if (typeof DecompressionStream === "undefined") throw new Error("当前浏览器不支持 gzip 备份");
        text = await gunzipBytes(buf);
      } else {
        text = new TextDecoder("utf-8").decode(buf);
      }
      if (new TextEncoder().encode(text).byteLength > CORE.MAX_ARCHIVE_TEXT_BYTES) {
        throw new Error("备份内容不能超过 20 MB");
      }
      const data = JSON.parse(text);
      const incomingTasks = CORE.validateArchive(data);
      const imported = incomingTasks.map(unpackTask);
      openConfirm(
        "导入备份",
        `备份文件包含 ${imported.length} 条任务，导入后将替换当前的全部数据。是否继续？`,
        () => {
          tasks = imported;
          saveTasks();
          // v6.3：导入是整表替换，q 已从 set op 移除，纯重排（同 id 换顺序）
          // 产不出内容 diff，必须显式补一条 order op，否则新顺序传不到对端。
          if (oplogActive()) {
            enqueueOp({ type: "order", task_id: null, payload: { ids: tasks.map((x) => x.id) } });
            scheduleCloudPush();
          }
          render();
          toast(`已导入 ${imported.length} 条任务`);
        },
        "导入"
      );
    } catch (error) {
      toast("导入失败：" + ((error && error.message) || "不是有效的备份文件"));
    }
  };
  reader.onerror = () => toast("导入失败：无法读取备份文件");
  reader.readAsArrayBuffer(file);
});

/* ---------------- 清空所有数据 ---------------- */
$("#clearAllBtn").addEventListener("click", () => {
  if (!tasks.length) {
    toast("当前没有任何数据");
    return;
  }
  closeSettingsModal(); // 避免遮挡确认框
  openConfirm(
    "清空所有数据",
    `将删除全部 ${tasks.length} 条任务并清空本地存档，此操作不可撤销。是否继续？`,
    () => {
      tasks = [];
      saveTasks();
      render();
      toast("已清空所有数据");
    },
    "清空"
  );
});

/* ---------------- 到期提醒横幅 ----------------
 * 启动、云同步合并、每 30 秒巡检时重新评估：
 * 有过期/今日到期 → 弹出；全部处理完 → 自动收起；
 * 用户手动关闭后本轮不再弹，直到提醒清零重新计。 */
function checkReminders() {
  const dueToday = tasks.filter(isDueToday);
  const overdue = tasks.filter(isOverdue);
  if (dueToday.length === 0 && overdue.length === 0) {
    $("#reminderBanner").classList.add("hidden");
    reminderDismissed = false;
    return;
  }
  if (reminderDismissed) return;
  const parts = [];
  if (overdue.length > 0) parts.push(`<strong>${overdue.length}</strong> 项任务已过期`);
  if (dueToday.length > 0) parts.push(`<strong>${dueToday.length}</strong> 项任务今日到期`);
  $("#reminderText").innerHTML = `提醒：${parts.join("，")}`;
  $("#reminderBanner").classList.remove("hidden");
}

$("#reminderView").addEventListener("click", () => {
  searchQuery = "";
  $("#searchInput").value = "";
  activeTags.clear();
  selectedDate = todayKey();
  setFilter(tasks.some(isOverdue) ? "overdue" : "all");
  reminderDismissed = true;
  $("#reminderBanner").classList.add("hidden");
});

$("#reminderClose").addEventListener("click", () => {
  reminderDismissed = true;
  $("#reminderBanner").classList.add("hidden");
});

/* ---------------- Electron 集成（Web 模式下 ELECTRON 为 null，全部跳过） ---------------- */
const ELECTRON = typeof window !== "undefined" ? window.electronAPI || null : null;

/* ---------------- 华为账号登录（Electron 走主进程 OAuth；Web 端提示用桌面版） ---------------- */
{
  const HW_LABEL = "华为账号登录";
  $("#hwLoginBtn").addEventListener("click", async () => {
    if (!ELECTRON || !ELECTRON.hwLogin) {
      toast("华为账号登录需在桌面版中使用");
      return;
    }
    const btn = $("#hwLoginBtn");
    if (btn.classList.contains("busy")) return;
    const loginGeneration = accountGeneration;
    const sessionAtLogin = LS.getItem(SESSION_KEY);
    btn.classList.add("busy");
    btn.textContent = "等待授权完成…";
    let r;
    try {
      r = await ELECTRON.hwLogin();
    } catch (e) {
      r = { error: (e && e.message) || String(e) };
    }
    btn.classList.remove("busy");
    btn.textContent = HW_LABEL;
    if (!r) return;
    if (r.error) {
      if (r.error !== "canceled") toast("华为登录失败：" + r.error);
      return;
    }
    // 授权期间用户可能已退出或切换账号；过期结果不得重新建立会话。
    if (loginGeneration !== accountGeneration || sessionAtLogin !== LS.getItem(SESSION_KEY)) return;
    const key = "hwid:" + r.openID;
    const accounts = loadAccounts();
    if (!accounts[key]) {
      accounts[key] = { name: r.name || "华为用户", provider: "hwid", createdAt: Date.now() };
    } else if (r.name && accounts[key].provider === "hwid") {
      accounts[key].name = r.name; // 跟随华为昵称更新
    }
    delete accounts[key].firstAt; // 陪伴起点不再本地存储，唯一来源为云端 profiles.first_at
    // 先恢复该账号自己的本地空间，再计算陪伴起点；新账号才继承当前本地/匿名数据。
    let latestAccounts = loadAccounts();
    latestAccounts[key] = accounts[key];
    saveAccounts(latestAccounts);
    setCurrentSession(key);
    const switchedGeneration = accountGeneration;
    const switchedSession = LS.getItem(SESSION_KEY);
    // 用华为凭证换 Supabase 会话（失败不阻断本地登录，重新登录可重试）
    btn.textContent = "连接云端…";
    // 上报目标账号本地最早任务创建时间：首次建号时云端 first_at 以它为准
    let firstTaskAt = 0;
    for (const t of tasks) if (t.createdAt && (!firstTaskAt || t.createdAt < firstTaskAt)) firstTaskAt = t.createdAt;
    const ex = await sbExchange(r, firstTaskAt);
    btn.textContent = HW_LABEL; // 无论成败都恢复按钮文案
    if (switchedGeneration !== accountGeneration || switchedSession !== LS.getItem(SESSION_KEY)) return;
    if (ex.sb) latestAccounts[key].sb = ex.sb;
    saveAccounts(latestAccounts);
    closeAccountModal();
    renderAccountModal();
    if (ex.sb) {
      toast(`华为账号登录成功，欢迎你，${latestAccounts[key].name}`);
      startRealtime();
      setTimeout(autoSync, 800); // 登录后自动拉取合并（本地为空则回填云端数据）
    } else {
      toast(`已登录 ${accounts[key].name}，但云端会话获取失败：${ex.err}`);
    }
  });
}

/* ---------------- 谷歌账号登录（Electron：系统浏览器 + 本机回环回调 + PKCE） ---------------- */
{
  const GG_LABEL = "谷歌账号登录";
  $("#ggLoginBtn").addEventListener("click", async () => {
    if (!ELECTRON || !ELECTRON.googleLogin) {
      toast("谷歌账号登录需在桌面版中使用");
      return;
    }
    const btn = $("#ggLoginBtn");
    if (btn.classList.contains("busy")) return;
    const loginGeneration = accountGeneration;
    const sessionAtLogin = LS.getItem(SESSION_KEY);
    btn.classList.add("busy");
    btn.textContent = "等待授权完成…";
    let r;
    try {
      r = await ELECTRON.googleLogin();
    } catch (e) {
      r = { error: (e && e.message) || String(e) };
    }
    btn.classList.remove("busy");
    btn.textContent = GG_LABEL;
    if (!r) return;
    if (r.error) {
      if (r.error !== "canceled") toast("谷歌登录失败：" + r.error);
      return;
    }
    if (loginGeneration !== accountGeneration || sessionAtLogin !== LS.getItem(SESSION_KEY)) return;
    const key = "ggl:" + r.sub;
    const accounts = loadAccounts();
    if (!accounts[key]) {
      accounts[key] = { name: r.name || "谷歌用户", provider: "google", createdAt: Date.now() };
    } else if (r.name && accounts[key].provider === "google") {
      accounts[key].name = r.name; // 跟随谷歌昵称更新
    }
    delete accounts[key].firstAt; // 陪伴起点唯一来源为云端 profiles.first_at
    // 先恢复该账号自己的本地空间，再计算陪伴起点；新账号才继承当前本地/匿名数据。
    let latestAccounts = loadAccounts();
    latestAccounts[key] = accounts[key];
    saveAccounts(latestAccounts);
    setCurrentSession(key);
    const switchedGeneration = accountGeneration;
    const switchedSession = LS.getItem(SESSION_KEY);
    btn.textContent = "连接云端…";
    // 上报目标账号本地最早任务创建时间：首次建号时云端 first_at 以它为准
    let firstTaskAt = 0;
    for (const t of tasks) if (t.createdAt && (!firstTaskAt || t.createdAt < firstTaskAt)) firstTaskAt = t.createdAt;
    const ex = await sbExchange(r, firstTaskAt, "google");
    btn.textContent = GG_LABEL; // 无论成败都恢复按钮文案
    if (switchedGeneration !== accountGeneration || switchedSession !== LS.getItem(SESSION_KEY)) return;
    if (ex.sb) latestAccounts[key].sb = ex.sb;
    saveAccounts(latestAccounts);
    closeAccountModal();
    renderAccountModal();
    if (ex.sb) {
      toast(`谷歌账号登录成功，欢迎你，${latestAccounts[key].name}`);
      startRealtime();
      setTimeout(autoSync, 800); // 登录后自动拉取合并（本地为空则回填云端数据）
    } else {
      toast(`已登录 ${accounts[key].name}，但云端会话获取失败：${ex.err}`);
    }
  });
}

/* ---------------- 云端同步（Supabase · 全自动 op-log） ----------------
 * 与鸿蒙版共用同一 Supabase 项目与 auth 用户。
 * 同步通道是 tasks_op 操作流水（+ sync_cursor 游标、sync_checkpoint 检查点、
 * sync_state 门铃）；v4 时代的 Storage 整包存档 sync.json(.gz) 已退役，
 * 本文件不再有任何 Supabase Storage 调用（本地备份走文件对话框，与云端无关）。
 * 会话来源：登录时经 Edge Function huawei-auth / google-auth 换取，存账户记录 acc.sb，过期自动续期。
 * ============================================================ */
const SB_URL = "https://rqrijcjzhipcwdrgrgwf.supabase.co";
const SB_ANON = "sb_publishable_7V8Ov31ZYw2LpP5PgbkswQ_PF3gw5C7";

// 第三方凭证 → Supabase 会话（Edge Function：huawei-auth / google-auth）
// 成功返回 { sb }，失败返回 { err }（带原因，便于区分断网/服务端错误）
async function sbExchange(r, firstTaskAt, provider) {
  const isGoogle = provider === "google";
  try {
    const res = await fetch(`${SB_URL}/functions/v1/${isGoogle ? "google-auth" : "huawei-auth"}`, {
      method: "POST",
      headers: { "Content-Type": "application/json", apikey: SB_ANON },
      // firstTaskAt：本地最早任务创建时间，首次建号时云端 first_at 以它为准
      body: JSON.stringify(
        isGoogle
          ? { idToken: r.idToken || "", firstTaskAt: firstTaskAt || 0 }
          : { idToken: r.idToken || "", huaweiAccessToken: r.accessToken || "", firstTaskAt: firstTaskAt || 0 }
      ),
    });
    if (!res.ok) return { err: "云端返回 HTTP " + res.status };
    const d = await res.json();
    if (!d.access_token || !d.user_id) return { err: "云端未返回有效会话" };
    return {
      sb: {
        access_token: d.access_token,
        refresh_token: d.refresh_token || "",
        expiresAt: Date.now() + (d.expires_in || 3600) * 1000,
        userId: d.user_id,
        // 云端陪伴起点（profiles.first_at），登录时用于回拨对齐
        cloudFirstAt: Number(d.profile && d.profile.first_at) || 0,
        // 华为头像（profiles.avatar_url，由 Edge Function 从凭证解析入库）
        avatar: String((d.profile && d.profile.avatar_url) || ""),
      },
    };
  } catch (e) {
    return { err: "网络不通（" + ((e && e.message) || e) + "），请确认代理已开启" };
  }
}

// 取有效 Supabase 会话；临近过期（<60s）先用 refresh_token 续期
async function ensureSbSession(key) {
  const generation = accountGeneration;
  const isCurrentAccount = () =>
    generation === accountGeneration && LS.getItem(SESSION_KEY) === key;
  const accounts = loadAccounts();
  const acc = accounts[key];
  if (!isCurrentAccount() || !acc || !acc.sb || !acc.sb.access_token) return null;
  if (acc.sb.expiresAt - Date.now() > 60000) return acc.sb;

  const expectedRefreshToken = acc.sb.refresh_token;
  const expectedUserId = acc.sb.userId;
  try {
    const res = await fetch(`${SB_URL}/auth/v1/token?grant_type=refresh_token`, {
      method: "POST",
      headers: { "Content-Type": "application/json", apikey: SB_ANON },
      body: JSON.stringify({ refresh_token: expectedRefreshToken }),
    });
    if (!res.ok || !isCurrentAccount()) return null;
    const d = await res.json();
    if (!d.access_token || !isCurrentAccount()) return null;

    // 重新读取最新账户快照，既避免覆盖切换后的数据，也拒绝同一账号已被重新登录/
    // 退出后替换过的令牌。只有代次、当前账号、用户 ID 和旧刷新令牌都一致才写回。
    const latestAccounts = loadAccounts();
    const latestAcc = latestAccounts[key];
    if (!CORE.canCommitSbRefresh({
      key,
      generation,
      currentGeneration: accountGeneration,
      sessionKey: LS.getItem(SESSION_KEY),
      latestAcc,
      expectedUserId,
      expectedRefreshToken,
    })) return null;
    latestAcc.sb = {
      access_token: d.access_token,
      refresh_token: d.refresh_token || latestAcc.sb.refresh_token,
      expiresAt: Date.now() + (d.expires_in || 3600) * 1000,
      userId: latestAcc.sb.userId,
      cloudFirstAt: latestAcc.sb.cloudFirstAt || 0,
      avatar: latestAcc.sb.avatar || "",
    };
    saveAccounts(latestAccounts);
    return latestAcc.sb;
  } catch {
    return null;
  }
}

const sbAuthHeaders = (sb) => ({ apikey: SB_ANON, Authorization: `Bearer ${sb.access_token}` });

// 已登录但本地会话缓存里没有云端起点（老版本升级/换设备）：启动时从 profiles 拉一次
async function syncCloudFirstAt() {
  const generation = accountGeneration;
  const user = currentUser();
  if (!user || !["hwid", "google"].includes(user.provider)) return;
  const accounts = loadAccounts();
  const acc = accounts[user.key];
  if (!acc || !acc.sb) return;
  if (acc.sb.cloudFirstAt && acc.sb.avatar) return; // 起点和头像都已缓存则不必拉
  const sb = await ensureSbSession(user.key);
  if (!sb) return;
  try {
    const res = await fetch(`${SB_URL}/rest/v1/profiles?select=first_at,avatar_url&uid=eq.${sb.userId}`, {
      headers: sbAuthHeaders(sb),
    });
    if (!res.ok) return;
    const rows = await res.json();
    const p = rows && rows[0];
    const fa = p ? Number(p.first_at) : 0;
    const av = p ? String(p.avatar_url || "") : "";
    if (fa || av) {
      // 网络等待期间可能已退出/换号/续期；只更新最新账号快照，绝不写回旧 accounts。
      const latestAccounts = loadAccounts();
      const latestAcc = latestAccounts[user.key];
      if (!CORE.canCommitAccountSnapshot({
        key: user.key,
        generation,
        currentGeneration: accountGeneration,
        sessionKey: LS.getItem(SESSION_KEY),
        latestAcc,
        expectedUserId: sb.userId,
      })) return;
      if (fa) latestAcc.sb.cloudFirstAt = fa;
      if (av) latestAcc.sb.avatar = av;
      saveAccounts(latestAccounts);
      renderAccountModal();
    }
  } catch {}
}

/* ---- 检查点通道（sync_checkpoint）已随 v6 退役（§6.1）：
 * 回放改为纯按序执行后不再需要"权威快照"兜底，客户端也不读写这张表。 */

// 应用云端 settings：v6 无时间比较——按 seq 折叠到的那条就是"最新"，直接覆盖。
// settings.modified 降级为本地字段（应用时刷新，用于展示与内容签名的稳定性）。
function applyCloudSettings(s) {
  if (!s || typeof s !== "object") return false;
  let changed = false;
  const assign = (key, ok, fallback) => {
    if (ok && settings[key] !== s[key]) { settings[key] = s[key]; changed = true; }
    else if (!ok && settings[key] === undefined) settings[key] = fallback;
  };
  assign("theme", s.theme === "light" || s.theme === "dark", "light");
  assign("sortMode", ["due", "priority", "manual"].includes(s.sortMode), "due");
  assign("sound", typeof s.sound === "boolean", true);
  assign("notifications", typeof s.notifications === "boolean", true);
  assign("style", ["things", "soft"].includes(s.style), "things");
  assign("accent", VALID_ACCENTS.has(s.accent), "blue");
  settings.modified = Date.now();
  lastSettingsSig = settingsContentSig(); // 远端应用后同步基线，避免本地 saveSettings 误记 op
  if (!changed) return false;
  saveSettings();
  applyTheme();
  renderStyleSeg();
  renderAccentSwatches();
  $("#sortSelect").value = settings.sortMode;
  $("#setSound").checked = settings.sound;
  $("#setNotify").checked = settings.notifications;
  return true;
}

/* ---------------- 云同步（全自动 · v6 op-log） ----------------
 * 本地任何改动 2s 防抖后自动推 op（+ sync_state 门铃，at 语义改为最新 seq）；
 * Realtime 直接订阅 tasks_op INSERT → 按 seq 有界续拉回放；60s 兜底补偿一次。
 * v6 无回声抑制：op 按 seq 幂等折叠，自己推的 op 拉回来 replays 天然无害，
 * 旧的 lastPushAt/pollSeenAt 双抑制变量随之删除。
 * 守卫：outbox 为空时绝不推送；退出登录不做任何网络操作。
 * ============================================================ */
let cloudBusy = false;
let cloudPending = false;
let pushTimer = null;
let pushRetryTimer = null; // 云锁占用/推送失败后的 15s 重排（去重用）
let remoteTimer = null;

function canSync() {
  const user = currentUser();
  if (!user || !["hwid", "google"].includes(user.provider)) return false;
  const acc = loadAccounts()[user.key];
  return !!(acc && acc.sb && acc.sb.userId);
}

function refreshSyncStatus() {
  if (!$("#accountModal").classList.contains("hidden")) renderAccountModal();
}

/* ---- 历史快照：撤销依据，最多 5 版 ---- */
/* ---- 逐任务合并 mergeRemote / applyMerged 已随 v4 存档通道退役（2026-11-14）：
 * 合并的唯一依据是 op-log 回放（replayOps），不再读云端整包快照。 */

/* ============================================================
 * v6 同步层：操作流水（op-log）
 * 本地每个改动记一条 op（set/del/settings）→ outbox →
 * 批量插入 tasks_op 表（Prefer: return=representation 取回服务端 seq）；
 * 拉取按游标有界续拉（BATCH=1000），回放纯按 seq 升序执行。
 * 回放规则（§6.4）：set 逐键覆盖（缺任务即新建）；del 直接移除；
 *                  旧 v5 行经 mapLegacyRow 折算成 set/del 后同规则执行。
 * 去重只用 seq<=cursor 跳过，没有 op_id 环、没有 LWW 元数据、没有检查点。
 * ============================================================ */
/* 存储键常量已提前到数据层声明（见文件顶部，避免 TDZ） */

// 参与同步的设置子集（v6 settings op 载荷；modified 不再上云，纯本地字段）
function settingsSubset() {
  return {
    theme: settings.theme,
    sortMode: settings.sortMode,
    sound: settings.sound,
    notifications: settings.notifications,
    style: settings.style,
    accent: settings.accent,
  };
}
function settingsContentSig() {
  return JSON.stringify(settingsSubset());
}
let lastSettingsSig = settingsContentSig();

let opOutbox = (() => {
  try {
    const a = JSON.parse(LS.getItem(OP_OUTBOX_KEY));
    return Array.isArray(a) ? a : [];
  } catch {
    return [];
  }
})();
let opCursor = Number(LS.getItem(OP_CURSOR_KEY)) || 0;

function saveOutbox() {
  LS.setItem(OP_OUTBOX_KEY, JSON.stringify(opOutbox));
  persistAccountData();
}
function saveCursor() {
  LS.setItem(OP_CURSOR_KEY, String(opCursor));
  persistAccountData();
}

// op-log 生效：云会话已建立、本账号已完成 v6 首迁
function oplogActive() {
  const user = currentUser();
  if (!user || !["hwid", "google"].includes(user.provider)) return false;
  const acc = loadAccounts()[user.key];
  return !!(acc && acc.sb && acc.sb.userId && acc.v6Migrated);
}

// 待推 op 入 outbox。op_id 只是本地 outbox 的移除标识（服务端幂等靠 seq 游标）。
function enqueueOp(op) {
  opOutbox.push({
    op_id: uid(),
    type: op.type, // "set" | "del" | "settings"
    task_id: op.task_id || null,
    payload: op.payload || {},
  });
  saveOutbox();
}

// saveTasks 的 diff 结果 → v6 op（set 只带变更字段，null 表示删除该字段）
function emitTaskOps(added, changed, removed, now) {
  const byId = new Map(tasks.map((t) => [t.id, t]));
  for (const id of added) {
    const t = byId.get(id);
    if (!t) continue;
    const payload = packTask(t);
    delete payload.q; // 顺序不再经 set op（v6.3：唯一载体是 order op），q 仅存历史行
    enqueueOp({ type: "set", task_id: id, payload });
  }
  for (const c of changed) {
    const t = byId.get(c.id);
    if (!t) continue;
    const newPack = packTask(t);
    const diff = {};
    for (const k in newPack) {
      if (k === "u" || k === "q") continue; // u 本地字段；q 改由 order op 整体承载
      if (JSON.stringify(newPack[k]) !== JSON.stringify(c.oldPack[k])) diff[k] = newPack[k];
    }
    for (const k in c.oldPack) {
      if (k !== "u" && k !== "q" && !(k in newPack)) diff[k] = null;
    }
    // 完成态规则（§6.4）：patch 里 o=true 而缺 f → 补 f=now，与本地勾选行为对齐
    if (diff.o === true && newPack.f === undefined) diff.f = now;
    if (Object.keys(diff).length > 0) {
      enqueueOp({ type: "set", task_id: c.id, payload: diff });
    }
  }
  for (const id of removed) enqueueOp({ type: "del", task_id: id });
}

/* ---- 推送：outbox 批量插入 tasks_op（return=representation 取回 seq），
 * 门铃 sync_state.at 改写"本批最新 seq"（D6），游标推到 max ---- */
async function pushOps() {
  if (!opOutbox.length) return true;
  const user = currentUser();
  if (!user) return false;
  const generation = accountGeneration;
  const sessionKey = LS.getItem(SESSION_KEY);
  const isCurrent = () => generation === accountGeneration && LS.getItem(SESSION_KEY) === sessionKey && sessionKey === user.key;
  const sb = await ensureSbSession(user.key);
  if (!sb || !isCurrent()) return false;
  let batchMaxSeq = 0;
  while (opOutbox.length) {
    if (!isCurrent()) return false;
    const head = opOutbox.slice(0, 100);
    const batch = head.map((o) => ({
      uid: sb.userId,
      op_id: o.op_id,
      type: o.type,
      task_id: o.task_id,
      payload: o.payload,
      client_ts: 0, // v6 列兼容占位：定序完全交给服务端 seq
      device_id: deviceId(), // 本设备标识（观测列，不参与定序）
    }));
    const res = await fetch(`${SB_URL}/rest/v1/tasks_op`, {
      method: "POST",
      headers: { ...sbAuthHeaders(sb), "Content-Type": "application/json", Prefer: "return=representation" },
      body: JSON.stringify(batch),
    });
    if (!res.ok) throw new Error("操作推送失败（HTTP " + res.status + "）");
    if (!isCurrent()) return false; // 旧账号请求不能删掉新账号的 outbox
    let inserted = [];
    try {
      inserted = await res.json();
    } catch {
      inserted = [];
    }
    // 拿不回插入行时保守处理：这批仍留在 outbox，下次重推由 seq 幂等折叠兜住
    //（重复 set/del 按序再折一次结果不变），不能盲删造成丢更新。
    if (!Array.isArray(inserted) || inserted.length !== batch.length) {
      throw new Error("操作推送回执异常");
    }
    for (const row of inserted) batchMaxSeq = Math.max(batchMaxSeq, Number(row.seq) || 0);
    const acknowledged = new Set(head.map((op) => op.op_id));
    opOutbox = opOutbox.filter((op) => !acknowledged.has(op.op_id));
    saveOutbox();
  }
  if (!isCurrent()) return false;
  if (batchMaxSeq > opCursor) {
    opCursor = batchMaxSeq; // 自己推的 op 本地状态已反映，游标直接越过
    saveCursor();
  }
  // 门铃（D6）：at 存"最新 seq"。过渡期旧版手机把它当时间戳，只会多拉一次，无害。
  try {
    await fetch(`${SB_URL}/rest/v1/sync_state?on_conflict=uid`, {
      method: "POST",
      headers: { ...sbAuthHeaders(sb), "Content-Type": "application/json", Prefer: "resolution=merge-duplicates" },
      body: JSON.stringify({ uid: sb.userId, at: batchMaxSeq || Date.now() }),
    });
  } catch {}
  if (!isCurrent()) return false;
  const accounts = loadAccounts();
  if (accounts[user.key]) {
    accounts[user.key].lastSyncMs = Date.now();
    saveAccounts(accounts);
  }
  return true;
}

/* ---- 顺序收敛：远端批次应用完后，把主数组按 ord 重排 ----
 * 自定义排序显示的就是数组顺序，而 applyOp 的 set 只原地打补丁（tasks[i] = t），
 * 位置不动。少了这一步，对端拖过来的 ord 值虽然进了本地却不生效；更糟的是
 * 下次本地拖动会按过期的数组位置重编 ord，把对端的顺序整体冲掉。
 * 稳定排序：ord 相同（或都没有 ord）时保持原有相对次序，幂等，不会来回抖。
 * 走 saveTasks 落盘（此时 applyingRemote=true），不会被签名 diff 当成
 * 本地改动再发一轮 op，因此不存在两端互相追着发的回环。 */
function sortTasksByOrd() {
  const idx = tasks.map((_, i) => i);
  idx.sort((a, b) => {
    const A = typeof tasks[a].ord === "number" ? tasks[a].ord : Number.MAX_SAFE_INTEGER;
    const B = typeof tasks[b].ord === "number" ? tasks[b].ord : Number.MAX_SAFE_INTEGER;
    if (A < B) return -1;
    if (A > B) return 1;
    return a - b; // 相等：按下标保持原次序
  });
  const next = idx.map((i) => tasks[i]);
  for (let i = 0; i < next.length; i++) if (next[i] !== tasks[i]) { tasks = next; return true; }
  return false; // 已经有序，连引用都不换
}

/* ---- 回放：纯按 seq 升序折叠一批 op（§6.4，期间 applyingRemote 抑制 op 再产出）
 * 去重只有一条规则：op.seq <= opCursor 跳过（自己推的/已折过的都在这里被越过）。
 * 旧 v5 行（add/update/delete）经 CORE.mapLegacyRow 折算成 set/del 后同规则执行。 ---- */

// 服务端行 → v6 op（新行直接整形，旧行走兼容映射）
function cloudRowToOp(row) {
  if (row.type === "settings") return { t: "settings", patch: row.payload || {} };
  if (row.type === "set") return { t: "set", id: row.task_id, patch: row.payload || {} };
  if (row.type === "del") return { t: "del", id: row.task_id };
  if (row.type === "order") {
    const ids = row.payload && row.payload.ids;
    return Array.isArray(ids) ? { t: "order", ids } : null; // 载荷异常：越过（seq 照常推进）
  }
  return CORE.mapLegacyRow(row);
}

// CORE.applyOp 就地改 state.tasks（splice/push 不换引用），而本地 tasks 会被
// 重绑定的 let 持有；薄包装把折叠结果写回外层绑定，语义与引擎完全一致。
function foldOneOp(op) {
  const state = { tasks, settings };
  const ok = CORE.applyOp(state, op, {
    packTask, unpackTask, now: Date.now(),
    applySettings: (target, patch) => applyCloudSettings(patch),
  });
  if (state.tasks !== tasks) tasks = state.tasks;
  return ok;
}

function replayOps(ops) {
  if (!ops.length) return 0;
  applyingRemote = true;
  let applied = 0;
  let changed = false;
  // 纯观测快照：折叠前记 done 状态，用于给"远端完成翻转"的行补轻动画（不参与任何 op 逻辑）
  const doneBefore = new Map(tasks.map((t) => [t.id, !!t.done]));
  try {
    for (const row of ops) {
      if (!row || !Number.isFinite(Number(row.seq))) continue;
      if (Number(row.seq) <= opCursor) continue; // 游标去重（替代 v5 的 op_id 去重环）
      const op = cloudRowToOp(row);
      if (!op) continue; // 无法识别的旧行：直接越过（seq 稍后统一推进）
      if (foldOneOp(op)) changed = true;
      applied++;
    }
    if (changed) {
      sortTasksByOrd(); // 远端拖动的 ord 值要在这里翻译成数组位置
      saveTasks(); // applyingRemote=true：只落盘 + 刷新签名，不产出 op
      render();
      markRemoteSettled(doneBefore);
      checkReminders();
    }
  } finally {
    applyingRemote = false;
  }
  return applied;
}

/** 远端翻为完成的轻量反馈：只播一次行 settle，无音效彩带；取消完成不播（对齐本机 celebrate）。 */
function markRemoteSettled(doneBefore) {
  if (window.matchMedia("(prefers-reduced-motion: reduce)").matches) return;
  for (const t of tasks) {
    if (!t.done || !doneBefore.has(t.id) || doneBefore.get(t.id)) continue;
    const li = document.querySelector(`#taskList .task-item[data-id="${CSS.escape(t.id)}"]`);
    if (!li) continue;
    li.classList.add("remote-settled");
    setTimeout(() => li.classList.remove("remote-settled"), 400);
  }
}

/* ---- 拉取：游标有界续拉（BATCH=1000 循环，不依赖控制台 max-rows）。
 * lookback=true 时从 cursor-LOOKBACK 重折一段窗口，自愈并发提交的 seq 空洞；
 * v6 折叠是"按序绝对值覆盖"，窗口重叠重放不改变结果（幂等）。
 * 检查点掉队重建已随 v6 退役：seq 单调 + return=representation，空洞只可能
 * 来自可见性延迟，回看重折即可自愈。 ---- */
const OP_PULL_BATCH = 1000;
const OP_PULL_LOOKBACK = 20;
async function pullOps(lookback) {
  const user = currentUser();
  if (!user) return 0;
  const generation = accountGeneration;
  const sessionKey = LS.getItem(SESSION_KEY);
  const isCurrent = () => generation === accountGeneration && LS.getItem(SESSION_KEY) === sessionKey && sessionKey === user.key;
  const sb = await ensureSbSession(user.key);
  if (!sb || !isCurrent()) throw new Error("云端会话已失效");
  let from = lookback ? Math.max(0, opCursor - OP_PULL_LOOKBACK) : opCursor;
  let total = 0;
  for (;;) {
    if (!isCurrent()) return total; // D12：切号后旧请求整包丢弃
    const res = await fetch(
      `${SB_URL}/rest/v1/tasks_op?uid=eq.${sb.userId}&seq=gt.${from}&order=seq.asc&limit=${OP_PULL_BATCH}`,
      { headers: sbAuthHeaders(sb) }
    );
    if (!res.ok) throw new Error("操作拉取失败（HTTP " + res.status + "）");
    const ops = await res.json();
    if (!Array.isArray(ops) || !ops.length) break;
    total += replayOps(ops);
    from = Number(ops[ops.length - 1].seq);
    opCursor = Math.max(opCursor, from); // 回看模式也只进不退
    saveCursor();
    if (ops.length < OP_PULL_BATCH) break;
  }
  if (total > 0 && isCurrent()) {
    const accounts = loadAccounts();
    if (accounts[user.key]) {
      accounts[user.key].lastSyncMs = Date.now();
      saveAccounts(accounts);
    }
  }
  return total;
}

/* ---- 冷启动探测：该 uid 云端是否已有流水。返回 null=失败/未就绪（保守，
 * 本轮不推基线、等下轮重试，绝不把"网络失败"误判成"新账号"）；
 * 返回 {has:boolean}：true=老账号（已有账本）→ 应从头重放、禁止推基线；
 * false=账本空=真正的新账号 → 才允许 pushBaselineOnce。 ---- */
async function probeRemoteHasOps() {
  const user = currentUser();
  if (!user) return null;
  const sb = await ensureSbSession(user.key);
  if (!sb) return null;
  try {
    const res = await fetch(
      `${SB_URL}/rest/v1/tasks_op?uid=eq.${sb.userId}&seq=gt.0&order=seq.asc&limit=1`,
      { headers: sbAuthHeaders(sb) }
    );
    if (!res.ok) return null;
    const rows = await res.json();
    return { has: Array.isArray(rows) && rows.length > 0 };
  } catch {
    return null;
  }
}

/* ---- v6 首迁（每账号一次）：本地基线整表转 set 流水推上云。
 * 不再做检查点比对——v6 按 seq 折叠，同内容 set 重折是幂等的，
 * 两台设备各推一份基线也只会 converging 到同一状态，不会像 v5
 * 那样在 LWW 上留双份噪声。 ---- */
async function pushBaselineOnce() {
  const generation = accountGeneration;
  const user = currentUser();
  if (!user) return false;
  const accounts = loadAccounts();
  const acc = accounts[user.key];
  if (!acc || !acc.sb || acc.v6Migrated) return true;
  const sb = await ensureSbSession(user.key);
  if (!sb) return false;
  const latestAccounts = loadAccounts();
  const latestAcc = latestAccounts[user.key];
  if (!CORE.canCommitAccountSnapshot({
    key: user.key,
    generation,
    currentGeneration: accountGeneration,
    sessionKey: LS.getItem(SESSION_KEY),
    latestAcc,
    expectedUserId: sb.userId,
  })) return false;
  if (!tasks.length) return false; // 禁止推空基线：本地无任务时整表退化为只推一条 settings，会覆盖对端设置并把游标推到末尾
  for (const t of tasks) {
    const payload = packTask(t);
    delete payload.q; // 顺序经下面这条 order op 传递
    enqueueOp({ type: "set", task_id: t.id, payload });
  }
  enqueueOp({ type: "order", task_id: null, payload: { ids: tasks.map((t) => t.id) } });
  enqueueOp({ type: "settings", task_id: null, payload: settingsSubset() });
  // 推送；失败则 outbox 保留，下次 autoSync 重试（v6Migrated 不置位）
  try {
    if (!await pushOps()) return false;
  } catch {
    return false;
  }
  const completedAccounts = loadAccounts();
  const completedAcc = completedAccounts[user.key];
  if (!CORE.canCommitAccountSnapshot({
    key: user.key,
    generation,
    currentGeneration: accountGeneration,
    sessionKey: LS.getItem(SESSION_KEY),
    latestAcc: completedAcc,
    expectedUserId: sb.userId,
  })) return false;
  completedAcc.v6Migrated = true;
  saveAccounts(completedAccounts);
  return true;
}

/* ---- 自动推送：2s 防抖，outbox 为空时绝不推送 ---- */
function scheduleCloudPush() {
  if (!canSync() || applyingRemote) return;
  cloudPending = true;
  refreshSyncStatus();
  clearTimeout(pushTimer);
  pushTimer = setTimeout(doAutoPush, 2000);
}

async function doAutoPush() {
  clearTimeout(pushTimer);
  clearTimeout(pushRetryTimer);
  if (!cloudPending) return;
  // 纯流水：outbox 为空时无事可做
  if (opOutbox.length === 0) {
    cloudPending = false;
    return;
  }
  // 云锁被占（首迁/手动同步正跑着）：让路但不清 pending，15s 后重排。
  // 10s 轮询与 60s 回看一见到 cloudPending 就跳过，不重排这条改动会一直悬挂。
  if (cloudBusy) {
    pushRetryTimer = setTimeout(doAutoPush, 15000);
    return;
  }
  cloudPending = false;
  cloudBusy = true;
  const generation = accountGeneration;
  refreshSyncStatus(); // 与手机版一致：推送开始即显示"同步中…"
  try {
    if (oplogActive()) {
      const pushed = await pushOps();
      if (!pushed || generation !== accountGeneration) return;
    }
  } catch {
    cloudPending = true;
    pushRetryTimer = setTimeout(doAutoPush, 15000); // 失败 15s 后重试
  } finally {
    cloudBusy = false;
    refreshSyncStatus();
  }
}

/* ---- 自动拉取 + 合并（manual=手动点击触发，完成后统一提示"同步完成"） ---- */
async function autoSync(manual) {
  if (!canSync() || cloudBusy) return;
  const generation = accountGeneration;
  const syncUser = currentUser();
  // v6 首迁（每账号一次）：未迁移时先探测云端账本，再决定"重放"还是"建基线"。
  // 关键修复：只看本地 v6Migrated 会把"老账号清数据重新登录"误判为"全新账号"，
  // 进而对已有流水的账号误推空基线（游标被推到末尾、再拉 seq>末尾=0 条、界面空白）。
  {
    const acc = loadAccounts()[syncUser.key];
    if (acc && acc.sb && !acc.v6Migrated) {
      cloudBusy = true;
      refreshSyncStatus();
      let probe = null;
      try {
        probe = await probeRemoteHasOps();
      } catch {}
      if (probe === null) {
        // 探测失败/未就绪：本轮不推基线，等下轮重试，绝不把失败误判为新账号
        cloudBusy = false;
        refreshSyncStatus();
        if (manual) toast("同步初始化失败，请稍后重试");
        return;
      }
      if (probe.has) {
        // 老账号：游标归 0 从头重放，禁止推基线，标记已迁移避免下轮重复探测
        opCursor = 0;
        saveCursor();
        const accounts = loadAccounts();
        if (accounts[syncUser.key]) {
          accounts[syncUser.key].v6Migrated = true;
          saveAccounts(accounts);
        }
        cloudBusy = false;
        refreshSyncStatus();
        // 不 return：落到下面 pushOps + pullOps(false)，从 seq 1 重放整条账本
      } else {
        if (!tasks.length) {
          // 全新账号且本地也为空：没有基线可推——直接标记已迁移激活流水
          // （账本空、游标 0，后续新 op 自然按 seq 进账，零风险）。
          const accounts = loadAccounts();
          if (accounts[syncUser.key]) {
            accounts[syncUser.key].v6Migrated = true;
            saveAccounts(accounts);
          }
          cloudBusy = false;
          refreshSyncStatus();
        } else {
          // 真正的新账号：才推基线（pushBaselineOnce 内部再挡 tasks=0 空基线）
          let mok = false;
          try {
            mok = await pushBaselineOnce();
          } catch {}
          cloudBusy = false;
          refreshSyncStatus();
          if (!mok) {
            if (manual) toast("同步初始化失败，请稍后重试");
            return;
          }
        }
      }
    }
  }
  if (generation !== accountGeneration || LS.getItem(SESSION_KEY) !== syncUser.key) return;
  if (cloudPending) await doAutoPush();
  if (generation !== accountGeneration || LS.getItem(SESSION_KEY) !== syncUser.key || !canSync() || !oplogActive()) return;
  cloudBusy = true;
  refreshSyncStatus();
  let ok = false;
  try {
    // 纯流水读路径：推待发改动 → 按游标有界续拉回放。推送失败时不拉取覆盖本地。
    const pushed = await pushOps();
    if (!pushed || generation !== accountGeneration || LS.getItem(SESSION_KEY) !== syncUser.key) return;
    await pullOps(false);
    if (generation !== accountGeneration || LS.getItem(SESSION_KEY) !== syncUser.key) return;
    ok = true;
  } catch {
    if (manual) toast("同步失败，请检查网络");
  } finally {
    cloudBusy = false;
    refreshSyncStatus();
    if (manual && ok) toast("同步完成");
  }
}

// v6 无回声抑制：自己推的 op seq<=cursor 在回放处天然跳过，直接防抖触发即可
function scheduleRemoteSync() {
  clearTimeout(remoteTimer);
  remoteTimer = setTimeout(autoSync, 1200);
}

/* ---- 5s 门铃轮询（P3 由 10s 收窄）：读 sync_state.at（v6 语义=最新 seq，D6），
 * 门铃越过本地游标才下载回放；Realtime 断线/丢事件时保证最终一致 ---- */
setInterval(async () => {
  if (!oplogActive() || cloudBusy || cloudPending) return;
  try {
    const user = currentUser();
    const sb = await ensureSbSession(user.key);
    if (!sb) return;
    const res = await fetch(`${SB_URL}/rest/v1/sync_state?uid=eq.${sb.userId}&select=at`, {
      headers: sbAuthHeaders(sb),
    });
    if (!res.ok) return;
    const rows = await res.json();
    const at = Array.isArray(rows) && rows.length ? Number(rows[0].at) : 0;
    if (at > opCursor) autoSync();
  } catch {}
}, 5000);

/* ---- Realtime：订阅 tasks_op INSERT（v6 直接监听流水行，门铃退化为兜底） ---- */
const rt = { ws: null, hb: null, swap: null, retryTimer: null, ref: 0, retry: 0 };

async function startRealtime() {
  if (!canSync() || (rt.ws && rt.ws.readyState <= 1)) return;
  const user = currentUser();
  const sb = await ensureSbSession(user.key);
  if (!sb || (rt.ws && rt.ws.readyState <= 1)) return;
  rt.retry = 0; // 显式发起（启动/登录/联网）重新计次
  const url = SB_URL.replace(/^http/, "ws") + "/realtime/v1/websocket?apikey=" + SB_ANON + "&vsn=1.0.0";
  let ws;
  try {
    ws = new WebSocket(url);
  } catch {
    scheduleRtRetry();
    return;
  }
  rt.ws = ws;
  ws.onopen = () => {
    rt.retry = 0;
    rt.ref++;
    // 重连即回看补偿一次：自愈 seq 空洞（并发提交可见性延迟）
    setTimeout(() => {
      if (oplogActive() && !cloudBusy) pullOps(true).catch(() => {});
    }, 1500);
    ws.send(
      JSON.stringify({
        topic: "phoenix",
        event: "phx_join",
        ref: String(rt.ref),
        payload: {
          access_token: sb.access_token,
          config: {
            postgres_changes: [
              { event: "INSERT", schema: "public", table: "tasks_op", filter: "uid=eq." + sb.userId },
            ],
          },
        },
      })
    );
  };
  ws.onmessage = (e) => {
    let m;
    try {
      m = JSON.parse(e.data);
    } catch {
      return;
    }
    if (typeof m.topic === "string" && m.topic.indexOf("realtime:") === 0) scheduleRemoteSync();
  };
  ws.onclose = () => {
    if (rt.ws === ws) rt.ws = null;
    clearInterval(rt.hb);
    rt.hb = null;
    scheduleRtRetry();
  };
  rt.hb = setInterval(() => {
    if (rt.ws && rt.ws.readyState === 1) {
      rt.ref++;
      rt.ws.send(JSON.stringify({ topic: "phoenix", event: "heartbeat", payload: {}, ref: String(rt.ref) }));
    }
  }, 25000);
  // 每 45 分钟换会话重连一次（token 续期）
  if (!rt.swap) rt.swap = setInterval(() => { stopRealtimeSoft(); startRealtime(); }, 45 * 60000);
}

function scheduleRtRetry() {
  clearTimeout(rt.retryTimer);
  if (rt.retry >= 6) return; // 放弃重连，等登录/联网事件再拉起
  const delay = Math.min(30000, 1000 * 2 ** rt.retry);
  rt.retry++;
  rt.retryTimer = setTimeout(startRealtime, delay);
}

function stopRealtimeSoft() {
  clearTimeout(rt.retryTimer);
  clearInterval(rt.hb);
  rt.hb = null;
  if (rt.ws) {
    try {
      rt.ws.onclose = null;
      rt.ws.close();
    } catch {}
    rt.ws = null;
  }
}

function stopRealtime() {
  clearInterval(rt.swap);
  rt.swap = null;
  stopRealtimeSoft();
}

/* ---- 接线 ---- */
onTasksSaved = scheduleCloudPush;
getSyncStatus = () => ({
  pending: cloudPending,
  busy: cloudBusy,
  connected: !!(rt.ws && rt.ws.readyState === 1),
});

/* ---- v6 回看补偿：空闲 60s 定期从 cursor-LOOKBACK 有界重折，seq 去重天然幂等 ---- */
setInterval(() => {
  if (!oplogActive() || cloudBusy || cloudPending) return;
  pullOps(true).catch(() => {});
}, 60000);

if (canSync()) {
  startRealtime();
  syncCloudFirstAt();
  setTimeout(autoSync, 2500);
}
window.addEventListener("online", () => {
  if (canSync()) {
    startRealtime();
    autoSync();
  }
});

// 窗口聚焦立即拉一次：桌面端最常见的"刚改完就想看对端"场景
window.addEventListener("focus", () => {
  if (oplogActive() && !cloudBusy && !cloudPending) pullOps(false).catch(() => {});
});

// 点击「云端同步」行：立即强制拉取合并一次（有待推送改动先推再拉）
$("#cloudSyncRow").addEventListener("click", () => {
  if (canSync() && !cloudBusy) autoSync(true);
});

// 到点桌面通知：持久化记录“任务 ID → 已提醒的截止时间”，重启后继续去重。
// 系统休眠可能让定时器停顿数天，因此回溯 7 天；编辑截止时间后会按新时间重新提醒。
const NOTIFIED_KEY = "todolist.notified.v1";
const notifiedDue = CORE.parseNotifiedDue(LS.getItem(NOTIFIED_KEY));
function tickNotifications() {
  if (!ELECTRON || settings.notifications === false) return;
  const now = Date.now();
  let changed = false;
  for (const t of tasks) {
    if (!CORE.shouldNotifyTask(t, notifiedDue, now, CORE.NOTIFICATION_LOOKBACK_MS)) continue;
    notifiedDue[t.id] = new Date(t.due).getTime();
    changed = true;
    try {
      ELECTRON.notify("待办提醒", `「${t.title}」已到截止时间（${formatDue(t.due)}）`);
    } catch (error) {
      console.error("桌面通知发送失败", error);
    }
  }
  if (!changed) return;
  for (const [id, dueTs] of Object.entries(notifiedDue)) {
    if (now - dueTs > CORE.NOTIFICATION_RETENTION_MS) delete notifiedDue[id];
  }
  LS.setItem(NOTIFIED_KEY, JSON.stringify(notifiedDue));
  persistAccountData();
}

if (ELECTRON) {
  // 关闭行为以主进程配置为准（跨重启生效），首次运行用本地设置同步过去
  ELECTRON.cfgGet().then((cfg) => {
    if (cfg && cfg.closeBehavior) {
      settings.closeBehavior = cfg.closeBehavior;
      saveSettings();
    } else {
      setDesktopConfig("closeBehavior", settings.closeBehavior || "tray");
    }
  }).catch((error) => {
    console.error("读取桌面配置失败", error);
    toast("读取桌面配置失败，本次设置可能无法保存");
  });
  // 托盘菜单「新建任务」→ 直接打开任务弹窗
  ELECTRON.onTrayNewTask(() => openTaskModal());
}

function setDesktopConfig(key, value) {
  return Promise.resolve(ELECTRON.cfgSet(key, value)).then((ok) => {
    if (ok !== true) {
      console.error("桌面配置写入未被主进程确认", key);
      toast("设置写入失败，请检查配置文件权限");
    }
    return ok === true;
  }).catch((error) => {
    console.error("桌面配置写入失败", error);
    toast("设置写入失败，请检查配置文件权限");
    return false;
  });
}

/* ---------------- 初始化 ---------------- */
initializeAccountData();
applyTheme();
$("#sortSelect").value = settings.sortMode;
render();
checkReminders();
// 页面保持打开时，定期刷新过期高亮状态 + 检查到点通知
setInterval(() => {
  render();
  tickNotifications();
}, 30000);
if (ELECTRON) tickNotifications();
