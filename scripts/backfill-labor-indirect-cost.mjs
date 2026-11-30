/**
 * 27年度以降の保存済み原価へ、工賃の間接費40%を足す。
 * すでに40%以上入っている行は変えない。再実行しても二重に足さない。
 *
 * 使い方: node scripts/backfill-labor-indirect-cost.mjs
 *         node scripts/backfill-labor-indirect-cost.mjs --apply
 */
import fs from 'fs'
import path from 'path'
import { createClient } from '@supabase/supabase-js'

function loadEnvLocal() {
  const envPath = path.join(process.cwd(), '.env.local')
  if (!fs.existsSync(envPath)) return
  for (const line of fs.readFileSync(envPath, 'utf8').split(/\r?\n/)) {
    const matched = line.match(/^([A-Za-z_][A-Za-z0-9_]*)=(.*)$/)
    if (!matched) continue
    let value = matched[2]
    if (
      (value.startsWith('"') && value.endsWith('"')) ||
      (value.startsWith("'") && value.endsWith("'"))
    ) {
      value = value.slice(1, -1)
    }
    if (!process.env[matched[1]]) process.env[matched[1]] = value
  }
}

function yearFromOrderNo(orderNo) {
  const matched = String(orderNo || '').toUpperCase().match(/^[A-Z]+(\d+)-/)
  if (!matched) return null
  const digit = Number(matched[1])
  return Number.isFinite(digit) ? 2018 + digit : null
}

function resolveYear(row, orderYear) {
  const headerYear = Number(row.fiscal_year)
  if (Number.isFinite(headerYear) && headerYear >= 2000) return headerYear
  const fromOrder = Number(orderYear)
  if (Number.isFinite(fromOrder) && fromOrder >= 2000) return fromOrder
  return yearFromOrderNo(row.order_no)
}

async function loadAll(supabase) {
  const rows = []
  for (let from = 0; ; from += 1000) {
    const { data, error } = await supabase
      .from('work_order_costs')
      .select('id, work_order_id, order_no, fiscal_year, total_labor_cost, total_indirect_cost, total_cost')
      .order('id', { ascending: true })
      .range(from, from + 999)
    if (error) throw error
    rows.push(...(data || []))
    if (!data || data.length < 1000) break
  }
  return rows
}

async function loadOrderYears(supabase, ids) {
  const map = new Map()
  const unique = [...new Set(ids.filter(Boolean))]
  for (let i = 0; i < unique.length; i += 200) {
    const slice = unique.slice(i, i + 200)
    const { data, error } = await supabase.from('work_orders').select('id, fiscal_year').in('id', slice)
    if (error) throw error
    for (const row of data || []) map.set(row.id, row.fiscal_year)
  }
  return map
}

loadEnvLocal()
const url = process.env.NEXT_PUBLIC_SUPABASE_URL
const key = process.env.SUPABASE_SERVICE_ROLE_KEY
if (!url || !key) {
  console.error('NEXT_PUBLIC_SUPABASE_URL / SUPABASE_SERVICE_ROLE_KEY が必要です')
  process.exit(1)
}

const apply = process.argv.includes('--apply')
const supabase = createClient(url, key)
const rows = await loadAll(supabase)
const orderYears = await loadOrderYears(
  supabase,
  rows.map((row) => row.work_order_id)
)

const updates = []
let skippedPartial = 0
for (const row of rows) {
  const year = resolveYear(row, orderYears.get(row.work_order_id))
  const labor = Math.round(Number(row.total_labor_cost) || 0)
  const indirect = Math.round(Number(row.total_indirect_cost) || 0)
  if (!year || year < 2027 || labor <= 0) continue
  const expected = Math.round(labor * 0.4)
  const previousRate = Math.round(labor * 0.3)
  if (indirect === expected) continue
  // 未計上（0）か、27年度なのに30%のままの工賃間接費だけ付け替える
  if (indirect !== 0 && indirect !== previousRate) {
    skippedPartial += 1
    console.log(`skip ${row.order_no} year=${year} labor=${labor} indirect=${indirect} expected=${expected}`)
    continue
  }
  const delta = expected - indirect
  updates.push({
    id: row.id,
    order_no: row.order_no,
    year,
    labor,
    from: indirect,
    expected,
    total: Math.round(Number(row.total_cost) || 0) + delta,
  })
}

console.log(`targets=${updates.length} skippedPartial=${skippedPartial} apply=${apply}`)
for (const row of updates) {
  console.log(`${row.order_no} year=${row.year} labor=${row.labor} indirect ${row.from} -> ${row.expected} total -> ${row.total}`)
}

if (!apply) {
  console.log('dry-run. pass --apply to update.')
  process.exit(0)
}

let updated = 0
for (const row of updates) {
  const { error } = await supabase
    .from('work_order_costs')
    .update({
      total_indirect_cost: row.expected,
      total_cost: row.total,
    })
    .eq('id', row.id)
    .eq('total_indirect_cost', row.from)
  if (error) {
    console.error(`failed ${row.order_no}: ${error.message}`)
    process.exit(1)
  }
  updated += 1
}
console.log(`updated=${updated}`)
