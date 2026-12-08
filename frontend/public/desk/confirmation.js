/**
 * 移动工作台 —— 观察确认与交班的唯一口径（纯领域逻辑，不依赖 DOM / IndexedDB）。
 *
 * 本机日志写入后的「观察确认」与交班导出前的「完整材料核对」都必须走这里的
 * 同一份核对规则（confirmationChecks / inspectHandoverMaterial），
 * 避免两处各写一套校验导致口径漂移。
 *
 * 数据约定（向后兼容旧版本机日志）：
 *   观察行原始字段保持不变：id（观察编号）、site（点位）、note（观察笔记）、
 *   point（经纬度点位，可为 null）、created（观察时间，即来源时间 sourceTime）。
 *   新版在同一行上追加 stage / confirmation（确认联）/ handover（交班标识），
 *   旧版没有这些字段的记录按「仅编辑中」回读，编号、时间、点位照常展示。
 */

export const CONFIRM_CRITERIA_VERSION = 'field-notebook-confirm/1'
export const HANDOVER_FORMAT = 'flood-control/complete-handover/v1'

/** 观察行必须长期保留的原始字段（导出日志 / 出具日志 / 巡检接收都按这些字段）。 */
export const OBSERVATION_FIELDS = ['id', 'site', 'note', 'point', 'created']

/** 观察所处阶段：仅编辑中（已写本机日志但未确认）/ 已确认（持有可验确认联）。 */
export const STAGE = Object.freeze({
  EDITING: 'editing',
  CONFIRMED: 'confirmed',
})

/**
 * 交班（交接）状态机：
 *  open         交班标识（接收号）已分配，交班导出尚未完成
 *  exported     完整交班材料文件已导出，但签认/接收尚未完成（导出在签认前退出）
 *  interrupted  交班导出在收到签认之前退出，等待原号恢复
 *  awaiting      已保原接收号，等待导出入口恢复后做恢复验证
 *  delivered    已在本机直接续交 / 补发完整材料
 *  received     巡检侧已接材料并回执（终态）
 *  superseded   同一确认出现重复交班标识时，被作废的那一笔（终态）
 */
export const HANDOVER_STATUS = Object.freeze({
  OPEN: 'open',
  EXPORTED: 'exported',
  INTERRUPTED: 'interrupted',
  AWAITING: 'awaiting',
  DELIVERED: 'delivered',
  RECEIVED: 'received',
  SUPERSEDED: 'superseded',
})

/** 还没走完交付、返回前台时需要在原号下恢复的状态。 */
export const UNFINISHED_STATUSES = Object.freeze([
  HANDOVER_STATUS.OPEN,
  HANDOVER_STATUS.EXPORTED,
  HANDOVER_STATUS.INTERRUPTED,
  HANDOVER_STATUS.AWAITING,
])

export const TERMINAL_HANDOVER_STATUSES = Object.freeze([
  HANDOVER_STATUS.DELIVERED,
  HANDOVER_STATUS.RECEIVED,
  HANDOVER_STATUS.SUPERSEDED,
])

export const HANDOVER_STATUS_LABELS = Object.freeze({
  [HANDOVER_STATUS.OPEN]: '已建交班·待导出',
  [HANDOVER_STATUS.EXPORTED]: '材料已导出·待签认接收',
  [HANDOVER_STATUS.INTERRUPTED]: '签认前退出·待恢复',
  [HANDOVER_STATUS.AWAITING]: '原号等待恢复验证',
  [HANDOVER_STATUS.DELIVERED]: '已续交·待巡检接收',
  [HANDOVER_STATUS.RECEIVED]: '巡检已接材料',
  [HANDOVER_STATUS.SUPERSEDED]: '重复标识·已作废',
})

/* ------------------------------------------------------------------ */
/* 时间与编号                                                          */
/* ------------------------------------------------------------------ */

export function nowIso(clock) {
  if (typeof clock === 'function') return clock()
  if (typeof clock === 'string' && clock) return clock
  return new Date().toISOString()
}

export function isValidIsoTime(value) {
  if (typeof value !== 'string' || value.trim() === '') return false
  return Number.isFinite(Date.parse(value))
}

