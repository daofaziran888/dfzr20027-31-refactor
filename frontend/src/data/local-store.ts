import { SEED_ROWS } from './seed'
import type { EntryRow } from './types'

// 本地持久化：数据放在 localStorage 里，刷新、关掉再打开都还在。
const STORAGE_KEY = 'flood-control-patrol:entries'

// 移动工作台（/desk/）交付的完整交班材料通道，与本应用同源共享 localStorage。
// 桌面端 confirmation/bridge 按 patrol 字段写入这些行，巡检记录页合并后即可查看
// 已接材料并发起巡检复查。
const DESK_RECEIVED_KEY = 'field-notebook:received-patrol'

function clone<T>(value: T): T {
  return JSON.parse(JSON.stringify(value)) as T
}

function readDeskReceivedPatrol(): EntryRow[] {
  if (typeof window === 'undefined' || !window.localStorage) return []
  try {
    const raw = window.localStorage.getItem(DESK_RECEIVED_KEY)
    if (!raw) return []
    const parsed = JSON.parse(raw)
    return Array.isArray(parsed) ? (parsed as EntryRow[]) : []
  } catch {
    return []
  }
}

/**
 * 把移动工作台已接交班材料合并进巡检记录（patrol）。
 * 以 deskHandoverId 幂等去重：主存储里已存在同一交班时以主存储状态为准
 * （例如检查员已在巡检页执行过状态动作）。
 */
function mergeDeskReceived(parsed: Record<string, EntryRow[]>): Record<string, EntryRow[]> {
  const deskRows = readDeskReceivedPatrol()
  if (deskRows.length === 0) return parsed
  const patrol = [...(parsed.patrol ?? [])]
  const knownHandovers = new Set(
    patrol
      .map((row) => String((row as Record<string, unknown>).deskHandoverId ?? ''))
      .filter(Boolean),
  )
  for (const row of deskRows) {
    const handoverId = String((row as Record<string, unknown>).deskHandoverId ?? '')
    if (handoverId && knownHandovers.has(handoverId)) continue
    patrol.push(row)
    if (handoverId) knownHandovers.add(handoverId)
  }
  return { ...parsed, patrol }
}

function readStorage(): Record<string, EntryRow[]> {
  const fallback = clone(SEED_ROWS)
  if (typeof window === 'undefined' || !window.localStorage) {
    return fallback
  }
  const raw = window.localStorage.getItem(STORAGE_KEY)
  if (!raw) {
    window.localStorage.setItem(STORAGE_KEY, JSON.stringify(fallback))
    return mergeDeskReceived(fallback)
  }
  try {
    const parsed = JSON.parse(raw) as Record<string, EntryRow[]>
    return { ...fallback, ...mergeDeskReceived(parsed) }
  } catch {
    window.localStorage.setItem(STORAGE_KEY, JSON.stringify(fallback))
    return mergeDeskReceived(fallback)
  }
}

let cache: Record<string, EntryRow[]> | null = null

export function allRows(): Record<string, EntryRow[]> {
  if (cache === null) {
    cache = readStorage()
  }
  return cache
}

export function listRows(key: string): EntryRow[] {
  return allRows()[key] ?? []
}

export function saveRows(key: string, rows: EntryRow[]): void {
  const next = { ...allRows(), [key]: rows }
  cache = next
  if (typeof window !== 'undefined' && window.localStorage) {
    window.localStorage.setItem(STORAGE_KEY, JSON.stringify(next))
  }
}

export function resetRows(key: string): EntryRow[] {
  const rows = clone(SEED_ROWS[key] ?? [])
  saveRows(key, rows)
  return rows
}

export function storageKey(): string {
  return STORAGE_KEY
}
