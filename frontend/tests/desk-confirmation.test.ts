/**
 * 移动工作台观察确认 / 交班共享口径测试。
 * 直接测试 public/desk/confirmation.js 的纯领域逻辑，
 * 本机日志确认与交班导出必须共用这一份规则。
 */
import { describe, expect, it } from 'vitest'
import {
  STAGE,
  HANDOVER_STATUS,
  normalizeObservation,
  createConfirmation,
  isConfirmed,
  confirmationChecks,
  assertConfirmed,
  originalFields,
  serializeOriginalLog,
  ensureHandover,
  holdHandoverForRecovery,
  buildHandoverPackage,
  inspectHandoverMaterial,
  deliverHandover,
  unfinishedHandovers,
  reconcileHandovers,
  activeHandoverForConfirm,
  buildPatrolReceiptRow,
  findObservationByConfirm,
} from '../public/desk/confirmation.js'

const SOURCE_TIME = '2026-12-08T01:23:45.000Z'

function oldObservation(overrides: Record<string, unknown> = {}) {
  // 旧版本机日志行：只有编号、点位、笔记、坐标、时间。
  return {
    id: '11111111-2222-3333-4444-555555555555',
    site: '南坡二号样点',
    note: '水位较昨日上涨约 20 厘米，沙袋完好。',
    point: { lat: 24.12345, lon: 113.54321, accuracy: 12 },
    created: SOURCE_TIME,
    ...overrides,
  }
}

function confirmedRow() {
  const row = normalizeObservation(oldObservation())
  row.confirmation = createConfirmation(row, {
    now: '2026-12-08T02:00:00.000Z',
    confirmId: 'QR-20261208-AAAAAA',
  })
  row.stage = STAGE.CONFIRMED
  return row
}

describe('旧版观察回读', () => {
  it('旧字段（编号/时间/点位）原样保留并归为仅编辑中', () => {
    const row = normalizeObservation(oldObservation())
    expect(row.id).toBe('11111111-2222-3333-4444-555555555555')
    expect(row.site).toBe('南坡二号样点')
    expect(row.created).toBe(SOURCE_TIME)
    expect(row.point.lat).toBeCloseTo(24.12345, 5)
    expect(row.stage).toBe(STAGE.EDITING)
    expect(row.confirmation).toBeNull()
    expect(isConfirmed(row)).toBe(false)
  })

  it('缺少坐标的旧记录仍可回读，点位名称不受影响', () => {
    const row = normalizeObservation(oldObservation({ point: null }))
    expect(row.point).toBeNull()
    expect(confirmationChecks(row).some((c) => c.key === 'site' && c.ok)).toBe(true)
  })
})

describe('统一确认口径', () => {
  it('字段齐全的观察可以出具确认联，来源时间取观察原时间', () => {
    const row = normalizeObservation(oldObservation())
    const confirmation = createConfirmation(row, {
      now: '2026-12-08T02:00:00.000Z',
      confirmId: 'QR-20261208-BBBBBB',
    })
    expect(confirmation.observationId).toBe(row.id)
    expect(confirmation.sourceTime).toBe(SOURCE_TIME)
    expect(confirmation.confirmedAt).toBe('2026-12-08T02:00:00.000Z')
    row.confirmation = confirmation
    row.stage = STAGE.CONFIRMED
    expect(isConfirmed(row)).toBe(true)
    expect(assertConfirmed(row).confirmId).toBe('QR-20261208-BBBBBB')
  })

  it('缺点位或笔记时确认被同一口径拒绝', () => {
    const noSite = normalizeObservation(oldObservation({ site: '  ' }))
    expect(() => createConfirmation(noSite)).toThrow(/点位/)
    const noNote = normalizeObservation(oldObservation({ note: '' }))
    expect(() => createConfirmation(noNote)).toThrow(/观察笔记/)
  })

  it('确认联来源时间与观察时间不一致时不算已确认', () => {
    const row = confirmedRow()
    row.confirmation.sourceTime = '2026-12-07T00:00:00.000Z'
    expect(isConfirmed(row)).toBe(false)
    const problems = confirmationChecks(row).filter((c) => !c.ok).map((c) => c.label)
    expect(problems).toContain('来源时间等于观察时间')
    expect(() => assertConfirmed(row)).toThrow(/来源时间/)
  })

  it('仅编辑中的观察不能发起交班', () => {
    const row = normalizeObservation(oldObservation())
    expect(() => ensureHandover(row)).toThrow(/观察确认核对未通过/)
  })
})