function randomSuffix(length = 6) {
  const alphabet = 'ABCDEFGHJKLMNPQRSTUVWXYZ23456789'
  const cryptoObj = globalThis.crypto
  if (cryptoObj && typeof cryptoObj.getRandomValues === 'function') {
    const bytes = new Uint8Array(length)
    cryptoObj.getRandomValues(bytes)
    let out = ''
    for (let i = 0; i < length; i += 1) out += alphabet[bytes[i] % alphabet.length]
    return out
  }
  let out = ''
  for (let i = 0; i < length; i += 1) {
    out += alphabet[Math.floor(Math.random() * alphabet.length)]
  }
  return out
}

function ymd(iso) {
  const d = isValidIsoTime(iso) ? new Date(iso) : new Date()
  const month = String(d.getMonth() + 1).padStart(2, '0')
  const day = String(d.getDate()).padStart(2, '0')
  return `${d.getFullYear()}${month}${day}`
}

/** 确认联编号：QR-YYYYMMDD-XXXXXX */
export function newConfirmId(at) {
  return `QR-${ymd(at)}-${randomSuffix()}`
}

/** 交班标识 / 接收号：JB-YYYYMMDD-XXXXXX（同一确认始终复用这一笔）。 */
export function newHandoverId(at) {
  return `JB-${ymd(at)}-${randomSuffix()}`
}

/* ------------------------------------------------------------------ */
/* 旧数据回读与归一化                                                   */
/* ------------------------------------------------------------------ */

/**
 * 把任意来源的观察行规整成当前结构。旧版行只有 id/site/note/point/created，
 * 归一化后视为「仅编辑中」，原始字段一个不动。
 */
export function normalizeObservation(input) {
  if (!input || typeof input !== 'object') return null
  const row = { ...input }
  if (typeof row.id !== 'string' || !row.id) {
    row.id =
      (globalThis.crypto && typeof globalThis.crypto.randomUUID === 'function'
        ? globalThis.crypto.randomUUID()
        : `obs-${Date.now()}-${randomSuffix(8)}`)
  }
  if (!('point' in row)) row.point = null
  if (typeof row.site !== 'string') row.site = row.site == null ? '' : String(row.site)
  if (typeof row.note !== 'string') row.note = row.note == null ? '' : String(row.note)
  if (!isValidIsoTime(row.created)) {
    // 旧缓存/异常数据没有时间时不伪造来源时间：保留原值（可能为空），由核对口径拦截。
    row.created = typeof row.created === 'string' ? row.created : ''
  }
  if (row.stage !== STAGE.CONFIRMED || !row.confirmation) {
    row.stage = STAGE.EDITING
    if (!row.confirmation) row.confirmation = null
  }
  if (row.confirmation && typeof row.confirmation !== 'object') row.confirmation = null
  if (row.handover && typeof row.handover !== 'object') row.handover = null
  return row
}

export function normalizeRecords(rows) {
  return (Array.isArray(rows) ? rows : []).map(normalizeObservation).filter(Boolean)
}

/* ------------------------------------------------------------------ */
/* 唯一确认口径：观察完整性 + 确认联可验性                               */
/* ------------------------------------------------------------------ */

/** 观察本身的现场核对（保存后确认前也要满足）。 */
export function observationChecks(row) {
  const r = row || {}
  return [
    {
      key: 'id',
      label: '观察编号',
      ok: typeof r.id === 'string' && r.id.trim().length > 0,
      value: r.id ?? '',
    },
    {
      key: 'site',
      label: '点位',
      ok: typeof r.site === 'string' && r.site.trim().length > 0,
      value: r.site ?? '',
    },
    {
      key: 'note',
      label: '观察笔记',
      ok: typeof r.note === 'string' && r.note.trim().length > 0,
      value: r.note ?? '',
    },
    {
      key: 'created',
      label: '观察时间',
      ok: isValidIsoTime(r.created),
      value: r.created ?? '',
    },
  ]
}

export function observationProblems(row) {
  return observationChecks(row)
    .filter((check) => !check.ok)
    .map((check) => check.label)
}

export function isObservationComplete(row) {
  return observationChecks(row).every((check) => check.ok)
}

