import * as XLSX from 'xlsx'
import type { SupabaseClient } from '@supabase/supabase-js'
import { calcComponentIndirect } from '@/lib/fiscal-cost-method'
import { fuzzyScoreAgainstQuery, type ProductCostRow } from '@/lib/ec25-material-match'
import { resolveDrawingAiConfig } from '@/lib/ec25-unfold'
import { normalizeProductCodeFromExcel } from '@/lib/product-code'
import { parseExcelRange } from '@/lib/excel-range'

export type ExcelCostCandidate = {
  product_code: string
  name: string
  spec: string
  cost_price: number
}

export type ExcelCostDraft = {
  material_name: string
  spec: string
  quantity: number
  product_code: string
  product_name: string
  unit_price: number
  material_cost: number
  indirect_cost: number
  status: 'matched' | 'choose' | 'unmatched'
  candidates: ExcelCostCandidate[]
}

type ExtractedLine = {
  material_name: string
  spec: string
  quantity: number
  product_code: string
}

const COST_EXCEL_OPENAI_MODEL = 'gpt-6.2-astra'
const NAME_HEADERS = ['材料名', '材料', '材質', '品名', '部品名', '名称', '品目']
const CODE_HEADERS = ['商品コード', '製品コード', '品目コード', '品コード', 'コード', '品番']
const SPEC_HEADERS = ['規格', '寸法', '仕様', 'サイズ']
const QTY_HEADERS = ['数量', '員数', '使用量', '必要数', '所要数量', '所要']

function cellText(value: unknown): string {
  if (value == null) return ''
  return String(value).replace(/\s+/g, ' ').trim()
}

function headerIndex(headers: string[], labels: string[]): number {
  return headers.findIndex((header) => labels.some((label) => header.includes(label)))
}

function parseQuantity(value: unknown): number {
  if (typeof value === 'number' && Number.isFinite(value)) return value
  const text = cellText(value).replace(/,/g, '')
  const matched = text.match(/-?\d+(?:\.\d+)?/)
  if (!matched) return 0
  const qty = Number(matched[0])
  return Number.isFinite(qty) ? qty : 0
}

export function readWorkbookSheets(buffer: Buffer, filename: string) {
  const isCsv = /\.csv$/i.test(filename)
  let workbook: XLSX.WorkBook
  try {
    workbook = XLSX.read(buffer, { type: 'buffer', codepage: isCsv ? 932 : undefined })
  } catch {
    workbook = XLSX.read(buffer, { type: 'buffer' })
  }
  return workbook
}

function sheetCellText(sheet: XLSX.WorkSheet, row: number, col: number): string {
  const cell = sheet[XLSX.utils.encode_cell({ r: row, c: col })] as { v?: unknown; w?: unknown } | undefined
  if (!cell) return ''
  return cellText(cell.v ?? cell.w ?? '')
}

const PREVIEW_MAX_ROWS = 200
const PREVIEW_MAX_COLS = 18

export type CostSheetPreview = {
  sheet_names: string[]
  sheet_name: string
  columns: string[]
  rows: { row: number; cells: string[] }[]
  truncated_rows: boolean
  truncated_cols: boolean
}

export function previewCostSheet(workbook: XLSX.WorkBook, sheetName?: string): CostSheetPreview {
  const sheetNames = workbook.SheetNames
  const usedSheet = sheetName && sheetNames.includes(sheetName) ? sheetName : sheetNames[0] || ''
  const sheet = usedSheet ? workbook.Sheets[usedSheet] : undefined
  const empty: CostSheetPreview = {
    sheet_names: sheetNames,
    sheet_name: usedSheet,
    columns: [],
    rows: [],
    truncated_rows: false,
    truncated_cols: false,
  }
  if (!sheet?.['!ref']) return empty
  const decoded = XLSX.utils.decode_range(sheet['!ref'])
  const scanColEnd = Math.min(decoded.e.c, decoded.s.c + PREVIEW_MAX_COLS - 1)
  const scanRowEnd = Math.min(decoded.e.r, decoded.s.r + 2999)
  let firstRow = decoded.s.r
  while (firstRow <= scanRowEnd) {
    let found = false
    for (let colIndex = decoded.s.c; colIndex <= scanColEnd; colIndex += 1) {
      if (sheetCellText(sheet, firstRow, colIndex)) {
        found = true
        break
      }
    }
    if (found) break
    firstRow += 1
  }
  if (firstRow > scanRowEnd) return empty
  const endRow = Math.min(decoded.e.r, firstRow + PREVIEW_MAX_ROWS - 1)
  const startCol = decoded.s.c
  const endCol = Math.min(decoded.e.c, startCol + PREVIEW_MAX_COLS - 1)
  const columns: string[] = []
  for (let colIndex = startCol; colIndex <= endCol; colIndex += 1) columns.push(XLSX.utils.encode_col(colIndex))
  const rows: CostSheetPreview['rows'] = []
  for (let rowIndex = firstRow; rowIndex <= endRow; rowIndex += 1) {
    const cells: string[] = []
    for (let colIndex = startCol; colIndex <= endCol; colIndex += 1) {
      cells.push(sheetCellText(sheet, rowIndex, colIndex).slice(0, 48))
    }
    rows.push({ row: rowIndex + 1, cells })
  }
  return {
    sheet_names: sheetNames,
    sheet_name: usedSheet,
    columns,
    rows,
    truncated_rows: decoded.e.r > endRow,
    truncated_cols: decoded.e.c > endCol,
  }
}

