import { $, list, action, notify } from "./client.js";
import {
  STAGE,
  HANDOVER_STATUS,
  HANDOVER_STATUS_LABELS,
  CONFIRM_CRITERIA_VERSION,
  normalizeObservation,
  createConfirmation,
  isConfirmed,
  confirmationChecks,
  ensureHandover,
  recordHandoverExport,
  holdHandoverForRecovery,
  buildHandoverPackage,
  inspectHandoverMaterial,
  deliverHandover,
  unfinishedHandovers,
  reconcileHandovers,
  markHandoverResumed,
  findObservationByConfirm,
} from "./confirmation.js";
import {
  readReceivedPatrol,
  publishPatrolReceipt,
  claimHandoverId,
} from "./bridge.js";

// 暴露统一口径，便于本机调试与外部核对（模块本身仍是唯一业务规则来源）。
if (typeof window !== "undefined") {
  window.deskConfirmation = {
    CONFIRM_CRITERIA_VERSION,
    STAGE,
    HANDOVER_STATUS,
    HANDOVER_STATUS_LABELS,
    createConfirmation,
    isConfirmed,
    confirmationChecks,
    ensureHandover,
    buildHandoverPackage,
    inspectHandoverMaterial,
    deliverHandover,
  };
}

const database = new Promise((resolve, reject) => {
  const request = indexedDB.open("field-notebook-v1", 1);
  request.onupgradeneeded = () =>
    request.result.createObjectStore("observations", { keyPath: "id" });
  request.onsuccess = () => resolve(request.result);
  request.onerror = () => reject(request.error);
});
async function records() {
  const db = await database;
  return new Promise((resolve, reject) => {
    const request = db
      .transaction("observations")
      .objectStore("observations")
      .getAll();
    request.onsuccess = () =>
      resolve(
        (request.result || [])
          .map((row) => normalizeObservation(row))
          .sort((a, b) => String(b.created || "").localeCompare(String(a.created || ""))),
      );
    request.onerror = () => reject(request.error);
  });
}
async function store(row) {
  const db = await database;
  await new Promise((resolve, reject) => {
    const tx = db.transaction("observations", "readwrite");
    tx.objectStore("observations").put(row);
    tx.oncomplete = resolve;
    tx.onabort = () => reject(tx.error || new Error("本机存储不可用"));
  });
}
const draftKey = "field-notebook-draft";
let draft = { id: crypto.randomUUID(), point: null };
try {
  Object.assign(draft, JSON.parse(localStorage.getItem(draftKey) || "{}"));
} catch {
  notify("未能恢复上次草稿", true);
}
$("site").value = draft.site || "";
$("note").value = draft.note || "";
function coordinates(point) {
  return point
    ? `${point.lat.toFixed(5)}, ${point.lon.toFixed(5)}（±${Math.round(point.accuracy)} 米）`
    : "尚未定位";
}
function formatTime(value) {
  if (!value) return "时间缺失";
  const date = new Date(value);
  return Number.isNaN(date.getTime()) ? String(value) : date.toLocaleString();
}
$("location").textContent = coordinates(draft.point);
function saveDraft() {
  draft.site = $("site").value;
  draft.note = $("note").value;
  try {
    localStorage.setItem(draftKey, JSON.stringify(draft));
  } catch {
    notify("草稿写入失败，请检查本机可用空间", true);
  }
}
$("form").addEventListener("input", saveDraft);
window.addEventListener("pagehide", saveDraft);
action($("locate"), "click", async () => {
  if (!navigator.geolocation)
    throw new Error("此设备无法定位，可以手工填写点位");
  const activeDraft = draft;
  const pos = await new Promise((resolve, reject) =>
    navigator.geolocation.getCurrentPosition(resolve, reject, {
      timeout: 10000,
      enableHighAccuracy: true,
    }),
  );
  if (activeDraft !== draft) return;
  draft.point = {
    lat: pos.coords.latitude,
    lon: pos.coords.longitude,
    accuracy: pos.coords.accuracy,
  };
  $("location").textContent = coordinates(draft.point);
  saveDraft();
  notify("定位已加入草稿");
});

/* ----------------------- 渲染：本机日志 ----------------------- */