/**
 * 确认口径的完整核对：既核对观察原字段，也核对确认联（含来源时间一致性）。
 * 本机「确认观察」动作与交班导出/补发共用本函数。
 */
export function confirmationChecks(row) {
  const r = row || {}
  const c = r.confirmation || null
  const base = observationChecks(r)
  const stub = [
    {
      key: 'confirmId',
      label: '确认联编号',
      ok: !!c && typeof c.confirmId === 'string' && c.confirmId.trim().length > 0,
      value: c?.confirmId ?? '',
    },
    {
      key: 'observationId',
      label: '确认联与观察编号一致',
      ok: !!c && c.observationId === r.id,
      value: c?.observationId ?? '',
    },
    {
      key: 'confirmedAt',
      label: '确认时间',
      ok: !!c && isValidIsoTime(c.confirmedAt),
      value: c?.confirmedAt ?? '',
    },
    {
      key: 'sourceTime',
      label: '来源时间',
      ok: !!c && isValidIsoTime(c.sourceTime),
      value: c?.sourceTime ?? '',
    },
    {
      key: 'sourceMatch',
      label: '来源时间等于观察时间',
      ok: !!c && isValidIsoTime(r.created) && c.sourceTime === r.created,
      value: c?.sourceTime ?? '',
    },
  ]
  return [...base, ...stub]
}

export function confirmationProblems(row) {
  return confirmationChecks(row)
    .filter((check) => !check.ok)
    .map((check) => check.label)
}

/** 一笔观察是否持有「可验的观察确认」。 */
export function isConfirmed(row) {
  return !!row && row.stage === STAGE.CONFIRMED && confirmationChecks(row).every((c) => c.ok)
}

/** 交班/导出入口统一调用：不通过就抛出带全部缺口的错误。 */
export function assertConfirmed(row) {
  if (!row) throw new Error('本机日志中找不到该观察')
  if (!isConfirmed(row)) {
    const problems = confirmationProblems(row)
    throw new Error(`观察确认核对未通过：${problems.length ? problems.join('、') : '缺少本机观察确认联'}`)
  }
  return row.confirmation
}

/**
 * 依据当前观察行出具确认联。来源时间固定取自观察的 created（原时间），
 * 不允许在确认环节另造一个「来源时间」。
 */
export function createConfirmation(row, options = {}) {
  const source = normalizeObservation(row)
  if (!isObservationComplete(source)) {
    throw new Error(`观察确认核对未通过：${observationProblems(source).join('、')}`)
  }
  const at = nowIso(options.now)
  return {
    confirmId: options.confirmId || newConfirmId(at),
    observationId: source.id,
    confirmedAt: at,
    sourceTime: source.created,
    criteria: CONFIRM_CRITERIA_VERSION,
    checks: observationChecks(source).map(({ key, ok }) => ({ key, ok })),
  }
}

/* ------------------------------------------------------------------ */
/* 原字段日志                                                          */
/* ------------------------------------------------------------------ */

/** 按旧版字段出具日志：只保留 id/site/note/point/created。 */
export function originalFields(row) {
  const r = normalizeObservation(row) || {}
  return {
    id: r.id,
    site: r.site,
    note: r.note,
    point: r.point ?? null,
    created: r.created,
  }
}

/** 旧版导出格式：JSON 数组，元素为原字段观察记录（不含交班信封）。 */
export function serializeOriginalLog(rows) {
  return JSON.stringify((Array.isArray(rows) ? rows : []).map(originalFields), null, 2)
}

/** 凭确认联在一组日志行里重新打开同一笔观察。 */
export function findObservationByConfirm(rows, confirmId) {
  const list = Array.isArray(rows) ? rows : []
  return (
    list.find((row) => row?.confirmation?.confirmId === confirmId) ||
    list.find((row) => row?.id === confirmId) ||
    null
  )
}

/* ------------------------------------------------------------------ */
/* 交班标识：同一份确认只有一笔有效                                     */
/* ------------------------------------------------------------------ */

export function appendHandoverEvent(handover, type, detail, at) {
  if (!handover || typeof handover !== 'object') return handover
  const time = nowIso(at)
  if (!Array.isArray(handover.events)) handover.events = []
  handover.events.push({ at: time, type, detail: detail || '' })
  handover.updatedAt = time
  return handover
}