export function sheetGrid(workbook: XLSX.WorkBook, sheetName?: string, rangeInput?: string) {
  const sheetNames = workbook.SheetNames
  const usedSheet = sheetName && sheetNames.includes(sheetName) ? sheetName : sheetNames[0] || ''
  const sheet = usedSheet ? workbook.Sheets[usedSheet] : undefined
  const parsed = parseExcelRange(rangeInput || '')
  if (parsed.error) {
    return { sheetNames, usedSheet, rows: [] as string[][], tsv: '', rangeLabel: '', error: parsed.error }
  }
  if (parsed.range && sheet) {
    const { startRow, endRow, startCol, endCol, label } = parsed.range
    const rows: string[][] = []
    const lines = [
      ['行', ...Array.from({ length: endCol - startCol + 1 }, (_, index) => XLSX.utils.encode_col(startCol + index))].join('\t'),
    ]
    for (let rowIndex = startRow; rowIndex <= endRow; rowIndex += 1) {
      const cells: string[] = []
      for (let colIndex = startCol; colIndex <= endCol; colIndex += 1) {
        cells.push(sheetCellText(sheet, rowIndex, colIndex))
      }
      if (!cells.some(Boolean)) continue
      rows.push(cells)
      lines.push([String(rowIndex + 1), ...cells].join('\t'))
    }
    return {
      sheetNames,
      usedSheet,
      rows,
      tsv: [`範囲 ${label}`, ...lines].join('\n').slice(0, 14000),
      rangeLabel: label,
      error: '',
    }
  }
  const matrix = sheet
    ? (XLSX.utils.sheet_to_json(sheet, { header: 1, defval: '', raw: true }) as unknown[][])
    : []
  const rows = matrix
    .slice(0, 160)
    .map((row) => (Array.isArray(row) ? row.slice(0, 18).map(cellText) : []))
    .filter((row) => row.some(Boolean))
  const tsv = rows.map((row) => row.join('\t')).join('\n').slice(0, 14000)
  return { sheetNames, usedSheet, rows, tsv, rangeLabel: '', error: '' }
}

function heuristicLines(rows: string[][]): ExtractedLine[] {
  let headerAt = -1
  let nameCol = -1
  let codeCol = -1
  let specCol = -1
  let qtyCol = -1
  for (let i = 0; i < Math.min(rows.length, 20); i += 1) {
    const headers = rows[i]
    const foundName = headerIndex(headers, NAME_HEADERS)
    const foundQty = headerIndex(headers, QTY_HEADERS)
    if (foundName >= 0 && foundQty >= 0) {
      headerAt = i
      nameCol = foundName
      qtyCol = foundQty
      codeCol = headerIndex(headers, CODE_HEADERS)
      specCol = headerIndex(headers, SPEC_HEADERS)
      break
    }
  }
  if (headerAt < 0) return []
  const lines: ExtractedLine[] = []
  for (const row of rows.slice(headerAt + 1)) {
    const material = row[nameCol] || ''
    if (!material || /合計|小計|総計/.test(material)) continue
    const quantity = parseQuantity(row[qtyCol])
    if (!(quantity > 0)) continue
    lines.push({
      material_name: material.slice(0, 80),
      spec: specCol >= 0 ? (row[specCol] || '').slice(0, 80) : '',
      quantity,
      product_code: codeCol >= 0 ? normalizeProductCodeFromExcel(row[codeCol]) : '',
    })
    if (lines.length >= 80) break
  }
  return lines
}

