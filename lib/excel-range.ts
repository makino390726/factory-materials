export type ExcelCellRange = {
  label: string
  startRow: number
  endRow: number
  startCol: number
  endCol: number
}

export function columnIndex(col: string): number {
  let value = 0
  for (const char of col.toUpperCase()) {
    if (char < 'A' || char > 'Z') return -1
    value = value * 26 + (char.charCodeAt(0) - 64)
  }
  return value - 1
}

export function columnLabel(index: number): string {
  let value = index + 1
  let label = ''
  while (value > 0) {
    const remainder = (value - 1) % 26
    label = String.fromCharCode(65 + remainder) + label
    value = Math.floor((value - 1) / 26)
  }
  return label
}

function boundedRange(startRow: number, endRow: number, startCol: number, endCol: number, label?: string) {
  if (endRow - startRow + 1 > 250) return { range: null, error: '範囲は250行までです' }
  if (endCol - startCol + 1 > 30) return { range: null, error: '範囲は30列までです' }
  const resolved = label || `${columnLabel(startCol)}${startRow + 1}:${columnLabel(endCol)}${endRow + 1}`
  return { range: { label: resolved, startRow, endRow, startCol, endCol }, error: '' }
}

export function parseExcelRange(input: string): { range: ExcelCellRange | null; error: string } {
  const text = String(input || '').replace(/[\s　]/g, '').replace(/\$/g, '')
  if (!text) return { range: null, error: '' }
  const invalid = '範囲は A12:G40、または 12:40 の形で指定してください'
  const cell = text.match(/^([A-Za-z]+)(\d+):([A-Za-z]+)(\d+)$/)
  if (cell) {
    const c1 = columnIndex(cell[1])
    const c2 = columnIndex(cell[3])
    const r1 = Number(cell[2]) - 1
    const r2 = Number(cell[4]) - 1
    if (c1 < 0 || c2 < 0 || r1 < 0 || r2 < 0) return { range: null, error: invalid }
    return boundedRange(Math.min(r1, r2), Math.max(r1, r2), Math.min(c1, c2), Math.max(c1, c2))
  }
  const rowsOnly = text.match(/^(\d+)[:\-](\d+)$/)
  if (rowsOnly) {
    const r1 = Number(rowsOnly[1]) - 1
    const r2 = Number(rowsOnly[2]) - 1
    if (r1 < 0 || r2 < 0) return { range: null, error: invalid }
    return boundedRange(Math.min(r1, r2), Math.max(r1, r2), 0, 17, `${Math.min(r1, r2) + 1}:${Math.max(r1, r2) + 1}`)
  }
  return { range: null, error: invalid }
}
