import { NextResponse } from 'next/server'
import { createClient } from '@supabase/supabase-js'
import { getCurrentFiscalYear, parseFiscalYearParam } from '@/lib/fiscal-year'
import { loadLineCostForPartYear } from '@/lib/line-cost-carryover'

export const runtime = 'nodejs'

const supabase = createClient(
  process.env.NEXT_PUBLIC_SUPABASE_URL!,
  process.env.SUPABASE_SERVICE_ROLE_KEY!
)

async function listCalculatedParts() {
  const ids = new Set<string>()
  const pageSize = 1000
  for (let from = 0; from < 50000; from += pageSize) {
    const { data, error } = await supabase
      .from('work_order_cost_items')
      .select('master_id')
      .eq('master_type', 'ライン原価')
      .range(from, from + pageSize - 1)
    if (error) throw error
    for (const row of data || []) {
      const id = String(row.master_id || '').trim()
      if (id) ids.add(id)
    }
    if (!data || data.length < pageSize) break
  }

  const keys = [...ids]
  const parts = new Map<string, { part_key: string; part_name: string; product_code: string }>()
  const modelsByPart = new Map<string, Set<string>>()
  for (let index = 0; index < keys.length; index += 150) {
    const chunk = keys.slice(index, index + 150)
    const { data, error } = await supabase
      .from('heater_parts_master')
      .select('part_key, part_name, product_code')
      .in('part_key', chunk)
    if (error) throw error
    for (const row of data || []) {
      parts.set(String(row.part_key), {
        part_key: String(row.part_key),
        part_name: String(row.part_name || ''),
        product_code: String(row.product_code || ''),
      })
    }
    for (let from = 0; from < 20000; from += 1000) {
      const bomResult = await supabase
        .from('heater_bom')
        .select('model, part_key')
        .in('part_key', chunk)
        .range(from, from + 999)
      if (bomResult.error) throw bomResult.error
      for (const row of bomResult.data || []) {
        const partKey = String(row.part_key || '').trim()
        const model = String(row.model || '').trim()
        if (!partKey || !model) continue
        const models = modelsByPart.get(partKey) || new Set<string>()
        models.add(model)
        modelsByPart.set(partKey, models)
      }
      if (!bomResult.data || bomResult.data.length < 1000) break
    }
  }

  const modelCodes = [...new Set([...modelsByPart.values()].flatMap((models) => [...models]))]
  const modelNames = new Map<string, string>()
  for (let index = 0; index < modelCodes.length; index += 150) {
    const chunk = modelCodes.slice(index, index + 150)
    const { data, error } = await supabase.from('heater_models').select('model, name').in('model', chunk)
    if (error) throw error
    for (const row of data || []) {
      const code = String(row.model || '').trim()
      if (!code) continue
      modelNames.set(code, String(row.name || '').trim() || code)
    }
  }

  return [...parts.values()]
    .map((part) => {
      const modelName = [...(modelsByPart.get(part.part_key) || [])]
        .map((code) => modelNames.get(code) || code)
        .sort((a, b) => a.localeCompare(b, 'ja'))
        .join('、')
      return { ...part, model_name: modelName }
    })
    .sort((a, b) => {
      if (!a.model_name && b.model_name) return 1
      if (a.model_name && !b.model_name) return -1
      const modelCompare = a.model_name.localeCompare(b.model_name, 'ja')
      if (modelCompare !== 0) return modelCompare
      return (a.part_name || a.part_key).localeCompare(b.part_name || b.part_key, 'ja')
    })
}

/**
 * 製品パーツ計算で保存された構成明細を、選択年度（無ければ前年度）の分だけ返す。
 * list=1 のときは原価明細があるパーツ一覧。
 */
export async function GET(req: Request) {
  try {
    const url = new URL(req.url)
    if (url.searchParams.get('list') === '1') {
      const parts = await listCalculatedParts()
      return NextResponse.json(parts)
    }

    const key = String(url.searchParams.get('part_key') || '').trim()
    const fiscalYear = parseFiscalYearParam(url.searchParams.get('fiscal_year'), getCurrentFiscalYear())
    if (!key) {
      return NextResponse.json({ error: 'part_key が必要です' }, { status: 400 })
    }

    let partQuery = await supabase
      .from('heater_parts_master')
      .select('part_key, part_name, product_code, spec, cost_price, material_cost_total, indirect_cost_total')
      .eq('part_key', key)
      .maybeSingle()

    if (partQuery.error) {
      return NextResponse.json({ error: partQuery.error.message }, { status: 500 })
    }

    if (!partQuery.data) {
      partQuery = await supabase
        .from('heater_parts_master')
        .select('part_key, part_name, product_code, spec, cost_price, material_cost_total, indirect_cost_total')
        .eq('product_code', key)
        .maybeSingle()
      if (partQuery.error) {
        return NextResponse.json({ error: partQuery.error.message }, { status: 500 })
      }
    }

    const part = partQuery.data
    if (!part) {
      return NextResponse.json({ error: 'パーツが見つかりません' }, { status: 404 })
    }

    const partKey = String(part.part_key)
    const bundle = await loadLineCostForPartYear(supabase, partKey, fiscalYear, {
      allowPreviousYearFallback: true,
    })
    const items = (bundle?.items || [])
      .map((row) => ({
        component_name: row.component_name || '',
        product_code: row.product_code || '',
        part_name: row.part_name || '',
        spec: row.spec || '',
        quantity: Number(row.quantity ?? 0),
        unit_price: Number(row.unit_price ?? 0),
        material_cost: Math.round(Number(row.material_cost || 0)),
        labor_cost: Math.round(Number(row.labor_cost || 0)),
        indirect_cost: Math.round(Number(row.indirect_cost || 0)),
        cost_type: row.cost_type || '加',
      }))
      .filter(
        (row) =>
          row.component_name ||
          row.product_code ||
          row.part_name ||
          row.material_cost !== 0 ||
          row.labor_cost !== 0 ||
          row.indirect_cost !== 0
      )

    const material = items.reduce((sum, row) => sum + row.material_cost, 0)
    const labor = items.reduce((sum, row) => sum + row.labor_cost, 0)
    const indirect = items.reduce((sum, row) => sum + row.indirect_cost, 0)
    const sourceYear = Number(bundle?.header.fiscal_year)

    return NextResponse.json({
      part_key: partKey,
      part_name: part.part_name || '',
      product_code: part.product_code || '',
      spec: part.spec || '',
      fiscal_year: fiscalYear,
      source_fiscal_year: Number.isFinite(sourceYear) ? sourceYear : null,
      has_composition: items.length > 0,
      material_cost: material,
      labor_cost: labor,
      indirect_cost: indirect,
      total_cost: material + labor + indirect,
      items,
    })
  } catch (err) {
    console.error('calculated-cost error:', err)
    return NextResponse.json({ error: 'failed' }, { status: 500 })
  }
}