function makeButton(label, actionName, id, testid, variant = "secondary") {
  const button = document.createElement("button");
  button.type = "button";
  button.className = variant === "primary" ? "primary" : "secondary";
  button.textContent = label;
  button.dataset.action = actionName;
  button.dataset.id = id;
  button.setAttribute("data-testid", testid);
  return button;
}

function badge(text, className) {
  const span = document.createElement("span");
  span.className = `badge ${className}`;
  span.textContent = text;
  return span;
}

function appendLine(container, tag, text, className) {
  const line = document.createElement(tag);
  if (className) line.className = className;
  line.textContent = text;
  container.append(line);
  return line;
}

function renderObservation(el, row) {
  el.dataset.obsId = row.id;
  el.dataset.stage = row.stage;
  if (row.handover?.handoverId) el.dataset.handoverId = row.handover.handoverId;
  if (row.handover?.status) el.dataset.handoverStatus = row.handover.status;

  const head = document.createElement("div");
  head.className = "obs-head";
  const title = document.createElement("strong");
  title.className = "obs-site";
  title.textContent = row.site || "（未命名点位）";
  head.append(title);
  head.append(
    badge(isConfirmed(row) ? "已确认" : "仅编辑中", isConfirmed(row) ? "confirmed" : "editing"),
  );
  if (row.handover?.handoverId) {
    const status = row.handover.status;
    head.append(
      badge(
        HANDOVER_STATUS_LABELS[status] || status,
        `handover ${status}`,
      ),
    );
  }
  el.append(head);

  const text = document.createElement("p");
  text.className = "obs-note";
  text.textContent = row.note;
  el.append(text);

  const meta = document.createElement("div");
  meta.className = "obs-meta";
  const idLine = document.createElement("span");
  idLine.innerHTML = "";
  idLine.append("观察编号：");
  const idCode = document.createElement("code");
  idCode.textContent = row.id;
  idLine.append(idCode);
  const timeLine = document.createElement("span");
  timeLine.textContent = `${formatTime(row.created)} · ${coordinates(row.point)}`;
  meta.append(idLine, timeLine);
  el.append(meta);

  if (row.confirmation) {
    const stub = document.createElement("div");
    stub.className = "confirm-stub";
    stub.setAttribute("data-testid", `confirm-stub-${row.id}`);
    const stubTitle = document.createElement("span");
    stubTitle.className = "stub-title";
    stubTitle.textContent = "观察确认联";
    const confirmCode = document.createElement("code");
    confirmCode.textContent = row.confirmation.confirmId;
    stub.append(stubTitle, document.createTextNode(" 编号 "), confirmCode);
    appendLine(stub, "span", `确认时间 ${formatTime(row.confirmation.confirmedAt)}`);
    appendLine(stub, "span", `来源时间 ${formatTime(row.confirmation.sourceTime)}`);
    el.append(stub);
  }

  if (row.handover?.handoverId) {
    const box = document.createElement("div");
    box.className = "handover-box";
    box.setAttribute("data-testid", `handover-box-${row.id}`);
    const top = document.createElement("div");
    top.className = "handover-top";
    top.append("交班标识（接收号）：");
    const hidCode = document.createElement("code");
    hidCode.textContent = row.handover.handoverId;
    top.append(hidCode);
    box.append(top);
    appendLine(
      box,
      "div",
      `来源时间 ${formatTime(row.handover.sourceTime)} · 更新 ${formatTime(row.handover.updatedAt)}`,
      "handover-time",
    );
    if (row.handover.receipt) {
      appendLine(
        box,
        "div",
        `巡检回执：${formatTime(row.handover.receipt.receivedAt)}（${row.handover.receipt.via || "已接材料"}）`,
        "receipt-line",
      );
    }
    el.append(box);
  }

  const detail = document.createElement("details");
  detail.className = "obs-detail";
  const summary = document.createElement("summary");
  summary.textContent = "确认核对明细 / 重新打开同一笔观察";
  detail.append(summary);
  const checks = document.createElement("ul");
  checks.className = "check-list";
  for (const check of confirmationChecks(row)) {
    const li = document.createElement("li");
    li.className = check.ok ? "check-ok" : "check-bad";
    li.textContent = `${check.ok ? "✓" : "✗"} ${check.label}`;
    checks.append(li);
  }
  detail.append(checks);
  if (Array.isArray(row.handover?.events) && row.handover.events.length) {
    const log = document.createElement("ul");
    log.className = "event-list";
    for (const event of row.handover.events.slice(-6)) {
      const li = document.createElement("li");
      li.textContent = `${formatTime(event.at)} ${event.detail || event.type}`;
      log.append(li);
    }
    detail.append(log);
  }
  el.append(detail);

  const actions = document.createElement("div");
  actions.className = "controls row-actions";
  const id = row.id;
  if (!isConfirmed(row)) {
    actions.append(makeButton("确认观察", "confirm", id, `confirm-${id}`, "primary"));
  } else if (!row.handover?.handoverId) {
    actions.append(makeButton("发起交班", "start", id, `handover-${id}`, "primary"));
  } else {
    const status = row.handover.status;
    if (
      status === HANDOVER_STATUS.OPEN ||
      status === HANDOVER_STATUS.EXPORTED ||
      status === HANDOVER_STATUS.INTERRUPTED
    ) {
      actions.append(makeButton("导出完整交班材料", "export-handover", id, `export-handover-${id}`));
      actions.append(makeButton("本机续交完整材料", "deliver", id, `deliver-${id}`, "primary"));
      actions.append(makeButton("原号等待恢复", "wait", id, `wait-${id}`));
    } else if (status === HANDOVER_STATUS.AWAITING) {
      actions.append(makeButton("恢复验证并补发", "recover", id, `recover-${id}`, "primary"));
      actions.append(makeButton("导出完整交班材料", "export-handover", id, `export-handover-${id}`));
      actions.append(makeButton("继续原号等待", "wait", id, `wait-${id}`));
    } else if (status === HANDOVER_STATUS.SUPERSEDED) {
      actions.append(makeButton("重新发起交班", "start", id, `handover-${id}`, "primary"));
    } else {
      const link = document.createElement("a");
      link.className = "button-link primary";
      link.href = "/patrol";
      link.setAttribute("data-testid", `view-patrol-${id}`);
      link.textContent = "在巡检查看已接材料";
      actions.append(link);
    }
    actions.append(makeButton("重新打开观察", "reopen", id, `reopen-${id}`));
  }
  if (!isConfirmed(row)) {
    actions.append(makeButton("重新打开观察", "reopen", id, `reopen-${id}`));
  }
  el.append(actions);
}