export function setHandoverStatus(handover, status, detail, at) {
  handover.status = status
  appendHandoverEvent(handover, `status:${status}`, detail || HANDOVER_STATUS_LABELS[status] || '', at)
  return handover
}

function createHandoverShell(row, confirmation, options = {}) {
  const at = nowIso(options.now)
  const handoverId = options.handoverId || newHandoverId(at)
  const handover = {
    handoverId,
    confirmId: confirmation.confirmId,
    observationId: row.id,
    sourceTime: confirmation.sourceTime,
    status: HANDOVER_STATUS.OPEN,
    createdAt: at,
    updatedAt: at,
    resumedAt: null,
    heldAt: null,
    exportedAt: null,
    attempts: [],
    events: [],
    receipt: null,
  }
  appendHandoverEvent(handover, 'created', `交班标识（接收号）${handoverId} 已分配`, at)
  return handover
}

/**
 * 取得（或幂等创建）一笔确认对应的交班。
 * 关键不变量：row.confirmation 不变时，永远复用同一个 handoverId，
 * 不会因为重复点击 / 前台恢复 / 重新导出而产生第二笔有效交班。
 * 返回 { handover, created }。
 */
export function ensureHandover(row, options = {}) {
  const confirmation = assertConfirmed(row)
  const existing = row.handover
  if (
    existing &&
    typeof existing === 'object' &&
    existing.handoverId &&
    existing.confirmId === confirmation.confirmId &&
    existing.status !== HANDOVER_STATUS.SUPERSEDED
  ) {
    return { handover: existing, created: false }
  }
  // 历史上可能留下同确认、不同标识的重复笔：把旧笔标记作废，新笔继承原号策略由调用方/索引决定。
  if (existing && existing.handoverId && existing.confirmId === confirmation.confirmId) {
    existing.status = HANDOVER_STATUS.SUPERSEDED
    appendHandoverEvent(existing, 'superseded', '同一确认仅保留一笔有效交班')
  }
  const handover = createHandoverShell(row, confirmation, options)
  row.handover = handover
  return { handover, created: true }
}

/** 交班导出尝试：出具完整材料并记录一次导出（导出本身不等于签认接收）。 */
export function recordHandoverExport(row, options = {}) {
  const { handover } = ensureHandover(row, options)
  const at = nowIso(options.now)
  handover.exportedAt = at
  if (!Array.isArray(handover.attempts)) handover.attempts = []
  handover.attempts.push({ at, kind: 'export-complete-handover', ok: true })
  if ([HANDOVER_STATUS.OPEN, HANDOVER_STATUS.INTERRUPTED, HANDOVER_STATUS.AWAITING].includes(handover.status)) {
    setHandoverStatus(
      handover,
      HANDOVER_STATUS.EXPORTED,
      '完整交班材料已导出，等待签认与接收',
      at,
    )
  } else {
    handover.updatedAt = at
  }
  return handover
}

/** 模拟/记录「交班导出在收到签认之前退出」：保留原号，转入待恢复。 */
export function interruptHandover(row, reason, options = {}) {
  const { handover } = ensureHandover(row, options)
  setHandoverStatus(
    handover,
    HANDOVER_STATUS.INTERRUPTED,
    reason || '交班导出在收到签认之前退出',
    options.now,
  )
  return handover
}

/** 路线二：保原接收号，等待导出入口恢复验证。 */
export function holdHandoverForRecovery(row, reason, options = {}) {
  const { handover } = ensureHandover(row, options)
  const at = nowIso(options.now)
  handover.heldAt = at
  setHandoverStatus(
    handover,
    HANDOVER_STATUS.AWAITING,
    reason || '保留原接收号，等待导出入口恢复验证',
    at,
  )
  return handover
}

/** 前台返回 / 页面恢复时调用：不改状态、不换号，只标记恢复时间。 */
export function markHandoverResumed(row, options = {}) {
  const handover = row?.handover
  if (!handover || !UNFINISHED_STATUSES.includes(handover.status)) return null
  handover.resumedAt = nowIso(options.now)
  appendHandoverEvent(handover, 'resumed-foreground', `在原接收号 ${handover.handoverId} 下恢复未完交班`, handover.resumedAt)
  return handover
}

