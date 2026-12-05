import { NextResponse } from 'next/server'
import { createClient } from '@supabase/supabase-js'
import { getCurrentFiscalYear, parseFiscalYearParam } from '@/lib/fiscal-year'
import { analyzeCostSheet, previewCostSheet, readWorkbookSheets } from '@/lib/cost-excel-analyze'

export const runtime = 'nodejs'

const supabase = createClient(
  process.env.NEXT_PUBLIC_SUPABASE_URL!,
  process.env.SUPABASE_SERVICE_ROLE_KEY!
)

export async function POST(req: Request) {
  try {
    const form = await req.formData()
    const file = form.get('file') as File | null
    const sheet = String(form.get('sheet') || '').trim()
    const range = String(form.get('range') || '').trim()
    const fiscalYear = parseFiscalYearParam(String(form.get('fiscal_year') || ''), getCurrentFiscalYear())
    if (!file || file.size <= 0) {
      return NextResponse.json({ error: 'Excelファイルを選択してください' }, { status: 400 })
    }
    if (file.size > 8 * 1024 * 1024) {
      return NextResponse.json({ error: 'ファイルは8MBまでです' }, { status: 400 })
    }
    const buffer = Buffer.from(await file.arrayBuffer())
    if (String(form.get('preview') || '') === '1') {
      const workbook = readWorkbookSheets(buffer, file.name || 'cost.xlsx')
      return NextResponse.json(previewCostSheet(workbook, sheet))
    }
    const result = await analyzeCostSheet(supabase, buffer, file.name || 'cost.xlsx', sheet, fiscalYear, range)
    return NextResponse.json(result)
  } catch (err) {
    console.error('analyze-excel error:', err)
    return NextResponse.json(
      { error: err instanceof Error ? err.message : '分析に失敗しました' },
      { status: 500 }
    )
  }
}