async function refresh() {
  list(
    await records(),
    renderObservation,
    "本机尚无观察记录。",
  );
}

/* ----------------------- 恢复区 / 巡检接收区 ----------------------- */

function renderRecovery(pending) {
  const section = $("recovery-section");
  if (!pending.length) {
    section.hidden = true;
    return;
  }
  section.hidden = false;
  list(
    pending,
    (el, row) => {
      el.dataset.obsId = row.id;
      const title = document.createElement("strong");
      title.textContent = `${row.site || "（未命名点位）"} · ${row.handover.handoverId}`;
      const state = document.createElement("p");
      state.className = "recovery-state";
      state.textContent = HANDOVER_STATUS_LABELS[row.handover.status] || row.handover.status;
      const actions = document.createElement("div");
      actions.className = "controls";
      actions.append(makeButton("打开该笔（原号）", "reopen", row.id, `recovery-open-${row.id}`, "primary"));
      el.append(title, state, actions);
    },
    "暂无未完成交班。",
    $("recovery-items"),
  );
}

function renderReceived() {
  const items = readReceivedPatrol();
  list(
    items,
    (el, item) => {
      const title = document.createElement("strong");
      title.textContent = `${item["点位编号"] || "—"} · ${item.deskHandoverId || ""}`;
      const text = document.createElement("p");
      text.textContent = item["装备状态"] || "";
      const meta = document.createElement("small");
      meta.textContent = `${item["检查日期"] || ""} · ${item.status || ""} · ${item["备注"] || ""}`;
      el.append(title, text, meta);
    },
    "巡检侧暂无已接交班材料。",
    $("received-items"),
  );
}