describe('交班标识唯一性与原号恢复', () => {
  it('同一份确认重复发起始终复用同一交班标识', () => {
    const row = confirmedRow()
    const first = ensureHandover(row, { now: '2026-12-08T02:05:00.000Z', handoverId: 'JB-20261208-CCCCCC' })
    expect(first.created).toBe(true)
    const second = ensureHandover(row, { now: '2026-12-08T02:10:00.000Z' })
    expect(second.created).toBe(false)
    expect(second.handover.handoverId).toBe('JB-20261208-CCCCCC')
    expect(row.handover.handoverId).toBe('JB-20261208-CCCCCC')
  })

  it('原号等待恢复后状态为 awaiting，号码不变', () => {
    const row = confirmedRow()
    ensureHandover(row, { handoverId: 'JB-20261208-DDDDDD' })
    holdHandoverForRecovery(row, undefined, { now: '2026-12-08T02:20:00.000Z' })
    expect(row.handover.status).toBe(HANDOVER_STATUS.AWAITING)
    expect(row.handover.handoverId).toBe('JB-20261208-DDDDDD')
    const pending = unfinishedHandovers([row])
    expect(pending).toHaveLength(1)
    expect(pending[0].handover.handoverId).toBe('JB-20261208-DDDDDD')
  })

  it('对账时同一确认的多笔交班只保留最新一笔有效', () => {
    const keeper = confirmedRow()
    ensureHandover(keeper, { handoverId: 'JB-KEEP-000001', now: '2026-12-08T02:00:00.000Z' })
    const duplicate = confirmedRow()
    duplicate.confirmation = { ...duplicate.confirmation, confirmId: keeper.confirmation.confirmId }
    ensureHandover(duplicate, { handoverId: 'JB-DUP-000002', now: '2026-12-08T03:00:00.000Z' })
    // 让 keeper 成为更新的一笔
    keeper.handover.createdAt = '2026-12-08T04:00:00.000Z'
    const { rows, changes } = reconcileHandovers([keeper, duplicate])
    expect(changes).toHaveLength(1)
    expect(changes[0].handover.status).toBe(HANDOVER_STATUS.SUPERSEDED)
    expect(activeHandoverForConfirm(rows, keeper.confirmation.confirmId).handoverId).toBe('JB-KEEP-000001')
  })
})

describe('完整交班材料与旧日志文件的区分', () => {
  it('完整信封包含来源时间、确认联、交班标识与原字段观察', () => {
    const row = confirmedRow()
    ensureHandover(row, { handoverId: 'JB-20261208-EEEEEE' })
    const pkg = buildHandoverPackage(row)
    expect(pkg.kind).toBe('complete-handover')
    expect(pkg.sourceTime).toBe(SOURCE_TIME)
    expect(pkg.handoverId).toBe('JB-20261208-EEEEEE')
    expect(pkg.confirmation.confirmId).toBe('QR-20261208-AAAAAA')
    expect(pkg.observation).toEqual(originalFields(oldObservation()))
    expect(inspectHandoverMaterial(pkg).ok).toBe(true)
  })

  it('旧版导出的观察数组不能冒充完整交班', () => {
    const oldExport = [oldObservation(), oldObservation({ id: '22222222-2222-3333-4444-666666666666', site: '东湖排涝站' })]
    const result = inspectHandoverMaterial(oldExport)
    expect(result.ok).toBe(false)
    expect(result.reasons.join(' ')).toContain('不能冒充完整交班')
  })

  it('缺少来源时间的信封被拦截', () => {
    const row = confirmedRow()
    ensureHandover(row, { handoverId: 'JB-20261208-FFFFFF' })
    const pkg = buildHandoverPackage(row)
    delete pkg.sourceTime
    const result = inspectHandoverMaterial(pkg)
    expect(result.ok).toBe(false)
    expect(result.reasons).toContain('缺少来源时间')
  })

  it('确认联被抽掉的材料被拦截', () => {
    const row = confirmedRow()
    ensureHandover(row, { handoverId: 'JB-20261208-111111' })
    const pkg = buildHandoverPackage(row)
    delete pkg.confirmation
    expect(inspectHandoverMaterial(pkg).ok).toBe(false)
  })

  it('两种交付路径都按原字段出具日志', () => {
    const rowDirect = confirmedRow()
    ensureHandover(rowDirect, { handoverId: 'JB-DIRECT-0001' })
    const direct = deliverHandover(rowDirect, { via: 'direct', now: '2026-12-08T05:00:00.000Z' })
    expect(direct.handover.status).toBe(HANDOVER_STATUS.RECEIVED)
    expect(direct.package.observation.id).toBe(rowDirect.id)

    const rowRecovery = confirmedRow()
    ensureHandover(rowRecovery, { handoverId: 'JB-RECOVER-001' })
    holdHandoverForRecovery(rowRecovery)
    const recovered = deliverHandover(rowRecovery, { via: 'recovery', now: '2026-12-08T06:00:00.000Z' })
    expect(recovered.handover.status).toBe(HANDOVER_STATUS.RECEIVED)
    expect(recovered.handover.receipt.via).toContain('原号恢复')

    const logText = serializeOriginalLog([rowDirect, rowRecovery])
    const parsed = JSON.parse(logText)
    expect(Array.isArray(parsed)).toBe(true)
    expect(Object.keys(parsed[0]).sort()).toEqual(['created', 'id', 'note', 'point', 'site'])
  })
})

describe('巡检接收行与确认联重开', () => {
  it('巡检行沿用 patrol 字段并携带交班溯源信息', () => {
    const row = confirmedRow()
    ensureHandover(row, { handoverId: 'JB-20261208-222222' })
    const patrolRow = buildPatrolReceiptRow(row, row.handover, { id: 900001 })
    expect(patrolRow.status).toBe('待确认')
    expect(patrolRow['点位编号']).toBe('南坡二号样点')
    expect(patrolRow['检查日期']).toBe('2026-12-08')
    expect(patrolRow['备注']).toContain('JB-20261208-222222')
    expect(patrolRow['备注']).toContain('QR-20261208-AAAAAA')
    expect(patrolRow.deskHandoverId).toBe('JB-20261208-222222')
  })

  it('凭确认联可以在日志集合里重新打开同一笔观察', () => {
    const a = confirmedRow()
    const b = normalizeObservation(oldObservation({ id: '33333333-3333-4333-8333-777777777777' }))
    const reopened = findObservationByConfirm([a, b], 'QR-20261208-AAAAAA')
    expect(reopened?.id).toBe(a.id)
    expect(findObservationByConfirm([a, b], a.id)?.id).toBe(a.id)
  })
})