export function unfinishedHandovers(rows) {
  return normalizeRecords(rows).filter(
    (row) => row.handover && UNFINISHED_STATUSES.includes(row.handover.status),
  )
}

/**
 * 跨记录对账：同一份确认若出现多笔交班标识，只保留最新一笔有效，
 * 其余标记 superseded。返回发生变化的行，调用方负责落盘。
 */
export function reconcileHandovers(rows) {
  const list = normalizeRecords(rows)
  const byConfirm = new Map()
  for (const row of list) {
    const confirmId = row?.confirmation?.confirmId
    if (!confirmId || !row.handover?.handoverId) continue
    if (!byConfirm.has(confirmId)) byConfirm.set(confirmId, [])
    byConfirm.get(confirmId).push(row)
  }
  const changes = []
  for (const group of byConfirm.values()) {
    const active = group.filter(
      (row) => row.handover.status !== HANDOVER_STATUS.SUPERSEDED,
    )
    if (active.length <= 1) continue
    active.sort((a, b) => String(b.handover.createdAt || '').localeCompare(String(a.handover.createdAt || '')))
    const [keeper, ...duplicates] = active
    for (const dup of duplicates) {
      dup.handover.status = HANDOVER_STATUS.SUPERSEDED
      appendHandoverEvent(dup.handover, 'superseded', `同一确认的交班标识以 ${keeper.handover.handoverId} 为准`)
      changes.push(dup)
    }
  }
  return { rows: list, changes }
}

/** 取某份确认当前唯一有效的交班（没有则 null）。 */
export function activeHandoverForConfirm(rows, confirmId) {
  const candidates = normalizeRecords(rows)
    .filter((row) => row.confirmation?.confirmId === confirmId && row.handover?.handoverId)
    .sort((a, b) => String(b.handover.createdAt || '').localeCompare(String(a.handover.createdAt || '')))
  const valid = candidates.find((row) => row.handover.status !== HANDOVER_STATUS.SUPERSEDED)
  return valid?.handover || null
}

/* ------------------------------------------------------------------ */
/* 完整交班材料信封与接收核对（旧日志文件不得冒充完整交班）              */
/* ------------------------------------------------------------------ */

/** 组装完整交班材料：原字段观察 + 确认联 + 交班标识 + 来源时间。 */
export function buildHandoverPackage(row, options = {}) {
  const confirmation = assertConfirmed(row)
  const handover = row.handover
  if (!handover?.handoverId) {
    throw new Error('尚未分配交班标识（接收号），请先发起交班')
  }
  if (!isValidIsoTime(confirmation.sourceTime)) {
    throw new Error('缺少来源时间，不能出具完整交班材料')
  }
  return {
    format: HANDOVER_FORMAT,
    kind: 'complete-handover',
    handoverId: handover.handoverId,
    confirmId: confirmation.confirmId,
    sourceTime: confirmation.sourceTime,
    generatedAt: nowIso(options.now),
    observation: originalFields(row),
    confirmation: JSON.parse(JSON.stringify(confirmation)),
    handover: {
      handoverId: handover.handoverId,
      status: handover.status,
      createdAt: handover.createdAt || null,
    },
  }
}

/**
 * 接收侧核对：判断一份材料是不是「完整交班」。
 * 旧版导出的 field-notebook.json 是观察数组（只含观察），即使每行带 created，
 * 也没有信封级来源时间与确认联，必须在这里被拦下。
 */
