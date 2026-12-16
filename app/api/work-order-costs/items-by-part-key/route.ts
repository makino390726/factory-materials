import { NextResponse } from 'next/server'
import { createClient } from '@supabase/supabase-js'
import { getCurrentFiscalYear, parseFiscalYearParam } from '@/lib/fiscal-year'
import { loadLineCostForPartYear } from '@/lib/line-cost-carryover'

export const runtime = 'nodejs'

const supabase = createClient(
  process.env.NEXT_PUBLIC_SUPABASE_URL!,
  process.env.SUPABASE_SERVICE_ROLE_KEY!
)

// 特定の part_key に紐づく work_order_cost_items を取得（LINE分のみ）
export async function GET(req: Request) {
  try {
    const url = new URL(req.url)
    const part_key = url.searchParams.get('part_key')

    if (!part_key) {
      return NextResponse.json({ error: 'part_key required' }, { status: 400 })
    }

    const fiscalYear = parseFiscalYearParam(
      url.searchParams.get('fiscal_year'),
      getCurrentFiscalYear()
    )
    const bundle = await loadLineCostForPartYear(supabase, part_key, fiscalYear, {
      allowPreviousYearFallback: true,
    })
    const items = bundle?.items || []
    const sourceYear = bundle?.header.fiscal_year != null ? Number(bundle.header.fiscal_year) : fiscalYear
    return NextResponse.json({
      items,
      order_no: bundle?.header.order_no || null,
      fiscal_year: fiscalYear,
      source_fiscal_year: Number.isFinite(sourceYear) ? sourceYear : fiscalYear,
    })
  } catch (err) {
    console.error('work_order_cost_items by part_key error:', err)
    return NextResponse.json({ error: 'failed' }, { status: 500 })
  }
}

const LINE_MASTER_TYPE = 'ライン原価'

type StoredCostItem = {
  id?: string
  line_no?: number | null
  material_cost?: number | null
  labor_cost?: number | null
  indirect_cost?: number | null
  master_type?: string | null
  master_id?: string | null
  part_key?: string | null
}

function asNumber(value: unknown) {
  const number = Number(value)
  return Number.isFinite(number) ? number : 0
}

function belongsToPart(
  row: { master_type?: string | null; master_id?: string | null; part_key?: string | null },
  partKey: string
) {
  const masterType = String(row.master_type || '').trim()
  if (masterType && masterType !== LINE_MASTER_TYPE) return false
  return String(row.master_id || '').trim() === partKey || String(row.part_key || '').trim() === partKey
}

function visibleCostRow(row: Record<string, unknown>) {
  return (
    String(row.component_name || '').trim() ||
    String(row.product_code || '').trim() ||
    String(row.part_name || '').trim() ||
    String(row.spec || '').trim() ||
    asNumber(row.material_cost) !== 0 ||
    asNumber(row.labor_cost) !== 0 ||
    asNumber(row.indirect_cost) !== 0
  )
}

function toCostItem(partKey: string, row: Record<string, unknown>, lineNo: number) {
  const material = Math.round(asNumber(row.material_cost))
  const labor = Math.round(asNumber(row.labor_cost))
  const indirect = Math.round(asNumber(row.indirect_cost))
  return {
    line_no: lineNo,
    component_name: String(row.component_name || '').trim() || null,
    product_code: String(row.product_code || '').trim() || null,
    part_name: String(row.part_name || '').trim() || null,
    spec: String(row.spec || '').trim() || null,
    quantity: asNumber(row.quantity),
    unit_price: asNumber(row.unit_price),
    material_cost: material,
    labor_cost: labor,
    indirect_cost: indirect,
    line_total: material + labor + indirect,
    cost_type: String(row.cost_type || '加') || '加',
    master_type: LINE_MASTER_TYPE,
    master_id: partKey,
    part_key: partKey,
  }
}