function parseExtractedJson(text: string): ExtractedLine[] {
  const trimmed = String(text || '').trim()
  const fence = trimmed.match(/```(?:json)?\s*([\s\S]*?)```/)
  const body = fence ? fence[1] : trimmed
  const start = body.indexOf('{')
  const end = body.lastIndexOf('}')
  if (start < 0 || end <= start) return []
  try {
    const parsed = JSON.parse(body.slice(start, end + 1)) as { rows?: unknown[] }
    if (!Array.isArray(parsed.rows)) return []
    const lines: ExtractedLine[] = []
    for (const row of parsed.rows) {
      if (!row || typeof row !== 'object') continue
      const record = row as Record<string, unknown>
      const material = cellText(record.material_name)
      const quantity = parseQuantity(record.quantity)
      if (!material || /合計|小計|総計/.test(material) || !(quantity > 0)) continue
      lines.push({
        material_name: material.slice(0, 80),
        spec: cellText(record.spec).slice(0, 80),
        quantity,
        product_code: normalizeProductCodeFromExcel(record.product_code),
      })
      if (lines.length >= 80) break
    }
    return lines
  } catch {
    return []
  }
}

async function callAi(tsv: string): Promise<ExtractedLine[]> {
  const cfg = resolveDrawingAiConfig()
  if (!cfg.provider || !cfg.apiKey) return []
  const system = [
    'あなたは原価計算の読取担当です。表計算のテキストから材料の行だけを抽出します。',
    '取る項目は材料名、規格、数量、商品コードです。単価と金額は抽出しないでください。',
    '見出し、合計、小計、空行は除きます。商品コードが無い行は空文字にします。',
    '数量は数値です。JSON以外は出力しません。',
  ].join('\n')
  const prompt = [
    '次の表から材料行を抽出し、このJSONだけを返してください。',
    '{ "rows": [ { "material_name": "", "spec": "", "quantity": 1, "product_code": "" } ] }',
    '',
    tsv,
  ].join('\n')

  if (cfg.provider === 'anthropic') {
    const res = await fetch('https://api.anthropic.com/v1/messages', {
      method: 'POST',
      headers: {
        'x-api-key': cfg.apiKey,
        'anthropic-version': '2023-06-01',
        'Content-Type': 'application/json',
      },
      body: JSON.stringify({
        model: cfg.model,
        max_tokens: 4000,
        temperature: 0,
        system,
        messages: [{ role: 'user', content: prompt }],
      }),
    })
    if (!res.ok) {
      const text = await res.text()
      throw new Error(`AI分析に失敗しました (${res.status}): ${text.slice(0, 240)}`)
    }
    const data = (await res.json()) as { content?: { type: string; text?: string }[] }
    const text = (data.content || []).filter((part) => part.type === 'text').map((part) => part.text || '').join('\n')
    return parseExtractedJson(text)
  }

  const url = `${(cfg.baseUrl || 'https://api.openai.com/v1').replace(/\/$/, '')}/chat/completions`
  const res = await fetch(url, {
    method: 'POST',
    headers: {
      Authorization: `Bearer ${cfg.apiKey}`,
      'Content-Type': 'application/json',
    },
    body: JSON.stringify({
      model: COST_EXCEL_OPENAI_MODEL,
      max_completion_tokens: 4000,
      response_format: { type: 'json_object' },
      messages: [
        { role: 'system', content: system },
        { role: 'user', content: prompt },
      ],
    }),
  })
  if (!res.ok) {
    const text = await res.text()
    throw new Error(`AI分析に失敗しました (${res.status}): ${text.slice(0, 240)}`)
  }
  const data = (await res.json()) as { choices?: { message?: { content?: string } }[] }
  return parseExtractedJson(data.choices?.[0]?.message?.content || '')
}

function safeToken(value: string): string {
  return value.replace(/[%_,()]/g, ' ').replace(/\s+/g, ' ').trim()
}

async function searchProducts(supabase: SupabaseClient, query: string): Promise<ProductCostRow[]> {
  const tokens = safeToken(query).split(' ').filter((token) => token.length >= 2).slice(0, 4)
  if (tokens.length === 0) return []
  const filter = tokens
    .flatMap((token) => [`name.ilike.%${token}%`, `product_code.ilike.%${token}%`])
    .join(',')
  const { data, error } = await supabase
    .from('products')
    .select('product_code, name, cost_price')
    .or(filter)
    .limit(40)
  if (error) throw new Error(error.message)
  return (data || []) as ProductCostRow[]
}