export function inspectHandoverMaterial(payload) {
  const reasons = []
  if (Array.isArray(payload)) {
    reasons.push('文件仅含观察日志数组，缺少交班信封、来源时间与观察确认联，不能冒充完整交班')
    return { ok: false, reasons }
  }
  if (!payload || typeof payload !== 'object') {
    return { ok: false, reasons: ['材料不是有效的交班对象'] }
  }
  if (payload.kind !== 'complete-handover' && payload.format !== HANDOVER_FORMAT) {
    reasons.push('缺少完整交班材料标识（kind/format）')
  }
  if (!payload.handoverId || typeof payload.handoverId !== 'string') {
    reasons.push('缺少交班标识（接收号）')
  }
  if (!isValidIsoTime(payload.sourceTime)) {
    reasons.push('缺少来源时间')
  }
  const obs = payload.observation
  if (!obs || typeof obs !== 'object') {
    reasons.push('缺少按原字段出具的观察内容')
  } else {
    const checks = observationChecks(obs)
    for (const check of checks.filter((c) => !c.ok)) reasons.push(`观察原字段缺失：${check.label}`)
    if (isValidIsoTime(payload.sourceTime) && isValidIsoTime(obs.created) && payload.sourceTime !== obs.created) {
      reasons.push('材料来源时间与观察时间不一致')
    }
  }
  const conf = payload.confirmation
  if (!conf || typeof conf !== 'object' || !conf.confirmId) {
    reasons.push('缺少本机观察确认联')
  } else if (obs && conf.observationId !== obs.id) {
    reasons.push('确认联与观察编号不一致')
  } else if (
    conf &&
    obs &&
    conf.sourceTime &&
    obs.created &&
    conf.sourceTime !== obs.created
  ) {
    reasons.push('确认联来源时间与观察时间不一致')
  }
  return { ok: reasons.length === 0, reasons }
}

/**
 * 交付（本机续交 / 原号恢复后补发）的纯领域步骤：
 * 先按统一口径核对信封，通过后把交班推进到 received 并写回执。
 * 巡检侧落库由 bridge.js 完成；本函数不碰存储。
 */
export function deliverHandover(row, options = {}) {
  const { handover } = ensureHandover(row, options)
  const pkg = buildHandoverPackage(row, options)
  const inspection = inspectHandoverMaterial(pkg)
  if (!inspection.ok) {
    throw new Error(`完整交班核对未通过：${inspection.reasons.join('；')}`)
  }
  const at = nowIso(options.now)
  const via = options.via === 'recovery' ? '原号恢复验证后补发' : '本机直接续交'
  handover.status = HANDOVER_STATUS.RECEIVED
  handover.receipt = {
    receivedAt: at,
    channel: options.channel || 'patrol-local',
    via,
    patrolId: options.patrolId ?? null,
    materialFormat: pkg.format,
  }
  if (!Array.isArray(handover.attempts)) handover.attempts = []
  handover.attempts.push({ at, kind: 'deliver-complete-handover', via, ok: true })
  appendHandoverEvent(handover, 'delivered', `${via}完整交班材料，巡检已接材料（接收号 ${handover.handoverId}）`, at)
  return { handover, package: pkg, receipt: handover.receipt }
}

/* ------------------------------------------------------------------ */
/* 巡检记录行：把已接交班材料按 patrol 模块字段出具                      */
/* ------------------------------------------------------------------ */

function datePart(iso) {
  if (!isValidIsoTime(iso)) return ''
  return new Date(iso).toISOString().slice(0, 10)
}

/**
 * 生成写入 Vue「巡检记录」(patrol) 的 EntryRow 形状数据。
 * 业务字段沿用 patrol 模块既有字段；交班链路信息放在额外键与备注里，
 * 保证在巡检查看时能看到接收号 / 确认联 / 来源时间。
 */
export function buildPatrolReceiptRow(row, handover, options = {}) {
  const obs = originalFields(row)
  const confirmId = row.confirmation?.confirmId || ''
  const handoverId = handover?.handoverId || ''
  const sourceTime = obs.created || row.confirmation?.sourceTime || ''
  return {
    id: options.id ?? 900001,
    status: '待确认',
    pending: true,
    abnormal: false,
    点位编号: obs.site || '',
    检查日期: datePart(sourceTime),
    检查员: '移动工作台',
    装备状态: `移动现场观察：${obs.note || ''}`.slice(0, 500),
    缺损登记: '',
    现场照片: '',
    备注:
      `【移动交班已接｜接收号 ${handoverId}｜确认联 ${confirmId}｜来源时间 ${sourceTime}】` +
      `观察编号 ${obs.id}；点位 ${obs.site || ''}`,
    // 链路幂等键与溯源（EntryRow 允许额外字段）
    deskSource: 'desk-handover',
    deskObservationId: obs.id,
    deskConfirmId: confirmId,
    deskHandoverId: handoverId,
    deskSourceTime: sourceTime,
  }
}
