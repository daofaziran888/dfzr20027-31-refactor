/**
 * 移动工作台与主工作台（Vue 巡检记录）之间的本机交接桥。
 *
 * 两个页面同源（都由 frontend dev/preview 服务在 / 下提供），共享 localStorage：
 *  - `field-notebook:received-patrol`：已交付的完整交班材料，按 patrol 模块
 *    的 EntryRow 形状存放，src/data/local-store.ts 会把它们合并进「巡检记录」，
 *    于是另一个页面可以马上拿这条已确认材料发巡检复查，并在巡检查看已接材料。
 *  - `field-notebook:handover-index`：confirmId -> 唯一有效交班标识 的索引，
 *    保证同一份确认的交班标识只有一笔有效、返回前台时能在原号下恢复。
 *
 * 本模块只做 localStorage 读写与幂等合并；业务口径全部来自 confirmation.js。
 */

import { buildPatrolReceiptRow } from './confirmation.js'

export const RECEIVED_PATROL_KEY = 'field-notebook:received-patrol'
export const HANDOVER_INDEX_KEY = 'field-notebook:handover-index'

function storage() {
  try {
    return globalThis.localStorage || null
  } catch {
    return null
  }
}

function readJson(key, fallback) {
  const ls = storage()
  if (!ls) return fallback
  try {
    const raw = ls.getItem(key)
    if (!raw) return fallback
    return JSON.parse(raw)
  } catch {
    return fallback
  }
}

function writeJson(key, value) {
  const ls = storage()
  if (!ls) return false
  ls.setItem(key, JSON.stringify(value))
  return true
}

/* ------------------------- 巡检已接材料 ------------------------- */

/** 读取移动工作台交付给巡检的材料行（EntryRow 形状）。 */
export function readReceivedPatrol() {
  const value = readJson(RECEIVED_PATROL_KEY, [])
  return Array.isArray(value) ? value : []
}

/**
 * 把一笔已完成交付的交班写入巡检接收通道。
 * 同一 handoverId 幂等更新，不会产生重复材料；返回写入的 patrol 行。
 */
export function publishPatrolReceipt(row, handover) {
  const items = readReceivedPatrol()
  const existingIndex = items.findIndex((item) => item?.deskHandoverId === handover.handoverId)
  const maxId = items.reduce((max, item) => Math.max(max, Number(item?.id) || 0), 900000)
  const patrolRow = buildPatrolReceiptRow(row, handover, {
    id: existingIndex >= 0 ? items[existingIndex].id : maxId + 1,
  })
  if (existingIndex >= 0) {
    items[existingIndex] = { ...items[existingIndex], ...patrolRow }
  } else {
    items.push(patrolRow)
  }
  writeJson(RECEIVED_PATROL_KEY, items)
  return patrolRow
}

/** 巡检侧动作（如提交巡检日志）后回写状态，供移动工作台展示最新接收状态。 */
export function markPatrolReceiptStatus(handoverId, status) {
  const items = readReceivedPatrol()
  const item = items.find((entry) => entry?.deskHandoverId === handoverId)
  if (!item) return null
  item.status = status
  writeJson(RECEIVED_PATROL_KEY, items)
  return item
}

/* --------------------- 交班标识唯一性索引 --------------------- */

export function readHandoverIndex() {
  const value = readJson(HANDOVER_INDEX_KEY, {})
  return value && typeof value === 'object' && !Array.isArray(value) ? value : {}
}

/**
 * 登记一份确认对应的交班标识。若该确认已有原号，始终返回原号
 * （保原接收号恢复 / 重复点击都不会换号）。
 */
export function claimHandoverId(confirmId, preferredHandoverId, meta = {}) {
  const index = readHandoverIndex()
  const existing = index[confirmId]
  if (existing && existing.handoverId) {
    return { ...existing, reused: true }
  }
  const claim = {
    handoverId: preferredHandoverId,
    observationId: meta.observationId || '',
    createdAt: meta.at || new Date().toISOString(),
    updatedAt: meta.at || new Date().toISOString(),
  }
  index[confirmId] = claim
  writeJson(HANDOVER_INDEX_KEY, index)
  return { ...claim, reused: false }
}

export function lookupHandoverId(confirmId) {
  const claim = readHandoverIndex()[confirmId]
  return claim?.handoverId || null
}

/** 清理测试/重置用：清空移动工作台的跨页桥接数据（不动 IndexedDB 观察日志）。 */
export function clearDeskBridge() {
  const ls = storage()
  if (!ls) return
  ls.removeItem(RECEIVED_PATROL_KEY)
  ls.removeItem(HANDOVER_INDEX_KEY)
}