async function resumeOnForeground({ announce = false } = {}) {
  const all = await records();
  const { rows, changes } = reconcileHandovers(all);
  for (const changed of changes) {
    // 对账发现的重复标识作废需要落盘。
    // eslint-disable-next-line no-await-in-loop
    await store(changed);
  }
  const pending = unfinishedHandovers(rows);
  $("recovery-summary").textContent = pending.length
    ? `已在原接收号下恢复 ${pending.length} 笔未完交班（同一份确认只有一笔有效，号码不变）：${pending
        .map((row) => `${row.site || "未命名点位"} ${row.handover.handoverId}`)
        .join("；")}`
    : "";
  renderRecovery(pending);
  for (const row of pending) {
    markHandoverResumed(row);
    // 恢复时间戳/事件随日志落盘，便于现场追溯。
    // eslint-disable-next-line no-await-in-loop
    await store(row);
  }
  if (announce && pending.length) {
    notify(`返回前台：已在原号下恢复 ${pending.length} 笔未完成交班`);
  }
  return pending;
}

/* ----------------------- 动作处理（统一走确认口径） ----------------------- */

function downloadJson(filename, data) {
  const url = URL.createObjectURL(
    new Blob([JSON.stringify(data, null, 2)], { type: "application/json" }),
  );
  const a = document.createElement("a");
  a.href = url;
  a.download = filename;
  document.body.appendChild(a);
  a.click();
  a.remove();
  setTimeout(() => URL.revokeObjectURL(url), 5000);
}

function reopenObservation(id) {
  const article = document.querySelector(`#items article[data-obs-id="${CSS.escape(id)}"]`);
  if (!article) {
    notify("该观察不在当前本机日志列表中", true);
    return;
  }
  const details = article.querySelector("details.obs-detail");
  if (details) details.open = true;
  article.classList.remove("highlight");
  void article.offsetWidth;
  article.classList.add("highlight");
  article.scrollIntoView({ behavior: "smooth", block: "center" });
  const code = article.querySelector(".confirm-stub code")?.textContent;
  notify(code ? `已凭确认联 ${code} 重新打开同一笔观察` : "已重新打开这笔本机观察");
}

async function completeDelivery(row, via) {
  const result = deliverHandover(row, { via });
  const patrolRow = publishPatrolReceipt(row, result.handover);
  result.handover.receipt.patrolId = patrolRow.id;
  claimHandoverId(result.handover.confirmId, result.handover.handoverId, {
    observationId: row.id,
    at: new Date().toISOString(),
  });
  await store(row);
  await refresh();
  renderReceived();
  await resumeOnForeground();
  notify(
    `${via === "recovery" ? "导出入口恢复验证通过，已凭原接收号补发" : "已在本机直接续交完整材料"}：接收号 ${result.handover.handoverId}，巡检查看已接材料`,
  );
}

