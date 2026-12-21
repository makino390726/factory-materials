import type { SupabaseClient } from '@supabase/supabase-js'
import { getFiscalYearDateRange } from '@/lib/fiscal-year'
import { fetchLineAccumulations } from '@/lib/line-work-accumulation'
import { parseAllocationModels } from '@/lib/part-commonality'
import { canonicalScheduleModel } from '@/lib/schedule-model-alias'

export type ScheduleModelQuantity = {
  model: string
  quantity: number
}

export function scheduleModelKey(model: string) {
  return canonicalScheduleModel(String(model || ''))
    .trim()
    .toUpperCase()
    .replace(/\s+/g, '')
}

/**
 * 部品のライン作業時間を、使う機種の製造台数×1台あたり使用数で割り、
 * 機種1台あたりの分数にする。
 */
export function lineMinutesPerFinishedUnit(input: {
  partMinutes: number
  users: Array<{ modelKey: string; bomQty: number }>
  weights: Map<string, number>
}) {
  const perModel = new Map<string, number>()
  if (input.partMinutes <= 0) return perModel
  let denominator = 0
  const shares: Array<{ modelKey: string; bomQty: number; weight: number }> = []
  for (const user of input.users) {
    const weight = input.weights.get(user.modelKey) || 0
    if (weight <= 0 || user.bomQty <= 0) continue
    denominator += user.bomQty * weight
    shares.push({ modelKey: user.modelKey, bomQty: user.bomQty, weight })
  }
  if (denominator <= 0) return perModel
  for (const share of shares) {
    const perUnit = (input.partMinutes * share.bomQty) / denominator
    perModel.set(share.modelKey, (perModel.get(share.modelKey) || 0) + perUnit)
  }
  return perModel
}

function addMinutes(target: Map<string, number>, source: Map<string, number>) {
  for (const [key, minutes] of source) {
    if (minutes <= 0) continue
    target.set(key, (target.get(key) || 0) + minutes)
  }
}

/** 9/1以降（当年度）のライン作業を、機種1台あたりの工数進捗（分）にする */
export async function loadLineWorkMinutesPerUnit(
  supabase: SupabaseClient,
  fiscalYear: number,
  lots: ScheduleModelQuantity[]
): Promise<Map<string, number>> {
  const perUnit = new Map<string, number>()
  const accumulations = await fetchLineAccumulations(supabase, fiscalYear)
  if (accumulations.size === 0) return perUnit

  const { data: lines, error: lineError } = await supabase
    .from('lines')
    .select('id, line_code')
  if (lineError) throw lineError

  const lineIds = (lines || [])
    .map((line) => String(line.id || ''))
    .filter((id) => (accumulations.get(id)?.duration_minutes || 0) > 0)
  if (lineIds.length === 0) return perUnit

  const { data: assignments, error: assignmentError } = await supabase
    .from('line_part_assignments')
    .select('line_id, part_key, ratio, allocation_models')
    .in('line_id', lineIds)
  if (assignmentError) throw assignmentError

  const minutesByPart = new Map<string, { minutes: number; models: Set<string> | null }>()
  for (const assignment of assignments || []) {
    const lineId = String(assignment.line_id || '')
    const partKey = String(assignment.part_key || '').trim()
    const duration = accumulations.get(lineId)?.duration_minutes || 0
    if (!partKey || duration <= 0) continue
    const ratio = Math.max(0, Math.min(100, Number(assignment.ratio ?? 100)))
    const minutes = (duration * ratio) / 100
    if (minutes <= 0) continue
    const current = minutesByPart.get(partKey) || {
      minutes: 0,
      models: new Set<string>(),
    }
    current.minutes += minutes
    const allowed = parseAllocationModels(assignment.allocation_models)
    if (!allowed) {
      current.models = null
    } else if (current.models) {
      for (const model of allowed) current.models.add(scheduleModelKey(model))
    }
    minutesByPart.set(partKey, current)
  }
  if (minutesByPart.size === 0) return perUnit

  const weights = new Map<string, number>()
  for (const lot of lots) {
    const key = scheduleModelKey(lot.model)
    const quantity = Number(lot.quantity || 0)
    if (!key || quantity <= 0) continue
    weights.set(key, (weights.get(key) || 0) + quantity)
  }

  const { data: plans, error: planError } = await supabase
    .from('heater_manufacturing_plans')
    .select('id, fiscal_year, created_at')
    .order('created_at', { ascending: false })
  if (!planError) {
    const plan = (plans || []).find((row) => Number(row.fiscal_year) === fiscalYear)
    if (plan?.id) {
      const { data: details, error: detailError } = await supabase
        .from('heater_manufacturing_plan_details')
        .select('model, quantity')
        .eq('plan_id', plan.id)
      if (!detailError) {
        for (const detail of details || []) {
          const key = scheduleModelKey(String(detail.model || ''))
          const quantity = Number(detail.quantity || 0)
          if (!key || quantity <= 0 || weights.has(key)) continue
          weights.set(key, quantity)
        }
      }
    }
  }

  const partKeys = [...minutesByPart.keys()]
  const bomByPart = new Map<string, Array<{ modelKey: string; bomQty: number }>>()
  for (let index = 0; index < partKeys.length; index += 80) {
    const chunk = partKeys.slice(index, index + 80)
    const { data: rows, error } = await supabase
      .from('heater_bom')
      .select('model, part_key, quantity')
      .in('part_key', chunk)
    if (error) throw error
    for (const row of rows || []) {
      const partKey = String(row.part_key || '').trim()
      const modelKey = scheduleModelKey(String(row.model || ''))
      const bomQty = Number(row.quantity || 0)
      if (!partKey || !modelKey || bomQty <= 0) continue
      const list = bomByPart.get(partKey) || []
      list.push({ modelKey, bomQty })
      bomByPart.set(partKey, list)
    }
  }

  for (const [partKey, part] of minutesByPart) {
    const users = (bomByPart.get(partKey) || []).filter(
      (user) => !part.models || part.models.has(user.modelKey)
    )
    addMinutes(
      perUnit,
      lineMinutesPerFinishedUnit({
        partMinutes: part.minutes,
        users,
        weights,
      })
    )
  }

  return perUnit
}

export function fiscalYearLineWorkLabel(fiscalYear: number) {
  const { start } = getFiscalYearDateRange(fiscalYear)
  return `${start}以降のライン作業`
}