// 選択部品の構成明細だけを差し替える。同じ原価ヘッダの他部品は残す。
export async function PUT(req: Request) {
  try {
    const body = await req.json()
    const partKey = String(body?.part_key || '').trim()
    if (!partKey) {
      return NextResponse.json({ error: 'part_key required' }, { status: 400 })
    }
    const fiscalYear = parseFiscalYearParam(body?.fiscal_year, getCurrentFiscalYear())
    const sourceRows: Record<string, unknown>[] = Array.isArray(body?.items) ? body.items : []
    const nextItems = sourceRows.filter(visibleCostRow).map((row, index) => toCostItem(partKey, row, index + 1))

    const bundle = await loadLineCostForPartYear(supabase, partKey, fiscalYear, {
      allowPreviousYearFallback: true,
    })
    const sameYearHeader =
      bundle?.header?.id && Number(bundle.header.fiscal_year) === fiscalYear ? bundle.header : null

    let savedItems = nextItems
    if (sameYearHeader) {
      const { data: allItems, error: allError } = await supabase
        .from('work_order_cost_items')
        .select('*')
        .eq('work_order_cost_id', sameYearHeader.id)
        .order('line_no', { ascending: true })
      if (allError) throw allError
      const storedItems = (allItems || []) as StoredCostItem[]
      const kept = storedItems.filter((row) => !belongsToPart(row, partKey))
      const removedIds = storedItems
        .filter((row) => belongsToPart(row, partKey) && row.id)
        .map((row) => String(row.id))
      const maxLine = kept.reduce((max, row) => Math.max(max, Number(row.line_no) || 0), 0)
      const inserted = nextItems.map((row, index) => ({
        ...row,
        work_order_cost_id: sameYearHeader.id,
        line_no: maxLine + index + 1,
      }))
      if (inserted.length > 0) {
        const { error: insertError } = await supabase.from('work_order_cost_items').insert(inserted)
        if (insertError) throw insertError
      }
      if (removedIds.length > 0) {
        const { error: deleteError } = await supabase.from('work_order_cost_items').delete().in('id', removedIds)
        if (deleteError) throw deleteError
      }
      const keptMaterial = kept.reduce((sum, row) => sum + asNumber(row.material_cost), 0)
      const keptLabor = kept.reduce((sum, row) => sum + asNumber(row.labor_cost), 0)
      const keptIndirect = kept.reduce((sum, row) => sum + asNumber(row.indirect_cost), 0)
      const removedIndirect = storedItems
        .filter((row) => belongsToPart(row, partKey))
        .reduce((sum, row) => sum + asNumber(row.indirect_cost), 0)
      const material = Math.round(keptMaterial + nextItems.reduce((sum, row) => sum + row.material_cost, 0))
      const labor = Math.max(
        asNumber(sameYearHeader.total_labor_cost),
        Math.round(keptLabor + nextItems.reduce((sum, row) => sum + row.labor_cost, 0))
      )
      const indirectOutsideItems = Math.max(0, asNumber(sameYearHeader.total_indirect_cost) - keptIndirect - removedIndirect)
      const indirect = Math.round(
        indirectOutsideItems + keptIndirect + nextItems.reduce((sum, row) => sum + row.indirect_cost, 0)
      )
      await supabase
        .from('work_order_costs')
        .update({
          total_material_cost: material,
          total_labor_cost: labor,
          total_indirect_cost: indirect,
          total_cost: material + labor + indirect,
          fiscal_year: fiscalYear,
        })
        .eq('id', sameYearHeader.id)
      savedItems = inserted
    } else {
      const orderNo = `LINE-${partKey}-FY${fiscalYear}`
      const material = nextItems.reduce((sum, row) => sum + row.material_cost, 0)
      const labor = nextItems.reduce((sum, row) => sum + row.labor_cost, 0)
      const indirect = nextItems.reduce((sum, row) => sum + row.indirect_cost, 0)
      const header = {
        total_material_cost: material,
        total_labor_cost: labor,
        total_indirect_cost: indirect,
        total_cost: material + labor + indirect,
        fiscal_year: fiscalYear,
      }
      const { data: existing } = await supabase
        .from('work_order_costs')
        .select('id')
        .eq('order_no', orderNo)
        .eq('fiscal_year', fiscalYear)
        .order('updated_at', { ascending: false })
        .limit(1)
      const existingId = existing?.[0]?.id as string | undefined
      let costId = existingId
      if (existingId) {
        const { error: updateError } = await supabase.from('work_order_costs').update(header).eq('id', existingId)
        if (updateError) throw updateError
        const { data: previous } = await supabase
          .from('work_order_cost_items')
          .select('id')
          .eq('work_order_cost_id', existingId)
        if (nextItems.length > 0) {
          const { error: insertError } = await supabase
            .from('work_order_cost_items')
            .insert(nextItems.map((row) => ({ ...row, work_order_cost_id: existingId })))
          if (insertError) throw insertError
        }
        const previousIds = ((previous || []) as Array<{ id?: string }>)
          .map((row) => row.id)
          .filter((id): id is string => Boolean(id))
        if (previousIds.length > 0) {
          await supabase.from('work_order_cost_items').delete().in('id', previousIds)
        }
      } else {
        const { data: created, error: createError } = await supabase
          .from('work_order_costs')
          .insert([{ order_no: orderNo, work_order_id: null, ...header }])
          .select('id')
          .single()
        if (createError || !created) throw createError || new Error('header create failed')
        costId = created.id
        if (nextItems.length > 0) {
          const { error: insertError } = await supabase
            .from('work_order_cost_items')
            .insert(nextItems.map((row) => ({ ...row, work_order_cost_id: created.id })))
          if (insertError) throw insertError
        }
      }
      savedItems = nextItems.map((row) => ({ ...row, work_order_cost_id: costId }))
    }

    const partCost = nextItems.reduce((sum, row) => sum + row.material_cost + row.labor_cost + row.indirect_cost, 0)
    const partName = String(body?.part_name || '').trim()
    await supabase
      .from('heater_parts_master')
      .update({
        ...(partName ? { part_name: partName } : {}),
        cost_price: partCost,
      })
      .eq('part_key', partKey)

    return NextResponse.json({
      items: savedItems,
      fiscal_year: fiscalYear,
      source_fiscal_year: fiscalYear,
      cost_price: partCost,
    })
  } catch (err) {
    console.error('save part cost items error:', err)
    return NextResponse.json({ error: err instanceof Error ? err.message : 'failed' }, { status: 500 })
  }
}