async function findByCode(supabase: SupabaseClient, code: string): Promise<ProductCostRow | null> {
  const normalized = normalizeProductCodeFromExcel(code)
  if (!normalized) return null
  const { data, error } = await supabase
    .from('products')
    .select('product_code, name, cost_price')
    .eq('product_code', normalized)
    .maybeSingle()
  if (error) throw new Error(error.message)
  return (data as ProductCostRow | null) || null
}

function toCandidate(product: ProductCostRow): ExcelCostCandidate {
  return {
    product_code: String(product.product_code || ''),
    name: String(product.name || ''),
    spec: String(product.spec || ''),
    cost_price: Number(product.cost_price || 0),
  }
}

function priceOf(quantity: number, unitPrice: number, fiscalYear: number) {
  const material = Math.round(quantity * unitPrice)
  return {
    unit_price: unitPrice,
    material_cost: material,
    indirect_cost: calcComponentIndirect(material, 0, '加', fiscalYear),
  }
}

export async function matchExtractedLines(
  supabase: SupabaseClient,
  lines: ExtractedLine[],
  fiscalYear: number
): Promise<ExcelCostDraft[]> {
  const drafts: ExcelCostDraft[] = []
  for (const line of lines) {
    const exact = line.product_code ? await findByCode(supabase, line.product_code) : null
    const query = [line.material_name, line.spec].filter(Boolean).join(' ')
    const found = await searchProducts(supabase, query)
    const ranked = found
      .map((product) => ({ product, score: fuzzyScoreAgainstQuery(product, query) }))
      .filter((row) => row.score >= 70)
      .sort((a, b) => b.score - a.score || a.product.product_code.localeCompare(b.product.product_code))
    const candidates: ExcelCostCandidate[] = []
    const seen = new Set<string>()
    if (exact) {
      candidates.push(toCandidate(exact))
      seen.add(exact.product_code)
    }
    for (const row of ranked) {
      if (seen.has(row.product.product_code)) continue
      seen.add(row.product.product_code)
      candidates.push(toCandidate(row.product))
      if (candidates.length >= 8) break
    }

    const top = ranked[0]
    const second = ranked[1]
    const auto = exact
      ? toCandidate(exact)
      : top && top.score >= 110 && (!second || top.score - second.score >= 20)
        ? toCandidate(top.product)
        : null
    const chosen = auto
    const priced = chosen ? priceOf(line.quantity, chosen.cost_price, fiscalYear) : priceOf(line.quantity, 0, fiscalYear)
    drafts.push({
      material_name: line.material_name,
      spec: line.spec,
      quantity: line.quantity,
      product_code: chosen?.product_code || '',
      product_name: chosen?.name || '',
      ...priced,
      status: chosen ? 'matched' : candidates.length > 0 ? 'choose' : 'unmatched',
      candidates,
    })
  }
  return drafts
}

export async function analyzeCostSheet(
  supabase: SupabaseClient,
  buffer: Buffer,
  filename: string,
  sheetName: string,
  fiscalYear: number,
  rangeText = ''
) {
  const workbook = readWorkbookSheets(buffer, filename)
  const grid = sheetGrid(workbook, sheetName, rangeText)
  if (grid.error) throw new Error(grid.error)
  if (!grid.usedSheet) {
    return { sheet_names: [], sheet_name: '', source: 'columns' as const, range: '', note: 'シートがありません', rows: [] }
  }
  let source: 'ai' | 'columns' = 'columns'
  let note = ''
  let lines: ExtractedLine[] = []
  const cfg = resolveDrawingAiConfig()
  if (cfg.provider) {
    try {
      lines = await callAi(grid.tsv)
      if (lines.length > 0) source = 'ai'
    } catch (err) {
      note = err instanceof Error ? err.message : 'AI分析に失敗しました'
    }
  } else {
    note = 'AIの接続が未設定のため、見出しのある列から材料名と数量を読みました'
  }
  if (lines.length === 0) {
    lines = heuristicLines(grid.rows)
    source = 'columns'
    if (!note && lines.length === 0) note = '材料名と数量の行を読み取れませんでした'
  }
  const rows = await matchExtractedLines(supabase, lines, fiscalYear)
  const rangeNote = grid.rangeLabel ? `範囲 ${grid.rangeLabel}` : ''
  return {
    sheet_names: grid.sheetNames,
    sheet_name: grid.usedSheet,
    source,
    range: grid.rangeLabel,
    model: source === 'ai' && cfg.provider === 'openai' ? COST_EXCEL_OPENAI_MODEL : source === 'ai' ? cfg.model : '',
    note: [rangeNote, note].filter(Boolean).join('。'),
    rows,
  }
}