let dynamicBusy = false;
document.addEventListener("click", async (event) => {
  const button = event.target.closest?.("button[data-action]");
  if (!button) return;
  event.preventDefault();
  if (dynamicBusy) return;
  dynamicBusy = true;
  button.setAttribute("aria-busy", "true");
  try {
    const all = await records();
    const row = all.find((item) => item.id === button.dataset.id);
    if (!row) throw new Error("本机日志中找不到这笔观察记录");
    switch (button.dataset.action) {
      case "confirm": {
        const confirmation = createConfirmation(row);
        row.stage = STAGE.CONFIRMED;
        row.confirmation = confirmation;
        await store(row);
        await refresh();
        await resumeOnForeground();
        notify(`观察已确认，确认联编号 ${confirmation.confirmId}，可发起交班`);
        break;
      }
      case "start": {
        const { handover, created } = ensureHandover(row);
        claimHandoverId(handover.confirmId, handover.handoverId, { observationId: row.id });
        await store(row);
        await refresh();
        await resumeOnForeground();
        notify(
          created
            ? `已发起交班，交班标识（接收号）${handover.handoverId}`
            : `同一份确认沿用原接收号 ${handover.handoverId}，仅一笔有效`,
        );
        break;
      }
      case "export-handover": {
        ensureHandover(row);
        const pkg = buildHandoverPackage(row);
        const inspection = inspectHandoverMaterial(pkg);
        if (!inspection.ok) throw new Error(inspection.reasons.join("；"));
        recordHandoverExport(row);
        await store(row);
        downloadJson(`handover-${row.handover.handoverId}.json`, pkg);
        await refresh();
        await resumeOnForeground();
        notify(`完整交班材料已导出（接收号 ${row.handover.handoverId}），含来源时间与确认联`);
        break;
      }
      case "deliver": {
        await completeDelivery(row, "direct");
        break;
      }
      case "wait": {
        holdHandoverForRecovery(row);
        claimHandoverId(row.confirmation.confirmId, row.handover.handoverId, {
          observationId: row.id,
        });
        await store(row);
        await refresh();
        await resumeOnForeground();
        notify(`已保留原接收号 ${row.handover.handoverId}，等待导出入口恢复后验证补发`);
        break;
      }
      case "recover": {
        ensureHandover(row);
        const pkg = buildHandoverPackage(row);
        const inspection = inspectHandoverMaterial(pkg);
        if (!inspection.ok) {
          holdHandoverForRecovery(row, "恢复核对未通过，继续在原号下等待");
          await store(row);
          await refresh();
          await resumeOnForeground();
          throw new Error(`恢复核对未通过：${inspection.reasons.join("；")}`);
        }
        await completeDelivery(row, "recovery");
        break;
      }
      case "reopen": {
        reopenObservation(row.id);
        break;
      }
      default:
        throw new Error(`不支持的操作：${button.dataset.action}`);
    }
  } catch (err) {
    notify(err.message || "操作失败", true);
  } finally {
    dynamicBusy = false;
    button.removeAttribute("aria-busy");
  }
});

/* ----------------------- 原有保存 / 导出入口（行为不变） ----------------------- */

action($("form"), "submit", async () => {
  saveDraft();
  if (!draft.site.trim() || !draft.note.trim())
    throw new Error("请填写点位和笔记");
  const row = normalizeObservation({ ...draft, created: new Date().toISOString() });
  await store(row);
  draft = { id: crypto.randomUUID(), point: null };
  $("form").reset();
  $("location").textContent = coordinates(null);
  saveDraft();
  await refresh();
  await resumeOnForeground();
  notify("已保存在这台设备");
});

action($("export"), "click", async () => {
  const all = await records();
  const url = URL.createObjectURL(
    new Blob([JSON.stringify(all, null, 2)], {
      type: "application/json",
    }),
  );
  const a = document.createElement("a");
  a.href = url;
  a.download = "field-notebook.json";
  document.body.appendChild(a);
  a.click();
  a.remove();
  setTimeout(() => URL.revokeObjectURL(url), 5000);
  notify(`已导出本机日志 ${all.length} 条，字段与旧版导出一致`);
});

action($("resume-check"), "click", async () => {
  const pending = await resumeOnForeground({ announce: true });
  renderReceived();
  if (!pending.length) notify("没有需要恢复的未完成交班");
});

/* ----------------------- 返回前台 / 页面恢复：原号续办 ----------------------- */

document.addEventListener("visibilitychange", () => {
  if (document.visibilityState === "visible") {
    resumeOnForeground({ announce: true }).catch((err) => notify(err.message, true));
  }
});
window.addEventListener("pageshow", () => {
  resumeOnForeground().catch((err) => notify(err.message, true));
});
window.addEventListener("online", () => {
  resumeOnForeground({ announce: true }).catch((err) => notify(err.message, true));
});

/* ----------------------- 启动 ----------------------- */

async function boot() {
  await refresh();
  renderReceived();
  await resumeOnForeground();
  // 支持从导出日志/确认联链接带参打开同一笔观察：?confirm=QR-... 或 ?obs=<id>
  const params = new URLSearchParams(new URL(window.location.href).search);
  const focusKey = params.get("confirm") || params.get("obs");
  if (focusKey) {
    const all = await records();
    const target = findObservationByConfirm(all, focusKey);
    if (target) reopenObservation(target.id);
  }
}

boot().catch((e) => notify(e.message, true));
if ("serviceWorker" in navigator)
  navigator.serviceWorker
    .register("./sw.js")
    .catch(() => notify("离线启动未就绪，请联网重开一次", true));
