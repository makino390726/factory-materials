'use client'

import { useEffect, useMemo, useState, useRef, Fragment } from 'react'
import Link from 'next/link'
import { getMonthMinutes, type MonthlyDurationRow } from '@/lib/work-report-aggregation'
import { buildCsvRow, downloadCsv } from '@/lib/csv-utils'
import FiscalYearSelect from '@/app/components/FiscalYearSelect'
import { formatFiscalYearLabel, getCurrentFiscalYear, parseFiscalYearLabel } from '@/lib/fiscal-year'
import { calcLaborIndirectFromLabor, laborIndirectRateForFiscalYear } from '@/lib/labor-indirect-rate'
import { calcComponentIndirect, usesNewCostMethod } from '@/lib/fiscal-cost-method'
import { columnIndex, parseExcelRange } from '@/lib/excel-range'
import { isLine900Series, quoteLaborFromStMinutes } from '@/lib/line-part-labor-cost'
import {
  type BomGroupDefinition,
  UNCATEGORIZED_BOM_GROUP,
} from '@/lib/heater-bom-part-group'

type WorkOrderOption = {
  id: string
  order_no: string
  product_name: string | null
  model: string | null
  qty: number | null
  standard_duration_minutes: number | null
  status: string | null
  cost_mode?: 'direct' | 'bom' | null
  bom_model?: string | null
}

type BranchOption = {
  id: string
  branch_no: string
  part_key: string
  part_name: string | null
  bom_quantity: number
}

type Product = {
  id: string
  product_code: string
  name: string
  cost_price: number | null
}

type LineMaster = {
  id: string
  line_code: string
  name?: string | null
  standard_duration_minutes: number | null
  accumulated_duration_minutes?: number | null
  accumulated_completed_qty?: number | null
  part_key?: string | null
  part_assignments?: Array<{
    part_key: string
    ratio?: number
    branch_no?: string | null
    part_name?: string | null
    bom_quantity?: number | null
  }>
}

type PartRow = {
  id: string
  component_name: string
  product_code: string
  part_name: string
  spec: string
  quantity: string
  unit_price: string
  material_cost: string
  labor_cost: string
  indirect_cost: string
  cost_type: string
}

const createPartRow = (): PartRow => ({
  id: crypto.randomUUID(),
  component_name: '',
  product_code: '',
  part_name: '',
  spec: '',
  quantity: '1',
  unit_price: '',
  material_cost: '0',
  labor_cost: '0',
  indirect_cost: '0',
  cost_type: '加',
})

function parseLineCostItemsResponse(data: unknown): {
  items: any[]
  sourceYear: number | null
} {
  if (Array.isArray(data)) {
    return { items: data, sourceYear: null }
  }
  if (data && typeof data === 'object') {
    const payload = data as { items?: unknown; source_fiscal_year?: unknown }
    const items = Array.isArray(payload.items) ? payload.items : []
    const sourceYear = Number(payload.source_fiscal_year)
    return {
      items,
      sourceYear: Number.isFinite(sourceYear) ? sourceYear : null,
    }
  }
  return { items: [], sourceYear: null }
}

const toNumber = (value: string | number | null | undefined) => {
  if (typeof value === 'number') {
    return Number.isFinite(value) ? value : 0
  }
  if (value === null || value === undefined) {
    return 0
  }

  // Accept values like "1,234" or full-width digits "１２３４".
  const normalized = String(value)
    .trim()
    .replace(/[，,\s]/g, '')
    .replace(/[０-９]/g, (char) => String(char.charCodeAt(0) - 0xff10))

  const parsed = Number(normalized)
  return Number.isFinite(parsed) ? parsed : 0
}

const buildLineInstructionOrderNo = (lineCode: string) => `LCOST-${String(lineCode || '').trim()}`

const buildLineOrderNo = (partKey: string, suffix?: string) => {
  const timestamp = new Date().toISOString().replace(/[-:.TZ]/g, '').slice(0, 14)
  return `LINE-${partKey}-${suffix ?? timestamp}`
}

const formatBranchNo = (branchNo: string): string => {
  const stripped = String(branchNo || '').replace(/^[A-Za-z]+/, '').replace(/^0+/, '')
  if (!stripped) return String(branchNo || '')
  return String(parseInt(stripped, 10)).padStart(2, '0')
}

const buildOrderBranchMasterId = (orderNo: string, branchNo: string): string => {
  const normalizedOrderNo = String(orderNo || '').trim()
  const normalizedBranchNo = formatBranchNo(branchNo)
  return normalizedOrderNo && normalizedBranchNo ? `${normalizedOrderNo}-${normalizedBranchNo}` : normalizedOrderNo
}

const buildOrderBranchMasterIdLegacy = (orderNo: string, branchNo: string): string => {
  const normalizedOrderNo = String(orderNo || '').trim()
  const stripped = String(branchNo || '').replace(/^[A-Za-z]+/, '').replace(/^0+/, '')
  const legacyBranchNo = stripped || String(branchNo || '').trim()
  return normalizedOrderNo && legacyBranchNo ? `${normalizedOrderNo}-${legacyBranchNo}` : normalizedOrderNo
}

const branchMasterIdKeys = (orderNo: string, branchNo: string): string[] => {
  const normalizedOrderNo = String(orderNo || '').trim()
  return [
    buildOrderBranchMasterId(normalizedOrderNo, branchNo),
    buildOrderBranchMasterIdLegacy(normalizedOrderNo, branchNo),
    `${normalizedOrderNo}-${String(branchNo || '').trim()}`,
  ]
    .map((value) => String(value || '').trim())
    .filter((value, index, all) => value.length > 0 && value !== normalizedOrderNo && all.indexOf(value) === index)
}

const isOrderCostItem = (item: { master_type?: string | null }) => {
  const masterType = String(item.master_type || '').trim()
  return !masterType || masterType === '指令原価'
}

/** 枝番00は工賃（数量は工数）。それ以外の構成パーツ数量を原価に掛ける。 */
const constituentPartQuantity = (branch: Pick<BranchOption, 'branch_no' | 'bom_quantity'> | null): number => {
  if (!branch) return 1
  if (String(branch.branch_no || '') === '00') return 1
  const qty = Number(branch.bom_quantity)
  if (!Number.isFinite(qty) || qty <= 0) return 1
  return qty
}

/** 枝番はその指令BOMの1部品。明細の part_key か、枝番付き master_id で所属を判定する。 */
const itemBelongsToBranch = (
  item: { master_type?: string | null; master_id?: string | null; part_key?: string | null },
  orderNo: string,
  branch: { branch_no: string; part_key: string }
) => {
  if (!isOrderCostItem(item)) return false
  const masterId = String(item.master_id || '').trim()
  const partKey = String(item.part_key || '').trim()
  const branchPartKey = String(branch.part_key || '').trim()
  if (masterId && branchMasterIdKeys(orderNo, branch.branch_no).includes(masterId)) return true
  if (branchPartKey && partKey === branchPartKey) return true
  return false
}

/** L指令の明細は枝番付き master_id、または従来の部品キーで所属を判定する。 */
const itemBelongsToLinePart = (
  item: { master_type?: string | null; master_id?: string | null; part_key?: string | null },
  lineCode: string,
  branch: { branch_no: string; part_key: string }
) => {
  const masterType = String(item.master_type || '').trim()
  if (masterType && masterType !== 'ライン原価') return false
  const masterId = String(item.master_id || '').trim()
  const partKey = String(item.part_key || '').trim()
  const branchPartKey = String(branch.part_key || '').trim()
  if (masterId && branchMasterIdKeys(lineCode, branch.branch_no).includes(masterId)) return true
  if (branchPartKey && (partKey === branchPartKey || masterId === branchPartKey)) return true
  return false
}

export default function WorkOrderCostPage() {
  const [workOrders, setWorkOrders] = useState<WorkOrderOption[]>([])
  const [selectedWorkOrderId, setSelectedWorkOrderId] = useState('')
  const [isLoading, setIsLoading] = useState(false)
  const [error, setError] = useState<string | null>(null)
  const [laborCost, setLaborCost] = useState('0')
  const [laborIndirectCost, setLaborIndirectCost] = useState('0')
  const [partRows, setPartRows] = useState<PartRow[]>([createPartRow()])
  const [sortColumn, setSortColumn] = useState<string>('order_no')
  const [sortDirection, setSortDirection] = useState<'asc' | 'desc'>('asc')
  const [searchingRowId, setSearchingRowId] = useState<string | null>(null)
  const [searchResults, setSearchResults] = useState<{[key: string]: Product[]}>({})
  const [isSearching, setIsSearching] = useState(false)
  const [calculatedPartOptions, setCalculatedPartOptions] = useState<
    Array<{ part_key: string; part_name: string; product_code: string; model_name?: string }>
  >([])
  const [calculatedPartSelected, setCalculatedPartSelected] = useState<string[]>([])
  const [calculatedPartListOpen, setCalculatedPartListOpen] = useState(false)
  const [calculatedPartFilter, setCalculatedPartFilter] = useState('')
  const [calculatedPartListLoading, setCalculatedPartListLoading] = useState(false)
  const [calculatedPartNotice, setCalculatedPartNotice] = useState<string | null>(null)
  const [calculatedPartBusy, setCalculatedPartBusy] = useState(false)
  const timersRef = useRef<Record<string, number>>({})
  const [mode, setMode] = useState<'order' | 'line' | 'parts'>('order')

  useEffect(() => {
    if (mode !== 'order') return
    let cancelled = false
    const load = async () => {
      setCalculatedPartListLoading(true)
      try {
        const res = await fetch('/api/heater/parts-master/calculated-cost?list=1')
        const data = await res.json().catch(() => [])
        if (cancelled) return
        setCalculatedPartOptions(Array.isArray(data) ? data : [])
      } catch (err) {
        console.error('計算済みパーツ一覧の取得エラー', err)
        if (!cancelled) setCalculatedPartOptions([])
      } finally {
        if (!cancelled) setCalculatedPartListLoading(false)
      }
    }
    void load()
    return () => {
      cancelled = true
    }
  }, [mode])

  const filteredCalculatedPartOptions = useMemo(() => {
    const query = calculatedPartFilter.trim().toLowerCase()
    if (!query) return calculatedPartOptions
    return calculatedPartOptions.filter((option) =>
      option.part_key.toLowerCase().includes(query) ||
      option.part_name.toLowerCase().includes(query) ||
      option.product_code.toLowerCase().includes(query) ||
      String(option.model_name || '').toLowerCase().includes(query)
    )
  }, [calculatedPartOptions, calculatedPartFilter])

  const selectedCalculatedPartLabels = useMemo(
    () =>
      calculatedPartSelected.map((partKey) => {
        const option = calculatedPartOptions.find((row) => row.part_key === partKey)
        return {
          partKey,
          partName: option?.part_name || partKey,
          modelName: option?.model_name || '',
        }
      }),
    [calculatedPartOptions, calculatedPartSelected]
  )
  const [fiscalYear, setFiscalYear] = useState(getCurrentFiscalYear)
  const [heaterModels, setHeaterModels] = useState<
    Array<{ model: string; name: string | null }>
  >([])
  const [selectedHeaterModel, setSelectedHeaterModel] = useState('')
  const [partsCostLoading, setPartsCostLoading] = useState(false)
  const [partsCostError, setPartsCostError] = useState<string | null>(null)
  const [modelBomParts, setModelBomParts] = useState<
    Array<{
      part_key: string
      part_name: string | null
      product_code: string | null
      part_group: string
      sort_order: number
      bom_quantity: number
      unit_cost: number
      material_cost: number
      labor_cost: number
      indirect_cost: number
      subtotal: number
    }>
  >([])
  const [modelBomGroupDefs, setModelBomGroupDefs] = useState<BomGroupDefinition[]>([])
  const [modelProductCategory, setModelProductCategory] = useState('')
  const [groupDefsLoading, setGroupDefsLoading] = useState(false)
  const [newGroupNameInput, setNewGroupNameInput] = useState('')
  const [groupNameSaving, setGroupNameSaving] = useState<string | null>(null)
  const [collapsedPartGroups, setCollapsedPartGroups] = useState<Record<string, boolean>>({})
  const [backfillingGroups, setBackfillingGroups] = useState(false)
  const [updatingPartGroupKey, setUpdatingPartGroupKey] = useState<string | null>(null)
  const [groupEditMode, setGroupEditMode] = useState(false)
  const [showUncategorizedOnly, setShowUncategorizedOnly] = useState(false)
  const [selectedBulkPartKeys, setSelectedBulkPartKeys] = useState<Set<string>>(() => new Set())
  const [bulkGroupTarget, setBulkGroupTarget] = useState('')
  const [bulkGroupUpdating, setBulkGroupUpdating] = useState(false)
  const [editingGroupNames, setEditingGroupNames] = useState<Record<string, string>>({})
  const [deletingBomPartKey, setDeletingBomPartKey] = useState<string | null>(null)
  const [modelBomGrandTotal, setModelBomGrandTotal] = useState(0)
  const [realtimeCostActive, setRealtimeCostActive] = useState(false)
  const [realtimeCostLoading, setRealtimeCostLoading] = useState(false)
  const [realtimeCostCandidates, setRealtimeCostCandidates] = useState<
    Array<{
      id: string
      target_type: string
      target_code: string
      target_name: string
      fiscal_year_label: string
      st_minutes: number
      labor_cost: number
      indirect_cost: number
      annual_completed_qty: number
      formula: string
      relation: string
      relation_label: string
      spec_key?: string
      spec_label?: string
      applied_label: string
      note: string | null
      work_groups: Array<{ work_group_code: string; work_group_name: string; avg_st_minutes: number }>
    }>
  >([])
  const [selectedRealtimeCostId, setSelectedRealtimeCostId] = useState<string | null>(null)
  const [realtimeCostPanelOpen, setRealtimeCostPanelOpen] = useState(false)
  const [realtimeCostNotice, setRealtimeCostNotice] = useState<string | null>(null)
  const [manualStInput, setManualStInput] = useState('')
  const [realtimeCostSaving, setRealtimeCostSaving] = useState(false)
  const [realtimeCostPersisted, setRealtimeCostPersisted] = useState(false)
  const [realtimeCostInfo, setRealtimeCostInfo] = useState<{
    st_minutes: number
    labor_cost: number
    indirect_cost: number
    formula: string
    fiscal_year_label: string | null
    note: string | null
    applied_label: string | null
    work_groups: Array<{ work_group_code: string; work_group_name: string; avg_st_minutes: number }>
    sources: Array<{ target_type: string; target_code: string; minutes: number; note: string | null }>
  } | null>(null)
  const [showNewBomPartForm, setShowNewBomPartForm] = useState(false)
  const [newBomPartSaving, setNewBomPartSaving] = useState(false)
  const [newBomPart, setNewBomPart] = useState({
    part_key: '',
    part_name: '',
    product_code: '',
    spec: '',
    quantity: 1,
    cost_price: 0,
    part_group: '',
  })
  const [partsReturnModel, setPartsReturnModel] = useState('')
  const [partsReturnFrom, setPartsReturnFrom] = useState<'parts' | 'bom'>('parts')
  const [modelCostImportFile, setModelCostImportFile] = useState<File | null>(null)
  const [modelCostImporting, setModelCostImporting] = useState(false)
  const [modelCostImportResult, setModelCostImportResult] = useState<string | null>(null)
  const [partsMaster, setPartsMaster] = useState<Product[]>([])
  const [lineMasters, setLineMasters] = useState<LineMaster[]>([])
  const [lineMastersReady, setLineMastersReady] = useState(false)
  const [selectedLineId, setSelectedLineId] = useState('')
  const [selectedPartKey, setSelectedPartKey] = useState('')
  const [lineProducedByPart, setLineProducedByPart] = useState<Record<string, number>>({})
  const [lineInstructionItems, setLineInstructionItems] = useState<
    Array<{
      master_type?: string | null
      master_id?: string | null
      part_key?: string | null
      material_cost?: number | string | null
      indirect_cost?: number | string | null
      labor_cost?: number | string | null
      component_name?: string | null
      product_code?: string | null
      part_name?: string | null
      spec?: string | null
      quantity?: number | string | null
      unit_price?: number | string | null
      cost_type?: string | null
    }>
  >([])
  const [lineCostSourceYear, setLineCostSourceYear] = useState<number | null>(null)
  const [branchOptions, setBranchOptions] = useState<BranchOption[]>([])
  const [selectedBranchId, setSelectedBranchId] = useState('')
  const [importFile, setImportFile] = useState<File | null>(null)
  const [importSheet, setImportSheet] = useState('')
  const [importSheetNames, setImportSheetNames] = useState<string[]>([])
  const [importRange, setImportRange] = useState('')
  const [excelPreview, setExcelPreview] = useState<{
    columns: string[]
    rows: { row: number; cells: string[] }[]
    truncated_rows: boolean
    truncated_cols: boolean
  } | null>(null)
  const [isPreviewing, setIsPreviewing] = useState(false)
  const previewGridRef = useRef<HTMLDivElement>(null)
  const previewAnchorRef = useRef<{ row: number; col: number } | null>(null)
  const previewCurrentRef = useRef<{ row: number; col: number } | null>(null)
  const excelPreviewRef = useRef(excelPreview)
  excelPreviewRef.current = excelPreview
  const excelRangeSelection = useMemo(() => parseExcelRange(importRange).range, [importRange])
  const [isImporting, setIsImporting] = useState(false)
  const [excelAnalyzeNote, setExcelAnalyzeNote] = useState('')
  const [excelDrafts, setExcelDrafts] = useState<
    Array<{
      material_name: string
      spec: string
      quantity: number
      product_code: string
      product_name: string
      unit_price: number
      material_cost: number
      indirect_cost: number
      status: 'matched' | 'choose' | 'unmatched'
      candidates: Array<{ product_code: string; name: string; spec: string; cost_price: number }>
    }>
  >([])
  const [isBulkUpdatingUnitPrice, setIsBulkUpdatingUnitPrice] = useState(false)
  const [monthlyLineMinutes, setMonthlyLineMinutes] = useState<Record<string, number>>({})
  const [monthlyOrderMinutes, setMonthlyOrderMinutes] = useState<number | null>(null)
  const [plannedPartQty, setPlannedPartQty] = useState<number | null>(null)
  const [plannedPartQtyMeta, setPlannedPartQtyMeta] = useState<{
    plan_fiscal_year: string | null
    total_plan_qty: number
    model_count: number
  } | null>(null)
  const [reusePastCost, setReusePastCost] = useState(false)
  const [sourceWorkOrderId, setSourceWorkOrderId] = useState('')
  const [pastCostOptions, setPastCostOptions] = useState<
    Array<{
      work_order_id: string
      order_no: string
      product_name: string | null
      model: string | null
      bom_model: string | null
      cost_mode: string | null
      total_cost: number
      updated_at: string | null
    }>
  >([])
  const [pastCostsLoading, setPastCostsLoading] = useState(false)

  useEffect(() => {
    if (mode !== 'line') return
    const loadMonthlyLineMinutes = async () => {
      try {
        const res = await fetch('/api/work-reports/aggregations/monthly?category=line&all=1')
        if (!res.ok) return
        const data = (await res.json()) as Record<string, MonthlyDurationRow[]>
        const map: Record<string, number> = {}
        for (const [lineCode, rows] of Object.entries(data)) {
          map[lineCode] = getMonthMinutes(rows)
        }
        setMonthlyLineMinutes(map)
      } catch (err) {
        console.error('月別L指令実績の取得エラー:', err)
      }
    }
    loadMonthlyLineMinutes()
  }, [mode])

  useEffect(() => {
    if (mode !== 'parts') return
    fetch('/api/heater/models')
      .then((r) => r.json())
      .then((d) => setHeaterModels(Array.isArray(d) ? d : []))
      .catch(() => setHeaterModels([]))
  }, [mode])

  const selectableGroupNames = useMemo(() => {
    const names = modelBomGroupDefs.map((g) => g.group_name)
    return names.length > 0 ? names : ['発生機上段', '発生機下段', '工費', '梱包']
  }, [modelBomGroupDefs])

  const loadModelBomGroupDefs = async (modelCode: string) => {
    if (!modelCode) {
      setModelBomGroupDefs([])
      setModelProductCategory('')
      return
    }
    setGroupDefsLoading(true)
    try {
      const res = await fetch(
        `/api/heater/bom/groups?model=${encodeURIComponent(modelCode)}`
      )
      const json = await res.json()
      if (!res.ok || json.error) {
        throw new Error(json.error || 'グループ定義の取得に失敗しました')
      }
      setModelBomGroupDefs(Array.isArray(json.groups) ? json.groups : [])
      setModelProductCategory(String(json.product_category || ''))
      setBulkGroupTarget((prev) => {
        const names = (json.groups || []).map((g: BomGroupDefinition) => g.group_name)
        if (prev && names.includes(prev)) return prev
        return names[0] || '発生機上段'
      })
      setNewBomPart((prev) => ({
        ...prev,
        part_group: prev.part_group && (json.groups || []).some((g: BomGroupDefinition) => g.group_name === prev.part_group)
          ? prev.part_group
          : (json.groups?.[0]?.group_name || '発生機上段'),
      }))
    } catch (e) {
      setPartsCostError(e instanceof Error ? e.message : 'グループ定義の取得に失敗しました')
      setModelBomGroupDefs([])
    } finally {
      setGroupDefsLoading(false)
    }
  }

  const loadModelBomParts = async (modelCode: string) => {
    if (!modelCode) {
      setModelBomParts([])
      setModelBomGrandTotal(0)
      setRealtimeCostActive(false)
      setRealtimeCostInfo(null)
      setRealtimeCostCandidates([])
      setSelectedRealtimeCostId(null)
      setRealtimeCostPanelOpen(false)
      setRealtimeCostNotice(null)
      setManualStInput('')
      setRealtimeCostPersisted(false)
      return
    }
    setPartsCostLoading(true)
    setPartsCostError(null)
    setRealtimeCostActive(false)
    setRealtimeCostInfo(null)
    setRealtimeCostCandidates([])
    setSelectedRealtimeCostId(null)
    setRealtimeCostPanelOpen(false)
    setRealtimeCostNotice(null)
    setManualStInput('')
    setRealtimeCostPersisted(false)
    try {
      await loadModelBomGroupDefs(modelCode)
      const res = await fetch(
        `/api/heater/bom/cost-breakdown?model=${encodeURIComponent(modelCode)}`
      )
      const json = await res.json()
      if (!res.ok || json.error) throw new Error(json.error || '機種パーツ一覧の取得に失敗しました')
      const sections = Array.isArray(json.sections) ? json.sections : []
      setModelBomParts(
        sections.map((s: any) => ({
          part_key: String(s.part_key || ''),
          part_name: s.part_name ?? null,
          product_code: s.product_code ?? null,
          part_group: String(s.part_group || UNCATEGORIZED_BOM_GROUP),
          sort_order: Number(s.sort_order || 0),
          bom_quantity: Number(s.bom_quantity || 0),
          unit_cost: Number(s.unit_cost || 0),
          material_cost: Number(s.material_cost || 0),
          labor_cost: Number(s.labor_cost || 0),
          indirect_cost: Number(s.indirect_cost || 0),
          subtotal: Number(s.subtotal || 0),
        }))
      )
      if (Array.isArray(json.groups) && json.groups.length > 0) {
        setModelBomGroupDefs(json.groups)
      }
      setModelBomGrandTotal(Number(json.grand_total || 0))
      setShowNewBomPartForm(sections.length === 0)
      try {
        const savedRes = await fetch(
          `/api/heater/models/realtime-cost?model=${encodeURIComponent(modelCode)}&saved=1`
        )
        const savedJson = await savedRes.json()
        if (savedRes.ok && savedJson?.saved) {
          applySavedRealtimeCost(savedJson.saved)
          if (savedJson.saved.target_type === 'manual') {
            setManualStInput(String(savedJson.saved.st_minutes || ''))
          }
        }
      } catch {
        // 帳票用の保存値がなくても BOM 表示は継続
      }
    } catch (e) {
      setPartsCostError(e instanceof Error ? e.message : '機種パーツ一覧の取得に失敗しました')
      setModelBomParts([])
      setModelBomGrandTotal(0)
    } finally {
      setPartsCostLoading(false)
    }
  }

  const isLaborFeePartRow = (row: {
    part_key: string
    part_name: string | null
    product_code: string | null
  }) => {
    const labels = [row.part_key, row.part_name, row.product_code]
      .map((v) => String(v || '').trim().toLowerCase().replace(/\s+/g, ''))
      .filter(Boolean)
    return labels.some(
      (v) =>
        v === '工費' ||
        v === '工賃' ||
        v.includes('工費') ||
        v.includes('工賃')
    )
  }

  const applySavedRealtimeCost = (saved: {
    st_minutes?: number
    labor_cost?: number
    indirect_cost?: number
    formula?: string | null
    fiscal_year_label?: string | null
    note?: string | null
    applied_label?: string | null
    target_type?: string | null
    target_code?: string | null
  }) => {
    setRealtimeCostInfo({
      st_minutes: Number(saved.st_minutes || 0),
      labor_cost: Number(saved.labor_cost || 0),
      indirect_cost: Number(saved.indirect_cost || 0),
      formula: String(saved.formula || ''),
      fiscal_year_label: saved.fiscal_year_label || null,
      note: saved.note || null,
      applied_label: saved.applied_label || null,
      work_groups: [],
      sources: [
        {
          target_type: String(saved.target_type || ''),
          target_code: String(saved.target_code || ''),
          minutes: Number(saved.st_minutes || 0),
          note: saved.note || null,
        },
      ],
    })
    setRealtimeCostActive(true)
    setRealtimeCostPersisted(true)
  }

  const applyRealtimeCostCandidate = async (candidate: (typeof realtimeCostCandidates)[number]) => {
    if (!selectedHeaterModel) {
      setPartsCostError('機種を選択してください')
      return
    }
    setSelectedRealtimeCostId(candidate.id)
    setRealtimeCostInfo({
      st_minutes: Number(candidate.st_minutes || 0),
      labor_cost: Number(candidate.labor_cost || 0),
      indirect_cost: Number(candidate.indirect_cost || 0),
      formula: String(candidate.formula || ''),
      fiscal_year_label: candidate.fiscal_year_label || null,
      note: candidate.note,
      applied_label: candidate.applied_label || null,
      work_groups: Array.isArray(candidate.work_groups) ? candidate.work_groups : [],
      sources: [
        {
          target_type: candidate.target_type,
          target_code: candidate.target_code,
          minutes: Number(candidate.st_minutes || 0),
          note: candidate.note,
        },
      ],
    })
    setRealtimeCostActive(true)
    setRealtimeCostSaving(true)
    setPartsCostError(null)
    try {
      const res = await fetch('/api/heater/models/realtime-cost', {
        method: 'POST',
        headers: { 'Content-Type': 'application/json' },
        body: JSON.stringify({
          model: selectedHeaterModel,
          st_minutes: candidate.st_minutes,
          labor_cost: candidate.labor_cost,
          indirect_cost: candidate.indirect_cost,
          applied_label: candidate.applied_label,
          formula: candidate.formula,
          fiscal_year_label: candidate.fiscal_year_label,
          target_type: candidate.target_type,
          target_code: candidate.target_code,
          note: candidate.note,
        }),
      })
      const json = await res.json()
      if (!res.ok || json.error) {
        throw new Error(json.error || 'リアルタイム原価の保存に失敗しました')
      }
      setRealtimeCostPersisted(true)
    } catch (e) {
      setRealtimeCostPersisted(false)
      setPartsCostError(
        e instanceof Error
          ? `${e.message}（画面には反映していますが、原価帳票にはまだ保存されていません）`
          : 'リアルタイム原価の保存に失敗しました'
      )
    } finally {
      setRealtimeCostSaving(false)
    }
  }

  const handleApplyRealtimeCost = async () => {
    if (!selectedHeaterModel) {
      setPartsCostError('機種を選択してください')
      return
    }

    setRealtimeCostLoading(true)
    setPartsCostError(null)
    try {
      const res = await fetch(
        `/api/heater/models/realtime-cost?model=${encodeURIComponent(selectedHeaterModel)}`
      )
      const json = await res.json()
      if (!res.ok || json.error) {
        throw new Error(json.error || '平均STがある工程の取得に失敗しました')
      }
      const candidates: Array<(typeof realtimeCostCandidates)[number]> = Array.isArray(
        json.candidates
      )
        ? json.candidates
        : []
      setRealtimeCostCandidates(candidates)
      const hasMatchingAverageSt = candidates.some((c) => c.relation !== 'other')
      setRealtimeCostPanelOpen(true)
      setRealtimeCostNotice(hasMatchingAverageSt ? null : String(json.notice || '該当する平均STがありません。平均STを入力してください。'))
      if (json.saved?.target_type === 'manual') {
        setManualStInput(String(json.saved.st_minutes || ''))
      }
      if (json.saved) {
        applySavedRealtimeCost(json.saved)
        const match = candidates.find(
          (c) =>
            c.target_type === json.saved.target_type &&
            c.target_code === json.saved.target_code &&
            Number(c.st_minutes || 0) === Number(json.saved.st_minutes || 0)
        )
        setSelectedRealtimeCostId(match?.id || (json.saved.target_type === 'manual' ? `manual:${selectedHeaterModel}` : null))
      } else {
        setSelectedRealtimeCostId(null)
        setRealtimeCostActive(false)
        setRealtimeCostInfo(null)
        setRealtimeCostPersisted(false)
      }
    } catch (e) {
      setRealtimeCostPanelOpen(false)
      setRealtimeCostNotice(null)
      setRealtimeCostActive(false)
      setRealtimeCostInfo(null)
      setRealtimeCostCandidates([])
      setPartsCostError(e instanceof Error ? e.message : '平均STがある工程の取得に失敗しました')
    } finally {
      setRealtimeCostLoading(false)
    }
  }

  const applyManualAverageSt = async () => {
    if (!selectedHeaterModel) {
      setPartsCostError('機種を選択してください')
      return
    }
    const quote = quoteLaborFromStMinutes(Number(manualStInput), fiscalYear)
    if (quote.st_minutes <= 0) {
      setPartsCostError('平均ST（分/台）を入力してください')
      return
    }
    const fiscalYearLabel = formatFiscalYearLabel(fiscalYear)
    await applyRealtimeCostCandidate({
      id: `manual:${selectedHeaterModel}:${quote.st_minutes}`,
      target_type: 'manual',
      target_code: selectedHeaterModel,
      target_name: selectedHeaterModel,
      fiscal_year_label: fiscalYearLabel,
      st_minutes: quote.st_minutes,
      labor_cost: quote.labor_cost,
      indirect_cost: quote.indirect_cost,
      annual_completed_qty: 0,
      formula: quote.formula,
      relation: 'manual',
      relation_label: '手入力',
      applied_label: `手入力 平均ST ${quote.st_minutes.toLocaleString('ja-JP')}分`,
      note: `${fiscalYearLabel}の工費間接費率で算出（工程管理に該当する平均STがないため手入力）`,
      work_groups: [],
    })
  }

  const clearRealtimeCost = () => {
    setRealtimeCostActive(false)
    setRealtimeCostInfo(null)
    setSelectedRealtimeCostId(null)
  }

  const manualStQuote = quoteLaborFromStMinutes(Number(manualStInput), fiscalYear)
  const manualIndirectPercent = Math.round(laborIndirectRateForFiscalYear(fiscalYear) * 100)
  const modelHasOwnAverageSt = realtimeCostCandidates.some(
    (candidate) => candidate.relation === 'self' && candidate.target_code === selectedHeaterModel
  )
  const showManualAverageSt = realtimeCostPanelOpen && !modelHasOwnAverageSt

  const displayModelBomParts = useMemo(() => {
    if (!realtimeCostActive || !realtimeCostInfo) return modelBomParts
    const labor = Number(realtimeCostInfo.labor_cost || 0)
    const laborIndirect = Number(realtimeCostInfo.indirect_cost || 0)
    const firstLaborKey = modelBomParts.find(isLaborFeePartRow)?.part_key
    if (!firstLaborKey) return modelBomParts
    return modelBomParts.map((row) => {
      if (!isLaborFeePartRow(row)) return row
      const material = Number(row.material_cost || 0)
      const isPrimary = row.part_key === firstLaborKey
      const nextLabor = isPrimary ? labor : 0
      const nextIndirect = isPrimary ? laborIndirect : 0
      const subtotal = material + nextLabor + nextIndirect
      const qty = Number(row.bom_quantity || 0)
      return {
        ...row,
        labor_cost: nextLabor,
        indirect_cost: nextIndirect,
        subtotal,
        unit_cost: qty > 0 ? subtotal / qty : subtotal,
      }
    })
  }, [modelBomParts, realtimeCostActive, realtimeCostInfo])

  const appliedLaborIndirectPercent = Math.round(
    laborIndirectRateForFiscalYear(
      parseFiscalYearLabel(realtimeCostInfo?.fiscal_year_label) ?? fiscalYear
    ) * 100
  )

  const displayModelBomGrandTotal = useMemo(() => {
    if (!realtimeCostActive || !realtimeCostInfo) return modelBomGrandTotal
    const labor = Number(realtimeCostInfo.labor_cost || 0)
    const laborIndirect = Number(realtimeCostInfo.indirect_cost || 0)
    const hasLaborRow = modelBomParts.some(isLaborFeePartRow)
    if (hasLaborRow) {
      return displayModelBomParts.reduce((sum, row) => sum + Number(row.subtotal || 0), 0)
    }
    return Number(modelBomGrandTotal || 0) + labor + laborIndirect
  }, [displayModelBomParts, modelBomGrandTotal, modelBomParts, realtimeCostActive, realtimeCostInfo])

  const uncategorizedPartCount = useMemo(
    () => displayModelBomParts.filter((row) => row.part_group === UNCATEGORIZED_BOM_GROUP).length,
    [displayModelBomParts]
  )

  const filteredDisplayModelBomParts = useMemo(() => {
    if (!showUncategorizedOnly) return displayModelBomParts
    return displayModelBomParts.filter((row) => row.part_group === UNCATEGORIZED_BOM_GROUP)
  }, [displayModelBomParts, showUncategorizedOnly])

  const groupedModelBomParts = useMemo(() => {
    const bucket = new Map<string, typeof filteredDisplayModelBomParts>()
    for (const row of filteredDisplayModelBomParts) {
      const groupName = row.part_group || UNCATEGORIZED_BOM_GROUP
      const list = bucket.get(groupName) ?? []
      list.push(row)
      bucket.set(groupName, list)
    }

    const orderedNames = [
      ...selectableGroupNames.filter((name) => bucket.has(name)),
      ...(bucket.has(UNCATEGORIZED_BOM_GROUP) ? [UNCATEGORIZED_BOM_GROUP] : []),
      ...[...bucket.keys()].filter(
        (name) => !selectableGroupNames.includes(name) && name !== UNCATEGORIZED_BOM_GROUP
      ),
    ]

    return orderedNames.map((name) => {
      const parts = bucket.get(name) ?? []
      return {
        name,
        parts,
        subtotal: parts.reduce((sum, row) => sum + Number(row.subtotal || 0), 0),
        material_total: parts.reduce((sum, row) => sum + Number(row.material_cost || 0), 0),
        labor_total: parts.reduce((sum, row) => sum + Number(row.labor_cost || 0), 0),
        indirect_total: parts.reduce((sum, row) => sum + Number(row.indirect_cost || 0), 0),
      }
    })
  }, [filteredDisplayModelBomParts, selectableGroupNames])

  const partGroupOptions = useMemo(
    () => [...selectableGroupNames, UNCATEGORIZED_BOM_GROUP],
    [selectableGroupNames]
  )

  const togglePartGroupCollapsed = (groupName: string) => {
    setCollapsedPartGroups((prev) => ({
      ...prev,
      [groupName]: !prev[groupName],
    }))
  }

  const handleBackfillPartGroups = async () => {
    if (!selectedHeaterModel) {
      setPartsCostError('機種を選択してください')
      return
    }
    setBackfillingGroups(true)
    setPartsCostError(null)
    try {
      const res = await fetch(
        `/api/heater/bom/backfill-groups?model=${encodeURIComponent(selectedHeaterModel)}`,
        { method: 'POST' }
      )
      const json = await res.json()
      if (!res.ok || json.error) {
        throw new Error(json.error || 'グループ自動設定に失敗しました')
      }
      await loadModelBomParts(selectedHeaterModel)
      setModelCostImportResult(
        `グループ自動設定: ${json.updated ?? 0}件更新（全${json.total ?? 0}件）`
      )
    } catch (e) {
      setPartsCostError(e instanceof Error ? e.message : 'グループ自動設定に失敗しました')
    } finally {
      setBackfillingGroups(false)
    }
  }

  const savePartGroup = async (partKey: string, partGroup: string) => {
    const res = await fetch('/api/heater/bom', {
      method: 'PUT',
      headers: { 'Content-Type': 'application/json' },
      body: JSON.stringify({
        model: selectedHeaterModel,
        part_key: partKey,
        part_group: partGroup,
      }),
    })
    const json = await res.json().catch(() => ({}))
    if (!res.ok || json.error) {
      throw new Error(json.error || 'グループ更新に失敗しました')
    }
  }

  const handleUpdatePartGroup = async (partKey: string, partGroup: string) => {
    if (!selectedHeaterModel || !partKey) return
    setUpdatingPartGroupKey(partKey)
    setPartsCostError(null)
    try {
      await savePartGroup(partKey, partGroup)
      setModelBomParts((prev) =>
        prev.map((row) =>
          row.part_key === partKey ? { ...row, part_group: partGroup } : row
        )
      )
    } catch (e) {
      setPartsCostError(e instanceof Error ? e.message : 'グループ更新に失敗しました')
    } finally {
      setUpdatingPartGroupKey(null)
    }
  }

  const handleBulkUpdatePartGroup = async () => {
    if (!selectedHeaterModel || selectedBulkPartKeys.size === 0) {
      setPartsCostError('一括変更するパーツを選択してください')
      return
    }
    setBulkGroupUpdating(true)
    setPartsCostError(null)
    try {
      const keys = [...selectedBulkPartKeys]
      for (const partKey of keys) {
        await savePartGroup(partKey, bulkGroupTarget)
      }
      setModelBomParts((prev) =>
        prev.map((row) =>
          selectedBulkPartKeys.has(row.part_key)
            ? { ...row, part_group: bulkGroupTarget }
            : row
        )
      )
      setSelectedBulkPartKeys(new Set())
      setModelCostImportResult(`${keys.length}件のグループを「${bulkGroupTarget}」に変更しました`)
    } catch (e) {
      setPartsCostError(e instanceof Error ? e.message : '一括グループ変更に失敗しました')
    } finally {
      setBulkGroupUpdating(false)
    }
  }

  const toggleBulkPartSelection = (partKey: string) => {
    setSelectedBulkPartKeys((prev) => {
      const next = new Set(prev)
      if (next.has(partKey)) next.delete(partKey)
      else next.add(partKey)
      return next
    })
  }

  const toggleSelectAllVisibleParts = () => {
    const visibleKeys = filteredDisplayModelBomParts.map((row) => row.part_key)
    const allSelected = visibleKeys.every((key) => selectedBulkPartKeys.has(key))
    setSelectedBulkPartKeys((prev) => {
      const next = new Set(prev)
      if (allSelected) {
        visibleKeys.forEach((key) => next.delete(key))
      } else {
        visibleKeys.forEach((key) => next.add(key))
      }
      return next
    })
  }

  const handleAddBomGroupName = async () => {
    if (!selectedHeaterModel) return
    const name = newGroupNameInput.trim()
    if (!name) {
      setPartsCostError('グループ名を入力してください')
      return
    }
    if (name === UNCATEGORIZED_BOM_GROUP) {
      setPartsCostError('「未分類」は追加できません')
      return
    }
    setGroupNameSaving('__new__')
    setPartsCostError(null)
    try {
      const res = await fetch('/api/heater/bom/groups', {
        method: 'POST',
        headers: { 'Content-Type': 'application/json' },
        body: JSON.stringify({ model: selectedHeaterModel, group_name: name }),
      })
      const json = await res.json()
      if (!res.ok || json.error) throw new Error(json.error || 'グループ追加に失敗しました')
      setNewGroupNameInput('')
      await loadModelBomGroupDefs(selectedHeaterModel)
    } catch (e) {
      setPartsCostError(e instanceof Error ? e.message : 'グループ追加に失敗しました')
    } finally {
      setGroupNameSaving(null)
    }
  }

  const handleRenameBomGroupName = async (oldName: string) => {
    if (!selectedHeaterModel) return
    const newName = String(editingGroupNames[oldName] ?? oldName).trim()
    if (!newName || newName === oldName) return
    setGroupNameSaving(oldName)
    setPartsCostError(null)
    try {
      const res = await fetch('/api/heater/bom/groups', {
        method: 'PUT',
        headers: { 'Content-Type': 'application/json' },
        body: JSON.stringify({
          model: selectedHeaterModel,
          old_name: oldName,
          new_name: newName,
        }),
      })
      const json = await res.json()
      if (!res.ok || json.error) throw new Error(json.error || 'グループ名変更に失敗しました')
      setEditingGroupNames((prev) => {
        const next = { ...prev }
        delete next[oldName]
        return next
      })
      await loadModelBomGroupDefs(selectedHeaterModel)
      await loadModelBomParts(selectedHeaterModel)
    } catch (e) {
      setPartsCostError(e instanceof Error ? e.message : 'グループ名変更に失敗しました')
    } finally {
      setGroupNameSaving(null)
    }
  }

  const handleDeleteBomGroupName = async (groupName: string) => {
    if (!selectedHeaterModel) return
    if (
      !confirm(
        `グループ「${groupName}」を削除しますか？\n所属パーツは「未分類」に移動します。`
      )
    ) {
      return
    }
    setGroupNameSaving(groupName)
    setPartsCostError(null)
    try {
      const res = await fetch(
        `/api/heater/bom/groups?model=${encodeURIComponent(selectedHeaterModel)}&group_name=${encodeURIComponent(groupName)}`,
        { method: 'DELETE' }
      )
      const json = await res.json()
      if (!res.ok || json.error) throw new Error(json.error || 'グループ削除に失敗しました')
      await loadModelBomGroupDefs(selectedHeaterModel)
      await loadModelBomParts(selectedHeaterModel)
    } catch (e) {
      setPartsCostError(e instanceof Error ? e.message : 'グループ削除に失敗しました')
    } finally {
      setGroupNameSaving(null)
    }
  }

  const handleRegisterBomPart = async () => {
    if (!selectedHeaterModel) {
      setPartsCostError('機種を選択してください')
      return
    }
    if (!newBomPart.part_key.trim() || !newBomPart.part_name.trim()) {
      setPartsCostError('部品キーと品名は必須です')
      return
    }
    setNewBomPartSaving(true)
    setPartsCostError(null)
    try {
      const partKey = newBomPart.part_key.trim()
      const partRes = await fetch('/api/heater/parts-master', {
        method: 'POST',
        headers: { 'Content-Type': 'application/json' },
        body: JSON.stringify({
          part_key: partKey,
          part_name: newBomPart.part_name.trim(),
          product_code: newBomPart.product_code.trim() || null,
          spec: newBomPart.spec.trim() || null,
          cost_price: Number(newBomPart.cost_price) || 0,
          shelf_no: null,
        }),
      })
      if (!partRes.ok) {
        const errJson = await partRes.json().catch(() => ({}))
        // 既にパーツがある場合は BOM 紐づけのみ続行
        if (!String(errJson.error || '').includes('既に登録')) {
          throw new Error(errJson.error || 'パーツ登録に失敗しました')
        }
      }

      const bomRes = await fetch('/api/heater/bom', {
        method: 'POST',
        headers: { 'Content-Type': 'application/json' },
        body: JSON.stringify({
          model: selectedHeaterModel,
          part_key: partKey,
          quantity: Number(newBomPart.quantity) || 1,
          part_group: newBomPart.part_group,
        }),
      })
      if (!bomRes.ok) {
        const errJson = await bomRes.json().catch(() => ({}))
        throw new Error(errJson.error || 'BOM登録に失敗しました')
      }

      setNewBomPart({
        part_key: '',
        part_name: '',
        product_code: '',
        spec: '',
        quantity: 1,
        cost_price: 0,
        part_group: newBomPart.part_group || selectableGroupNames[0] || '',
      })
      setShowNewBomPartForm(false)
      await loadModelBomParts(selectedHeaterModel)
      // パーツマスタも更新
      const refreshed = await fetch('/api/heater/parts-master')
      if (refreshed.ok) {
        const data = await refreshed.json()
        const mapped = (data || []).map((p: any, i: number) => ({
          id: p.part_key || p.id || p.product_code || `pm-${i}`,
          product_code: p.part_key || p.product_code || '',
          name: p.part_name || p.name || '',
          cost_price: p.cost_price || 0,
        }))
        setPartsMaster(mapped)
      }
    } catch (e) {
      setPartsCostError(e instanceof Error ? e.message : '登録に失敗しました')
    } finally {
      setNewBomPartSaving(false)
    }
  }

  const openPartCostEditor = (partKey: string) => {
    setPartsReturnModel(selectedHeaterModel)
    setPartsReturnFrom('parts')
    setMode('line')
    // 同一パーツの再クリックでも明細を必ず再読込する
    if (selectedPartKey === partKey) {
      setSelectedPartKey('')
      queueMicrotask(() => setSelectedPartKey(partKey))
    } else {
      setSelectedPartKey(partKey)
    }
  }

  const handleDeleteBomPart = async (partKey: string) => {
    if (!selectedHeaterModel || !partKey) return
    if (!confirm(`機種 ${selectedHeaterModel} から部品 ${partKey} を削除しますか？\n（パーツマスタ自体は残ります）`)) {
      return
    }
    setDeletingBomPartKey(partKey)
    setPartsCostError(null)
    try {
      const res = await fetch(
        `/api/heater/bom?model=${encodeURIComponent(selectedHeaterModel)}&part_key=${encodeURIComponent(partKey)}`,
        { method: 'DELETE' }
      )
      const json = await res.json().catch(() => ({}))
      if (!res.ok || json.error) {
        throw new Error(json.error || 'BOM削除に失敗しました')
      }
      await loadModelBomParts(selectedHeaterModel)
    } catch (e) {
      setPartsCostError(e instanceof Error ? e.message : 'BOM削除に失敗しました')
    } finally {
      setDeletingBomPartKey(null)
    }
  }

  const handleImportModelCostExcel = async () => {
    if (!modelCostImportFile) {
      setPartsCostError('Excel / CSV ファイルを選択してください')
      return
    }
    setModelCostImporting(true)
    setPartsCostError(null)
    setModelCostImportResult(null)
    try {
      const fd = new FormData()
      fd.append('file', modelCostImportFile)
      if (selectedHeaterModel) fd.append('model', selectedHeaterModel)
      fd.append('fiscal_year', String(fiscalYear))
      const res = await fetch('/api/heater/bom/import-model-cost', {
        method: 'POST',
        body: fd,
      })
      const json = await res.json()
      if (!res.ok || json.error) {
        throw new Error(json.error || 'Excel取込に失敗しました')
      }
      const msg =
        `取込完了: 明細${json.imported_rows}行 / パーツ${json.parts_count ?? ''}件` +
        `（新規${json.parts_created}・更新${json.parts_updated}） / ` +
        `BOM新規${json.bom_created}・更新${json.bom_updated}` +
        (json.cost_items_imported != null ? ` / 原価明細${json.cost_items_imported}行` : '') +
        (json.error_count ? ` / 警告${json.error_count}件` : '')
      setModelCostImportResult(msg)
      if (Array.isArray(json.errors) && json.errors.length > 0) {
        setPartsCostError(json.errors.slice(0, 5).join('\n'))
      }
      setModelCostImportFile(null)

      const importedModels: string[] = Array.isArray(json.models) ? json.models : []
      const targetModel =
        selectedHeaterModel ||
        importedModels[0] ||
        ''

      // 機種マスタを再読込（CSVの新規機種をドロップダウンへ反映）
      try {
        const modelsRes = await fetch('/api/heater/models')
        if (modelsRes.ok) {
          const modelsData = await modelsRes.json()
          setHeaterModels(Array.isArray(modelsData) ? modelsData : [])
        }
      } catch {
        /* ignore */
      }

      if (targetModel) {
        setSelectedHeaterModel(targetModel)
        await loadModelBomParts(targetModel)
      }

      // 取込後は貼付け画面のキャッシュを捨て、次にパーツクリックしたとき最新明細を読む
      setSelectedPartKey('')
      setPartRows([createPartRow()])

      const refreshed = await fetch('/api/heater/parts-master')
      if (refreshed.ok) {
        const data = await refreshed.json()
        const mapped = (data || []).map((p: any, i: number) => ({
          id: p.part_key || p.id || p.product_code || `pm-${i}`,
          product_code: p.part_key || p.product_code || '',
          name: p.part_name || p.name || '',
          cost_price: p.cost_price || 0,
        }))
        setPartsMaster(mapped)
      }
    } catch (e) {
      setPartsCostError(e instanceof Error ? e.message : 'Excel取込に失敗しました')
    } finally {
      setModelCostImporting(false)
    }
  }

  useEffect(() => {
    if (mode !== 'parts') return
    if (!selectedHeaterModel) {
      setModelBomParts([])
      setModelBomGrandTotal(0)
      setShowNewBomPartForm(false)
      return
    }
    void loadModelBomParts(selectedHeaterModel)
  }, [mode, selectedHeaterModel])

  useEffect(() => {
    // URLクエリから L指令原価を直接開く（BOM画面からの遷移など）
    // useSearchParams は静的生成で落ちるため window から読む
    try {
      const params = new URLSearchParams(window.location.search)
      const modeParam = params.get('mode')
      const partKey = params.get('part_key')?.trim() || ''
      const returnModel = params.get('return_model')?.trim() || ''
      const from = params.get('from')?.trim() || ''
      if (modeParam === 'line' && partKey) {
        setMode('line')
        setSelectedPartKey(partKey)
        if (returnModel) {
          setPartsReturnModel(returnModel)
          setSelectedHeaterModel(returnModel)
        }
        if (from === 'bom') {
          setPartsReturnFrom('bom')
        }
      } else if (modeParam === 'parts') {
        setMode('parts')
        if (returnModel) setSelectedHeaterModel(returnModel)
      }
    } catch {
      // ignore
    }
  }, [])

  useEffect(() => {
    const fetchWorkOrders = async () => {
      setIsLoading(true)
      setError(null)
      try {
        const response = await fetch(`/api/work-orders?fiscal_year=${fiscalYear}&for_select=1`)
        if (!response.ok) throw new Error('D指令の取得に失敗しました')
        const data = await response.json()
        const list = Array.isArray(data) ? (data as WorkOrderOption[]) : []
        setWorkOrders(list)
        setSelectedWorkOrderId((prev) =>
          prev && list.some((order) => order.id === prev) ? prev : ''
        )
      } catch (fetchError) {
        setError(fetchError instanceof Error ? fetchError.message : 'Unknown error')
      } finally {
        setIsLoading(false)
      }
    }

    fetchWorkOrders()
  }, [fiscalYear])

  useEffect(() => {
    if (mode !== 'order') {
      setReusePastCost(false)
      setSourceWorkOrderId('')
      return
    }
    if (!reusePastCost) return
    const loadPastCosts = async () => {
      setPastCostsLoading(true)
      try {
        const res = await fetch('/api/work-order-costs/list')
        if (!res.ok) return
        const data = await res.json()
        setPastCostOptions(
          Array.isArray(data)
            ? data
                .filter((row: any) => row?.work_order_id)
                .map((row: any) => ({
                  work_order_id: String(row.work_order_id),
                  order_no: String(row.order_no || ''),
                  product_name: row.product_name ?? null,
                  model: row.model ?? null,
                  bom_model: row.bom_model ?? null,
                  cost_mode: row.cost_mode ?? null,
                  total_cost: Number(row.total_cost || 0),
                  updated_at: row.updated_at ? String(row.updated_at) : null,
                }))
            : []
        )
      } catch (err) {
        console.error('過去原価一覧の取得エラー:', err)
      } finally {
        setPastCostsLoading(false)
      }
    }
    void loadPastCosts()
  }, [mode, reusePastCost])

  useEffect(() => {
    if (mode !== 'line' || !selectedLineId) {
      setLineProducedByPart({})
      return
    }
    const ac = new AbortController()
    const load = async () => {
      try {
        const res = await fetch(
          `/api/work-reports/part-outputs?line_id=${encodeURIComponent(selectedLineId)}&fiscal_year=${fiscalYear}`,
          { signal: ac.signal }
        )
        if (!res.ok) return
        const data = await res.json()
        if (ac.signal.aborted) return
        setLineProducedByPart(
          data?.produced && typeof data.produced === 'object' ? data.produced : {}
        )
      } catch (err) {
        if ((err as { name?: string })?.name === 'AbortError') return
        console.error('パーツ制作数の取得エラー', err)
      }
    }
    void load()
    return () => ac.abort()
  }, [mode, selectedLineId, fiscalYear])

  // L指令原価: 指令全体の明細を読み、選択パーツの材料行だけを編集する
  useEffect(() => {
    if (mode !== 'line') return

    const ac = new AbortController()
    const toPartRow = (it: any) => ({
      id: it.id || crypto.randomUUID(),
      component_name: it.component_name || '',
      product_code: it.product_code || '',
      part_name: it.part_name || '',
      spec: it.spec || '',
      quantity: String(it.quantity ?? 1),
      unit_price: String(it.unit_price ?? 0),
      material_cost: String(it.material_cost ?? 0),
      labor_cost: String(it.labor_cost ?? 0),
      indirect_cost: String(it.indirect_cost ?? 0),
      cost_type: it.cost_type || '加',
    })
    const restore = async () => {
      const line = lineMasters.find((item) => item.id === selectedLineId) || null
      if (!line) {
        setLineInstructionItems([])
        if (!selectedPartKey) {
          setPartRows([createPartRow()])
          setLineCostSourceYear(null)
          return
        }
        const hasMatchingLine = lineMasters.some(
          (item) =>
            item.part_key === selectedPartKey ||
            (item.part_assignments || []).some((assignment) => assignment.part_key === selectedPartKey)
        )
        // L指令の突合が終わるまで明細は触らない。突合できたら指令側の読込に任せる。
        if (!lineMastersReady || hasMatchingLine) return

        setLaborCost('0')
        setLaborIndirectCost('0')
        try {
          const res = await fetch(
            `/api/work-order-costs/items-by-part-key?part_key=${encodeURIComponent(selectedPartKey)}&fiscal_year=${fiscalYear}`,
            { signal: ac.signal }
          )
          if (!res.ok) {
            setPartRows([createPartRow()])
            setLineCostSourceYear(null)
            return
          }
          const parsed = parseLineCostItemsResponse(await res.json())
          if (ac.signal.aborted) return
          setLineCostSourceYear(parsed.sourceYear)
          setPartRows(
            parsed.items.length > 0
              ? parsed.items.map((item) => ({ ...toPartRow(item), labor_cost: '0' }))
              : [createPartRow()]
          )
        } catch (err) {
          if ((err as { name?: string })?.name === 'AbortError') return
          console.error('L指令なしパーツの読込エラー', err)
          setPartRows([createPartRow()])
          setLineCostSourceYear(null)
        }
        return
      }

      const assignments = line.part_assignments || []
      const assignmentIndex = assignments.findIndex((row) => row.part_key === selectedPartKey)
      const assignment = assignmentIndex >= 0 ? assignments[assignmentIndex] : null
      const branch = assignment
        ? {
            branch_no: String(assignment.branch_no || `B${String(assignmentIndex + 1).padStart(2, '0')}`),
            part_key: assignment.part_key,
          }
        : selectedPartKey
          ? { branch_no: 'B01', part_key: selectedPartKey }
          : null

      let instructionItems: any[] = []
      try {
        const res = await fetch(
          `/api/work-order-costs?order_no=${encodeURIComponent(buildLineInstructionOrderNo(line.line_code))}&fiscal_year=${fiscalYear}`,
          { signal: ac.signal }
        )
        if (res.ok) {
          const data = await res.json()
          instructionItems = Array.isArray(data?.items) ? data.items : []
          if (Number(data?.header?.fiscal_year) === fiscalYear) {
            setLineCostSourceYear(fiscalYear)
          }
        }
      } catch (err) {
        if ((err as { name?: string })?.name === 'AbortError') return
        console.error('L指令原価の読込エラー', err)
      }
      if (ac.signal.aborted) return
      setLineInstructionItems(instructionItems)

      if (!selectedPartKey || !branch) {
        setPartRows([createPartRow()])
        return
      }

      const scoped = instructionItems.filter((item) =>
        itemBelongsToLinePart(item, line.line_code, branch)
      )
      if (scoped.length > 0) {
        setLineCostSourceYear(fiscalYear)
        setPartRows(scoped.map(toPartRow))
        return
      }

      try {
        const res = await fetch(
          `/api/work-order-costs/items-by-part-key?part_key=${encodeURIComponent(selectedPartKey)}&fiscal_year=${fiscalYear}`,
          { signal: ac.signal }
        )
        if (!res.ok) return
        const parsed = parseLineCostItemsResponse(await res.json())
        if (ac.signal.aborted) return
        if (parsed.items.length > 0) {
          setLineCostSourceYear(parsed.sourceYear)
          setPartRows(parsed.items.map(toPartRow))
          return
        }
      } catch (err) {
        if ((err as { name?: string })?.name === 'AbortError') return
        console.error('DB restore error', err)
      }

      if (ac.signal.aborted) return
      setPartRows([createPartRow()])
    }
    void restore()
    return () => ac.abort()
  }, [selectedPartKey, selectedLineId, lineMasters, lineMastersReady, mode, fiscalYear])

  // L指令モードの場合は parts master を取得してクライアント側検索に使う
  useEffect(() => {
    if (mode !== 'line') return
    const load = async () => {
      try {
        const res = await fetch('/api/heater/parts-master')
        if (!res.ok) return
        const data = await res.json()
        // transform to Product-compatible shape
        const mapped = (data || []).map((p: any, i: number) => ({
          id: p.part_key || p.id || p.product_code || `pm-${i}`,
          product_code: p.part_key || p.product_code || '',
          name: p.part_name || p.name || '',
          cost_price: p.cost_price || 0
        }))
        console.debug('Loaded partsMaster for line mode:', mapped.length, 'items')
        setPartsMaster(mapped)
      } catch (err) {
        console.error('parts master load error', err)
      }
    }
    load()
    // clear selected work order when switching to line mode
    setSelectedWorkOrderId('')
  }, [mode])

  // L指令モードで所要時間を参照するため、L指令マスタを取得（選択年度の累積）
  useEffect(() => {
    if (mode !== 'line') {
      setLineMastersReady(false)
      return
    }

    let cancelled = false
    setLineMastersReady(false)
    const loadLines = async () => {
      try {
        const res = await fetch(`/api/lines?fiscal_year=${fiscalYear}`)
        if (!res.ok) return
        const data = await res.json()
        if (cancelled) return
        const list = Array.isArray(data) ? (data as LineMaster[]) : []
        setLineMasters(list)
        setSelectedLineId((prev) => (prev && list.some((line) => line.id === prev) ? prev : ''))
      } catch (err) {
        console.error('line master load error', err)
      } finally {
        if (!cancelled) setLineMastersReady(true)
      }
    }

    loadLines()
    return () => {
      cancelled = true
    }
  }, [mode, fiscalYear])

  // デバウンス用のタイマー
  useEffect(() => {
    const timers: {[key: string]: NodeJS.Timeout} = {}
    
    return () => {
      Object.values(timers).forEach(clearTimeout)
    }
  }, [])

  const searchProducts = async (rowId: string, query: string) => {
    console.debug('searchProducts called', { mode, query })
    if (!query) {
      setSearchResults((prev) => ({ ...prev, [rowId]: [] }))
      return
    }
    const qtrim = query.trim()
    const isCodeLike = /^[A-Za-z0-9]+$/.test(qtrim)
    if (qtrim.length < 2 && !isCodeLike) {
      setSearchResults((prev) => ({ ...prev, [rowId]: [] }))
      return
    }

    setIsSearching(true)
    try {
      let results: Product[] = []
      
      // ========== 優先度 1: パーツマスタから検索 ==========
      const qtrimLower = qtrim.toLowerCase()
      if (partsMaster.length > 0) {
        console.debug('Searching in partsMaster...')
        // product_code と name (part_name) で検索
        const partResults = partsMaster.filter(p =>
          (p.product_code || '').toLowerCase().includes(qtrimLower) ||
          (p.name || '').toLowerCase().includes(qtrimLower)
        )
        if (partResults.length > 0) {
          console.log('Found in partsMaster:', partResults.length, 'items')
          results = partResults
        }
      }

      // パーツマスタで見つからなければ商品マスタから検索
      if (results.length === 0) {
        console.debug('Searching in products table...')
        const response = await fetch(`/api/products/search?q=${encodeURIComponent(qtrim)}`)
        if (!response.ok) throw new Error('検索に失敗しました')
        const data = await response.json()
        console.log('検索結果:', Array.isArray(data) ? data.length : '非配列応答', '件')
        if (Array.isArray(data)) console.debug('検索結果サンプル:', data.slice(0,5))
        results = data || []
      }

      setSearchResults((prev) => ({ ...prev, [rowId]: results }))
    } catch (error) {
      console.error('検索エラー:', error)
      setSearchResults((prev) => ({ ...prev, [rowId]: [] }))
    } finally {
      setIsSearching(false)
    }
  }

  const selectedOrder = useMemo(
    () => workOrders.find((order) => order.id === selectedWorkOrderId) || null,
    [workOrders, selectedWorkOrderId]
  )

  useEffect(() => {
    const orderNo = selectedOrder?.order_no
    if (mode !== 'order' || !orderNo) {
      setMonthlyOrderMinutes(null)
      return
    }

    const loadMonthlyOrderMinutes = async () => {
      try {
        const res = await fetch(
          `/api/work-reports/aggregations/monthly?category=instruction&code=${encodeURIComponent(orderNo)}`
        )
        if (!res.ok) {
          setMonthlyOrderMinutes(null)
          return
        }
        const rows = (await res.json()) as MonthlyDurationRow[]
        const minutes = rows.reduce((sum, row) => sum + Number(row.duration_minutes || 0), 0)
        setMonthlyOrderMinutes(minutes > 0 ? minutes : null)
      } catch (err) {
        console.error('月別D指令実績の取得エラー:', err)
        setMonthlyOrderMinutes(null)
      }
    }
    loadMonthlyOrderMinutes()
  }, [mode, selectedOrder?.order_no])

  const selectedPart = useMemo(() => partsMaster.find(p => p.id === selectedPartKey) || null, [partsMaster, selectedPartKey])
  const selectedBranch = useMemo(
    () => branchOptions.find((branch) => branch.id === selectedBranchId) || null,
    [branchOptions, selectedBranchId]
  )

  const sourceWorkOrder = useMemo(
    () => workOrders.find((order) => order.id === sourceWorkOrderId) || null,
    [workOrders, sourceWorkOrderId]
  )

  const rankedPastCostOptions = useMemo(() => {
    if (!selectedOrder) return pastCostOptions
    const normalize = (value: string | null | undefined) => String(value || '').trim().toLowerCase()
    const targetModel = normalize(selectedOrder.model)
    const targetBom = normalize(selectedOrder.bom_model)
    const targetName = normalize(selectedOrder.product_name)

    const scoreOf = (row: (typeof pastCostOptions)[number]) => {
      let score = 0
      const model = normalize(row.model)
      const bom = normalize(row.bom_model)
      const name = normalize(row.product_name)
      if (targetBom && bom && targetBom === bom) score += 100
      if (targetModel && model && targetModel === model) score += 50
      if (targetName && name) {
        if (targetName === name) score += 30
        else if (name.includes(targetName) || targetName.includes(name)) score += 10
      }
      return score
    }

    return [...pastCostOptions]
      .filter((row) => row.work_order_id !== selectedWorkOrderId)
      .sort((a, b) => {
        const scoreDiff = scoreOf(b) - scoreOf(a)
        if (scoreDiff !== 0) return scoreDiff
        return String(b.updated_at || '').localeCompare(String(a.updated_at || ''))
      })
  }, [pastCostOptions, selectedOrder, selectedWorkOrderId])

  const costLoadWorkOrderId =
    mode === 'order' && reusePastCost ? sourceWorkOrderId : selectedWorkOrderId

  const loadCostDepsKey = [
    mode,
    reusePastCost ? 'reuse' : 'own',
    costLoadWorkOrderId,
    reusePastCost ? '' : selectedBranchId,
    reusePastCost ? '' : selectedOrder?.cost_mode || '',
    reusePastCost ? '' : selectedOrder?.order_no || '',
    reusePastCost ? '' : selectedBranch?.part_key || '',
    reusePastCost ? '' : selectedBranch?.branch_no || '',
  ].join('|')

  const matchingLines = useMemo(() => {
    if (!selectedPartKey) return [] as LineMaster[]
    return lineMasters.filter(
      (line) =>
        line.part_key === selectedPartKey ||
        (line.part_assignments || []).some((a) => a.part_key === selectedPartKey)
    )
  }, [lineMasters, selectedPartKey])

  const selectedLine = useMemo(
    () => lineMasters.find((line) => line.id === selectedLineId) || null,
    [lineMasters, selectedLineId]
  )

  useEffect(() => {
    if (mode !== 'line' || !selectedPartKey || !lineMastersReady) return
    const currentIsMatch = matchingLines.some((line) => line.id === selectedLineId)
    if (matchingLines.length > 0) {
      if (!currentIsMatch) setSelectedLineId(matchingLines[0].id)
      return
    }
    if (selectedLineId) setSelectedLineId('')
  }, [mode, selectedPartKey, selectedLineId, matchingLines, lineMastersReady])

  const linesForDropdown = useMemo(() => {
    return [...lineMasters].sort((a, b) =>
      String(a.line_code || '').localeCompare(String(b.line_code || ''), 'ja-JP', { numeric: true })
    )
  }, [lineMasters])

  const partsForLineDropdown = useMemo(() => {
    if (!selectedLine) return []
    const assignments = [...(selectedLine.part_assignments || [])]
    if (
      selectedLine.part_key &&
      !assignments.some((row) => row.part_key === selectedLine.part_key)
    ) {
      assignments.unshift({
        part_key: selectedLine.part_key,
        branch_no: 'B01',
        part_name: null,
        bom_quantity: 1,
      })
    }
    return assignments.flatMap((row, index) => {
      const key = String(row.part_key || '').trim()
      if (!key) return []
      const branchNo = String(row.branch_no || '').trim() || `B${String(index + 1).padStart(2, '0')}`
      const matched = partsMaster.find((part) => part.id === key || part.product_code === key)
      const partName = String(row.part_name || matched?.name || key)
      const qty = Number(row.bom_quantity ?? 1)
      return [
        {
          id: key,
          product_code: key,
          name: partName,
          cost_price: matched?.cost_price || 0,
          branch_no: branchNo,
          bom_quantity: Number.isFinite(qty) && qty > 0 ? qty : 1,
        },
      ]
    })
  }, [selectedLine, partsMaster])

  const assignedLinePart = useMemo(
    () => partsForLineDropdown.find((part) => part.id === selectedPartKey) || null,
    [partsForLineDropdown, selectedPartKey]
  )

  const orphanPart = useMemo(() => {
    if (!selectedPartKey) return null
    const fromBom = modelBomParts.find((row) => row.part_key === selectedPartKey)
    const fromMaster = partsMaster.find(
      (part) => part.id === selectedPartKey || part.product_code === selectedPartKey
    )
    return {
      id: selectedPartKey,
      product_code: String(fromBom?.product_code || fromMaster?.product_code || selectedPartKey),
      name: String(fromBom?.part_name || fromMaster?.name || selectedPartKey),
      cost_price: Number(fromMaster?.cost_price || 0),
      branch_no: '',
      bom_quantity: 1,
    }
  }, [selectedPartKey, modelBomParts, partsMaster])

  const isPartWithoutLine =
    mode === 'line' &&
    lineMastersReady &&
    Boolean(selectedPartKey) &&
    !selectedLineId &&
    matchingLines.length === 0

  const pendingLineMatch =
    mode === 'line' && Boolean(selectedPartKey) && !selectedLineId && !lineMastersReady

  const selectedLinePart =
    assignedLinePart || (isPartWithoutLine || pendingLineMatch ? orphanPart : null)

  useEffect(() => {
    if (mode !== 'line' || !selectedPartKey) {
      setPlannedPartQty(null)
      setPlannedPartQtyMeta(null)
      return
    }

    const loadPlannedQty = async () => {
      try {
        const res = await fetch(
          `/api/heater/manufacturing-plans/planned-part-qty?part_key=${encodeURIComponent(selectedPartKey)}`
        )
        if (!res.ok) {
          setPlannedPartQty(null)
          setPlannedPartQtyMeta(null)
          return
        }
        const data = await res.json()
        const qty = Number(data?.planned_part_qty || 0)
        setPlannedPartQty(qty > 0 ? qty : null)
        setPlannedPartQtyMeta({
          plan_fiscal_year: data?.plan_fiscal_year ?? null,
          total_plan_qty: Number(data?.total_plan_qty || 0),
          model_count: Number(data?.model_count || 0),
        })
      } catch (err) {
        console.error('製造計画台数の取得エラー:', err)
        setPlannedPartQty(null)
        setPlannedPartQtyMeta(null)
      }
    }

    loadPlannedQty()
  }, [mode, selectedPartKey])

  const aggregatedMonthlyLineDurationMinutes = useMemo(() => {
    return matchingLines.reduce(
      (sum, line) => sum + (monthlyLineMinutes[line.line_code] ?? 0),
      0
    )
  }, [matchingLines, monthlyLineMinutes])

  const aggregatedStandardLineDurationMinutes = useMemo(() => {
    return matchingLines.reduce(
      (sum, line) => sum + Number(line.standard_duration_minutes || 0),
      0
    )
  }, [matchingLines])

  /** L指令の制作所要時間（900番台のフォールバック用。標準所要時間を優先、なければ月次実績） */
  const totalProductionDurationMinutes = useMemo(() => {
    if (aggregatedStandardLineDurationMinutes > 0) {
      return aggregatedStandardLineDurationMinutes
    }
    return aggregatedMonthlyLineDurationMinutes
  }, [aggregatedMonthlyLineDurationMinutes, aggregatedStandardLineDurationMinutes])

  /** 工費はL指令コード単位。パーツには按分しない。 */
  const lineLaborQuantity = useMemo(() => {
    if (mode !== 'line' || !selectedLine) return null
    const duration = Number(selectedLine.accumulated_duration_minutes || 0)
    const completed = Number(selectedLine.accumulated_completed_qty || 0)
    const standard = Number(selectedLine.standard_duration_minutes || 0)
    if (!isLine900Series(selectedLine.line_code) && duration > 0 && completed > 0) {
      return {
        kind: 'work_report' as const,
        totalMinutes: duration,
        qty: completed,
        perUnit: Math.round((duration / completed) * 10) / 10,
      }
    }
    if (standard > 0) {
      return {
        kind: 'standard' as const,
        totalMinutes: standard,
        qty: 1,
        perUnit: standard,
      }
    }
    return {
      kind: 'work_report_missing' as const,
      totalMinutes: duration,
      qty: completed,
      perUnit: null as number | null,
    }
  }, [mode, selectedLine])

  const perUnitDurationMinutes = lineLaborQuantity?.perUnit ?? null

  const isOrderCompleted = selectedOrder?.status === '完了'
  const orderStandardMinutes = Number(selectedOrder?.standard_duration_minutes || 0)
  const orderReportTotalMinutes = monthlyOrderMinutes ?? 0
  const orderProductionQty = Math.max(1, Number(selectedOrder?.qty || 1))

  const effectiveDurationMinutes = useMemo(() => {
    if (mode === 'line') {
      if (!selectedLine) return null
      return perUnitDurationMinutes
    }
    // D指令: 日報積算 ÷ 制作台数を1台当たりにする。日報が無いときはマスタ所要時間（すでに1台分）
    if (orderReportTotalMinutes > 0) {
      return Math.round((orderReportTotalMinutes / orderProductionQty) * 10) / 10
    }
    if (orderStandardMinutes > 0) return orderStandardMinutes
    return null
  }, [
    mode,
    selectedLine,
    perUnitDurationMinutes,
    orderStandardMinutes,
    orderReportTotalMinutes,
    orderProductionQty,
  ])

  const isAutoLaborMode =
    effectiveDurationMinutes !== null && effectiveDurationMinutes > 0

  useEffect(() => {
    const loadBranches = async () => {
      if (mode !== 'order' || !selectedWorkOrderId) {
        setBranchOptions([])
        setSelectedBranchId('')
        return
      }

      try {
        const res = await fetch(`/api/work-orders/branches?work_order_id=${encodeURIComponent(selectedWorkOrderId)}`)
        if (!res.ok) {
          setBranchOptions([])
          setSelectedBranchId('')
          return
        }
        const data = await res.json()
        const mapped: BranchOption[] = (data.branches || []).map((branch: any) => ({
          id: String(branch.id || ''),
          branch_no: String(branch.branch_no || ''),
          part_key: String(branch.part_key || ''),
          part_name: branch.part_name || null,
          bom_quantity: Number(branch.bom_quantity ?? 1),
        }))
        setBranchOptions(mapped)
        setSelectedBranchId((prev) => {
          if (prev && mapped.some((branch) => branch.id === prev)) return prev
          const order = workOrders.find((item) => item.id === selectedWorkOrderId)
          if (order?.cost_mode !== 'bom') return ''
          return mapped[0]?.id || ''
        })
      } catch (err) {
        console.error('failed to load branches', err)
        setBranchOptions([])
        setSelectedBranchId('')
      }
    }

    loadBranches()
  }, [mode, selectedWorkOrderId, workOrders])

  const UNIT_LABOR_COST = 17810 // 1工数単価
  const UNIT_MINUTES = 480 // 8時間=480分
  const LABOR_UNIT_PRICE = 170 // 工賃単価計算用

  // 工賃単価：170 ÷ 480、少数第4位四捨五入
  const calculateLaborUnitPrice = (): number => {
    const calculated = LABOR_UNIT_PRICE / UNIT_MINUTES
    // 少数第4位四捨五入
    return Math.round(calculated * 1000) / 1000
  }

  // 工賃の自動計算：(所要時間 ÷ 480) × 17,810、小数第1位四捨五入
  const calculateAutoLaborCost = (): number => {
    if (effectiveDurationMinutes === null || effectiveDurationMinutes === 0) {
      return 0
    }
    // 所要時間 ÷ 480（8時間） = 工数単位
    // 工数単位 × 17810（1日工賃） = 工賃
    const calculated = (effectiveDurationMinutes / UNIT_MINUTES) * UNIT_LABOR_COST
    // 小数第1位四捨五入で整数
    return Math.round(calculated)
  }

  useEffect(() => {
    if (isPartWithoutLine) {
      setLaborCost('0')
      return
    }
    if (isAutoLaborMode) {
      setLaborCost(String(calculateAutoLaborCost()))
    }
  }, [isAutoLaborMode, effectiveDurationMinutes, isPartWithoutLine])

  const handleSort = (column: string) => {
    if (sortColumn === column) {
      setSortDirection(sortDirection === 'asc' ? 'desc' : 'asc')
    } else {
      setSortColumn(column)
      setSortDirection('asc')
    }
  }

  const getSortedOrders = () => {
    if (!sortColumn) return workOrders

    const sorted = [...workOrders].sort((a, b) => {
      const aVal = (a as any)[sortColumn]
      const bVal = (b as any)[sortColumn]

      if (aVal === null || aVal === undefined) return 1
      if (bVal === null || bVal === undefined) return -1

      if (typeof aVal === 'string') {
        return sortDirection === 'asc'
          ? aVal.localeCompare(bVal, 'ja-JP')
          : bVal.localeCompare(aVal, 'ja-JP')
      }

      if (typeof aVal === 'number') {
        return sortDirection === 'asc' ? aVal - bVal : bVal - aVal
      }

      return 0
    })

    return sorted
  }

  const handlePartChange = (id: string, key: keyof PartRow, value: string) => {
    setPartRows((prev) =>
      prev.map((row) => {
        if (row.id !== id) return row

        const updated = { ...row, [key]: value }

        // 再計算ルール:
        // - 材料費 = round(数量 × 単価)
        // - 27年度以降の間接費 = 材料費×5% ＋ 工賃×40%
        // - 26年度以前は加が (材料費+工賃)×30%、直が5%（過去データ用）
        const indirectOf = (material: number, labor: number, costType: string) =>
          calcComponentIndirect(material, labor, costType, fiscalYear)

        if (key === 'cost_type') {
          // 単価の無いパーツ原価は、読み込んだ間接費を区分で上書きしない
          if (!(toNumber(String(updated.unit_price)) > 0)) return updated
          const materialNum = toNumber(String(updated.material_cost))
          const laborNum = toNumber(String(updated.labor_cost))
          const indirect = indirectOf(materialNum, laborNum, value)
          return { ...updated, indirect_cost: String(indirect) }
        }

        // 数量または単価が変更された場合: 材料費を再計算し、間接費も再計算
        if (key === 'quantity' || key === 'unit_price') {
          const qty = key === 'quantity' ? value : updated.quantity
          const unitPrice = key === 'unit_price' ? value : updated.unit_price
          const qtyNum = toNumber(String(qty))
          const priceNum = toNumber(String(unitPrice))
          if (!Number.isFinite(qtyNum) || !Number.isFinite(priceNum)) {
            return updated
          }
          // 単価が無いパーツ原価は、数量の比率で材料・工賃・間接費をまとめて掛ける
          if (!(priceNum > 0) && key === 'quantity') {
            const oldQty = toNumber(row.quantity)
            const baseQty = oldQty > 0 ? oldQty : 1
            if (qtyNum < 0) return updated
            const ratio = qtyNum / baseQty
            const materialScaled = Math.round(toNumber(row.material_cost) * ratio)
            const laborScaled = Math.round(toNumber(row.labor_cost) * ratio)
            const indirectScaled = Math.round(toNumber(row.indirect_cost) * ratio)
            return {
              ...updated,
              material_cost: String(materialScaled),
              labor_cost: String(laborScaled),
              indirect_cost: String(indirectScaled),
            }
          }
          const material = Math.round(qtyNum * priceNum)
          const laborNum = toNumber(String(updated.labor_cost))
          const indirect = indirectOf(material, laborNum, updated.cost_type)
          return { ...updated, material_cost: String(material), indirect_cost: String(indirect) }
        }

        // 工賃や材料費が直接編集された場合: 間接費を再計算
        if (key === 'labor_cost' || key === 'material_cost') {
          if (!(toNumber(String(updated.unit_price)) > 0)) return updated
          const materialNum = toNumber(String(updated.material_cost))
          const laborNum = toNumber(String(updated.labor_cost))
          const indirect = indirectOf(materialNum, laborNum, updated.cost_type)
          return { ...updated, indirect_cost: String(indirect) }
        }

        return updated
      })
    )
  }

  const handleSelectProduct = (rowId: string, product: Product) => {
    setPartRows((prev) =>
      prev.map((row) =>
        row.id === rowId
          ? {
              ...row,
              product_code: product.product_code || product.id,
              part_name: product.name,
              unit_price: String(product.cost_price || 0),
              // recalc material & indirect when unit_price set from master
              material_cost: String(Math.round(toNumber(row.quantity) * toNumber(String(product.cost_price || 0)))),
              indirect_cost: String(calcComponentIndirect(
                Math.round(toNumber(row.quantity) * toNumber(String(product.cost_price || 0))),
                toNumber(row.labor_cost),
                row.cost_type,
                fiscalYear
              )),
            }
          : row
      )
    )
    setSearchingRowId(null)
  }

  // 商品コードでマスターを検索して行にセットする
  const fetchProductByCode = async (rowId: string, code: string) => {
    if (!code || code.trim().length === 0) return
    
    const codeTrim = code.trim()
    const codeLower = codeTrim.toLowerCase()
    console.log('fetchProductByCode called with:', { rowId, code: codeTrim })
    
    try {
      // ========== 優先度 1: パーツマスタを参照 ==========
      let partMatch: any | null = null
      if (Array.isArray(partsMaster) && partsMaster.length > 0) {
        console.log('Searching in partsMaster, count:', partsMaster.length)
        // product_code で完全一致
        partMatch = partsMaster.find(p => (p.product_code || '').toLowerCase() === codeLower)
        // id で一致（part_key）
        if (!partMatch) {
          partMatch = partsMaster.find(p => (p.id || '').toLowerCase() === codeLower)
        }
        // 名前で検索
        if (!partMatch) {
          partMatch = partsMaster.find(p => (p.name || '').toLowerCase().includes(codeLower))
        }
        console.log('partMatch result:', partMatch ? { id: partMatch.id, name: partMatch.name } : 'not found')
      } else {
        console.log('partsMaster is empty, loading from server...')
        // partsMaster が空の場合はサーバから取得
        try {
          const res = await fetch('/api/heater/parts-master')
          if (res.ok) {
            const data = await res.json()
            if (Array.isArray(data)) {
              const mapped = data.map((p: any, i: number) => ({
                id: p.part_key || p.id || p.product_code || `pm-${i}`,
                product_code: p.product_code || '',
                name: p.part_name || p.name || '',
                cost_price: p.cost_price || 0,
              }))
              setPartsMaster(mapped)
              // 再検索
              partMatch = mapped.find(p => (p.product_code || '').toLowerCase() === codeLower)
              if (!partMatch) {
                partMatch = mapped.find(p => (p.id || '').toLowerCase() === codeLower)
              }
              if (!partMatch) {
                partMatch = mapped.find(p => (p.name || '').toLowerCase().includes(codeLower))
              }
              console.log('After fetch, partMatch:', partMatch ? { id: partMatch.id, name: partMatch.name } : 'not found')
            }
          }
        } catch (err) {
          console.error('Failed to fetch partsMaster', err)
        }
      }

      if (partMatch) {
        console.log('✓ Found in partsMaster:', { id: partMatch.id, name: partMatch.name, cost_price: partMatch.cost_price })

        const isPartKeyInput = String(partMatch.id || '').toLowerCase() === codeLower
        // product_code に part_key を埋め込んでいるため、商品コード＝パーツキーの部品
        // （例: ダンボール 82023100）では明細復元後の onBlur で集約上書きしない
        const looksLikeEmbeddedPartKey =
          String(partMatch.product_code || '').toLowerCase() === String(partMatch.id || '').toLowerCase()

        if (isPartKeyInput && !looksLikeEmbeddedPartKey) {
          try {
            const summaryRes = await fetch(`/api/work-order-costs/items-summary?part_key=${encodeURIComponent(String(partMatch.id))}`)
            const summaryData = summaryRes.ok ? await summaryRes.json() : []
            const summary = Array.isArray(summaryData) ? summaryData[0] : null
            const materialTotal = summary ? Number(summary.material_cost_total || 0) : 0
            const indirectTotal = summary ? Number(summary.indirect_cost_total || 0) : 0

            setPartRows((prev) =>
              prev.map((row) => {
                if (row.id !== rowId) return row
                // 取込済み明細（単価・材料あり）は保護
                if (toNumber(row.unit_price) > 0 || toNumber(row.material_cost) > 0) {
                  return row
                }
                const qtyNum = toNumber(row.quantity) || 1
                return {
                  ...row,
                  product_code: codeTrim,
                  part_name: partMatch.name || '',
                  unit_price: '',
                  quantity: String(qtyNum),
                  material_cost: String(Math.round(materialTotal * qtyNum)),
                  indirect_cost: String(Math.round(indirectTotal * qtyNum)),
                }
              })
            )
            return
          } catch (err) {
            console.error('part_key summary fetch error', err)
          }
        }

        // パーツキー＝商品コードの部品は商品マスタ／明細の単価を優先（上書きで材料を潰さない）
        setPartRows((prev) =>
          prev.map((row) => {
            if (row.id !== rowId) return row
            if (toNumber(row.unit_price) > 0 || toNumber(row.material_cost) > 0) {
              return {
                ...row,
                product_code: codeTrim,
                part_name: row.part_name || partMatch.name || '',
              }
            }
            const qtyNum = toNumber(row.quantity) || 1
            const priceNum = Number(partMatch.cost_price || 0)
            const material = Math.round(qtyNum * priceNum)
            const indirect = calcComponentIndirect(material, toNumber(row.labor_cost), row.cost_type, fiscalYear)
            return {
              ...row,
              product_code: codeTrim,
              part_name: partMatch.name || '',
              quantity: String(qtyNum),
              unit_price: String(partMatch.cost_price || 0),
              material_cost: String(material),
              indirect_cost: String(indirect),
            }
          })
        )
        return
      }

      // ========== 優先度 2: 商品マスタから検索 ==========
      console.log('Not found in partsMaster, searching in products...')
      const res = await fetch(`/api/products/search?q=${encodeURIComponent(codeTrim)}`)
      if (!res.ok) {
        console.log('Products search returned status:', res.status)
        return
      }
      const data = await res.json()
      if (!Array.isArray(data) || data.length === 0) {
        console.log('No results from products search')
        return
      }

      console.log('✓ Found in products:', data.length, 'results')
      // 完全一致を優先して探す
      const exact = data.find((p: any) => String(p.product_code) === String(codeTrim)) || data[0]

      setPartRows((prev) =>
        prev.map((row) => {
          if (row.id !== rowId) return row
          const qtyNum = toNumber(row.quantity)
          const priceNum = Number(exact.cost_price || 0)
          const material = Math.round(qtyNum * priceNum)
          const indirect = calcComponentIndirect(material, toNumber(row.labor_cost), row.cost_type, fiscalYear)
          return {
            ...row,
            product_code: exact.product_code,
            part_name: exact.name,
            unit_price: String(exact.cost_price || 0),
            material_cost: String(material),
            indirect_cost: String(indirect),
          }
        })
      )
    } catch (err) {
      console.error('fetchProductByCode error', err)
    }
  }

    // 工賃の間接費。区分に関係なく、工賃 × 年度率（27年度以降は40%）
    useEffect(() => {
      const laborVal = isAutoLaborMode ? calculateAutoLaborCost() : toNumber(laborCost)
      setLaborIndirectCost(String(calcLaborIndirectFromLabor(laborVal, fiscalYear)))
    }, [laborCost, fiscalYear, selectedWorkOrderId, isAutoLaborMode, effectiveDurationMinutes])

  const handleUpdateCostPrice = async (rowId: string) => {
    const row = partRows.find((r) => r.id === rowId)
    if (!row || !row.product_code || !row.unit_price) {
      return
    }
    const productCodeRaw = (row.product_code || '')
    const productCode = productCodeRaw.trim()
    if (!productCode) {
      alert('商品コードが設定されていません')
      return
    }

    console.debug('handleUpdateCostPrice', { rowId, productCode, unit_price: row.unit_price })

    try {
      const response = await fetch('/api/products/update-cost', {
        method: 'PUT',
        headers: { 'Content-Type': 'application/json' },
        body: JSON.stringify({
          product_code: productCode,
          cost_price: Number(row.unit_price),
        }),
      })

      if (!response.ok) {
        let errorText = '更新に失敗しました'
        let status = response.status
        try {
          const errorData = await response.json()
          errorText = errorData.error || errorText
        } catch (e) {
          const text = await response.text().catch(() => '')
          if (text) errorText = text
        }

        // 製品が見つからない場合は新規登録を試みる仕様
        if (status === 404 || /見つかりません/.test(errorText)) {
          try {
            const createRes = await fetch('/api/products', {
              method: 'POST',
              headers: { 'Content-Type': 'application/json' },
              body: JSON.stringify({ product_code: productCode, name: row.part_name || productCode, cost_price: Number(row.unit_price) }),
            })
            if (!createRes.ok) {
              let createErr = '製品の作成に失敗しました'
              try {
                const ce = await createRes.json()
                createErr = ce.error || createErr
              } catch (ee) {
                const t = await createRes.text().catch(() => '')
                if (t) createErr = t
              }
              throw new Error(createErr)
            }

            const created = await createRes.json()
            // 作成された製品の原価を反映
            setPartRows(prev => prev.map(r => r.id === rowId ? { ...r, product_code: created.product_code || productCode, unit_price: String(created.cost_price || Number(row.unit_price)) } : r))
            // partsMaster キャッシュにも反映
            setPartsMaster(prev => {
              if (prev.find(p => p.product_code === created.product_code)) return prev
              return [...prev, { id: created.id || created.product_code, product_code: created.product_code, name: created.name, cost_price: created.cost_price || Number(row.unit_price) }]
            })

            alert(`商品 ${created.product_code} を新規登録して原価を ¥${Number(row.unit_price).toLocaleString()} に設定しました`)
            return
          } catch (createErr) {
            console.error('create product error', createErr)
            alert(createErr instanceof Error ? createErr.message : '製品作成に失敗しました')
            return
          }
        }

        throw new Error(errorText)
      }

      const result = await response.json()
      console.log('原価更新成功:', result)
      alert(`商品コード ${row.product_code} の原価を ¥${Number(row.unit_price).toLocaleString()} に更新しました`)
    } catch (error) {
      console.error('原価更新エラー:', error)
      alert(error instanceof Error ? error.message : '原価更新に失敗しました')
    }
  }

  const handleBulkApplyProductCostPrice = async () => {
    if (partRows.length === 0) {
      alert('更新対象の行がありません')
      return
    }

    const codes = Array.from(
      new Set(
        partRows
          .map((row) => String(row.product_code || '').trim())
          .filter((code) => code.length > 0)
      )
    )

    if (codes.length === 0) {
      alert('商品コードが入力されている行がありません')
      return
    }

    setIsBulkUpdatingUnitPrice(true)

    try {
      const res = await fetch('/api/products/by-codes', {
        method: 'POST',
        headers: { 'Content-Type': 'application/json' },
        body: JSON.stringify({ codes }),
      })

      if (!res.ok) {
        const err = await res.json().catch(() => ({}))
        throw new Error(err.error || '製品単価の取得に失敗しました')
      }

      const result = await res.json()
      const items = Array.isArray(result.items) ? result.items : []
      const productMap = new Map<string, number | null>()
      for (const item of items) {
        productMap.set(String(item.product_code || '').trim(), item.cost_price ?? null)
      }

      let updatedCount = 0
      let skippedNoProductCount = 0
      let skippedNoCostCount = 0
      let unchangedCount = 0

      const updatedRows = partRows.map((row) => {
        const productCode = String(row.product_code || '').trim()
        if (!productCode) {
          unchangedCount += 1
          return row
        }

        if (!productMap.has(productCode)) {
          skippedNoProductCount += 1
          return row
        }

        const productCostPrice = productMap.get(productCode)
        const normalizedProductCost =
          productCostPrice === null || productCostPrice === undefined ? null : Number(productCostPrice)

        // products.cost_price が null/0/非数値の場合は既存値を維持
        if (
          normalizedProductCost === null ||
          !Number.isFinite(normalizedProductCost) ||
          normalizedProductCost === 0
        ) {
          skippedNoCostCount += 1
          return row
        }

        const currentUnitPrice = toNumber(row.unit_price)
        if (Math.abs(currentUnitPrice - normalizedProductCost) < 1e-9) {
          unchangedCount += 1
          return row
        }

        const material = Math.round(toNumber(row.quantity) * normalizedProductCost)
        const indirect = calcComponentIndirect(
          material,
          toNumber(row.labor_cost),
          row.cost_type,
          fiscalYear
        )

        updatedCount += 1
        return {
          ...row,
          unit_price: String(normalizedProductCost),
          material_cost: String(material),
          indirect_cost: String(indirect),
        }
      })

      setPartRows(updatedRows)

      if (mode === 'line' && selectedPartKey && updatedCount > 0) {
        await saveLineCostRows(updatedRows)
        setLineCostSourceYear(fiscalYear)
      }

      alert(
        `一括更新が完了しました` +
        (mode === 'line' && selectedPartKey && updatedCount > 0
          ? `（${formatFiscalYearLabel(fiscalYear)}として保存）\n`
          : '\n') +
        `更新: ${updatedCount}件\n` +
        `未変更: ${unchangedCount}件\n` +
        `スキップ(products未登録): ${skippedNoProductCount}件\n` +
        `スキップ(products.cost_price が 0/null): ${skippedNoCostCount}件`
      )
    } catch (error) {
      console.error('bulk apply product cost error:', error)
      alert(error instanceof Error ? error.message : '一括更新に失敗しました')
    } finally {
      setIsBulkUpdatingUnitPrice(false)
    }
  }

  const handlePartNameInput = (rowId: string, value: string) => {
    console.log('入力:', value)
    handlePartChange(rowId, 'part_name', value)
    setSearchingRowId(rowId)

    // デバウンス: 前のタイマーをクリアしてから 300ms 後に検索
    const prev = timersRef.current[rowId]
    if (prev) clearTimeout(prev)
    const timerId = window.setTimeout(() => {
      searchProducts(rowId, value)
      delete timersRef.current[rowId]
    }, 300)
    timersRef.current[rowId] = timerId
  }

  const getFilteredProducts = (rowId: string) => {
    const results = searchResults[rowId] || []
    console.log('表示する検索結果:', results.length, '件')
    return results
  }

  const handleAddPartRow = () => {
    setPartRows((prev) => [...prev, createPartRow()])
  }

  const toggleCalculatedPart = (partKey: string) => {
    setCalculatedPartSelected((prev) =>
      prev.includes(partKey) ? prev.filter((key) => key !== partKey) : [...prev, partKey]
    )
  }

  const applyCalculatedParts = async (partKeys: string[]) => {
    const unique = [...new Set(partKeys.map((key) => key.trim()).filter(Boolean))]
    if (unique.length === 0 || calculatedPartBusy) return
    setCalculatedPartBusy(true)
    setCalculatedPartNotice(null)
    try {
      const loaded: PartRow[] = []
      const shown: string[] = []
      const missing: string[] = []
      for (let index = 0; index < unique.length; index += 6) {
        const chunk = unique.slice(index, index + 6)
        const results = await Promise.all(
          chunk.map(async (partKey) => {
            const res = await fetch(
              `/api/heater/parts-master/calculated-cost?part_key=${encodeURIComponent(partKey)}&fiscal_year=${fiscalYear}`
            )
            const data = await res.json().catch(() => ({}))
            return { partKey, ok: res.ok, data }
          })
        )
        for (const result of results) {
          const sourceItems = Array.isArray(result.data.items) ? result.data.items : []
          const partName = String(result.data.part_name || result.partKey)
          if (!result.ok || !result.data.has_composition || sourceItems.length === 0) {
            missing.push(partName)
            continue
          }
          const markPart = unique.length > 1
          loaded.push(
            ...sourceItems.map((item: {
              component_name?: string
              product_code?: string
              part_name?: string
              spec?: string
              quantity?: number
              unit_price?: number
              material_cost?: number
              labor_cost?: number
              indirect_cost?: number
              cost_type?: string
            }) => ({
              ...createPartRow(),
              component_name: markPart
                ? [partName, item.component_name].filter(Boolean).join(' / ')
                : String(item.component_name || ''),
              product_code: String(item.product_code || ''),
              part_name: String(item.part_name || partName),
              spec: String(item.spec || ''),
              quantity: String(item.quantity ?? 1),
              unit_price: item.unit_price ? String(item.unit_price) : '',
              material_cost: String(item.material_cost ?? 0),
              labor_cost: String(item.labor_cost ?? 0),
              indirect_cost: String(item.indirect_cost ?? 0),
              cost_type: item.cost_type || '加',
            }))
          )
          shown.push(`${partName} ${sourceItems.length}行`)
        }
      }
      if (loaded.length > 0) {
        setPartRows((prev) => {
          const kept = prev.filter(
            (row) =>
              String(row.component_name || '').trim() ||
              String(row.product_code || '').trim() ||
              String(row.part_name || '').trim() ||
              toNumber(row.material_cost) !== 0 ||
              toNumber(row.labor_cost) !== 0 ||
              toNumber(row.indirect_cost) !== 0
          )
          return [...kept, ...loaded]
        })
      }
      const messages = []
      if (shown.length > 0) messages.push(`${shown.join('、')} を表示しました`)
      if (missing.length > 0) messages.push(`${missing.join('、')} は原価明細がありません`)
      setCalculatedPartNotice(messages.join('。') || '選択したパーツの原価明細がありません')
      if (shown.length > 0) {
        setCalculatedPartListOpen(false)
      }
    } catch (err) {
      console.error('計算済みパーツ適用エラー', err)
      setCalculatedPartNotice('パーツ原価を読み込めませんでした')
    } finally {
      setCalculatedPartBusy(false)
    }
  }

  const handleDeleteRow = (rowId: string) => {
    if (partRows.length <= 1) {
      alert('最低1行は必要です')
      return
    }
    if (confirm('この行を削除しますか？')) {
      setPartRows((prev) => prev.filter((r) => r.id !== rowId))
    }
  }

  // 選択したD指令（または準用元）の原価データをロードする
  useEffect(() => {
    let cancelled = false
    const load = async () => {
      if (mode !== 'order') return
      if (!costLoadWorkOrderId) {
        if (reusePastCost) {
          // 準用ONだが過去指令未選択 → 明細は触らない（保存先の選択待ち）
          return
        }
        return
      }
      try {
        const loadOrder =
          workOrders.find((order) => order.id === costLoadWorkOrderId) ||
          (reusePastCost ? sourceWorkOrder : selectedOrder)
        const res = await fetch(
          `/api/work-order-costs?work_order_id=${encodeURIComponent(costLoadWorkOrderId)}`
        )
        if (!res.ok) return
        const data = await res.json()

        // 準用時は過去指令の明細をそのまま全件表示（枝番絞り込みなし）
        // 通常時も BOM で枝番選択中のみ絞る。direct は常に全明細を表示する。
        const isBranchScopedOrder =
          !reusePastCost &&
          mode === 'order' &&
          Boolean(selectedBranch)
        const branchOrderNo = loadOrder?.order_no || selectedOrder?.order_no || ''
        const branchCompositeKey =
          isBranchScopedOrder && selectedOrder && selectedBranch
            ? buildOrderBranchMasterId(selectedOrder.order_no, selectedBranch.branch_no)
            : ''
        const rawBranchCompositeKey =
          isBranchScopedOrder && selectedOrder && selectedBranch
            ? `${selectedOrder.order_no}-${selectedBranch.branch_no}`
            : ''

        const branchLegacyCompositeKey =
          isBranchScopedOrder && selectedOrder && selectedBranch
            ? buildOrderBranchMasterIdLegacy(selectedOrder.order_no, selectedBranch.branch_no)
            : ''

        let branchKeyCandidates = [
          branchCompositeKey,
          branchLegacyCompositeKey,
          selectedBranch?.part_key || '',
          rawBranchCompositeKey,
        ]
          .map((v) => String(v || '').trim())
          .filter((v, idx, arr) => v.length > 0 && arr.indexOf(v) === idx)

        const headerHasBranchLines =
          isBranchScopedOrder &&
          Boolean(selectedOrder && selectedBranch) &&
          (data.items || []).some((it: any) =>
            branchOptions.some((branch) =>
              itemBelongsToBranch(it, selectedOrder?.order_no || '', branch)
            )
          )
        let directBranchItems: any[] = []
        if (isBranchScopedOrder && branchKeyCandidates.length > 0 && !headerHasBranchLines) {
          const directRes = await fetch(
            `/api/work-order-costs/items-by-master?master_id=${encodeURIComponent(branchKeyCandidates.join(','))}`
          )
          if (directRes.ok) {
            const rows = await directRes.json()
            if (Array.isArray(rows)) {
              const grouped = new Map<string, any[]>()
              for (const it of rows) {
                const key = String(it.master_id || '').trim()
                const list = grouped.get(key) ?? []
                list.push(it)
                grouped.set(key, list)
              }

              for (const key of branchKeyCandidates) {
                const matched = grouped.get(key)
                if (matched && matched.length > 0) {
                  const orderTypeItems = matched.filter(
                    (it: any) => String(it.master_type || '').trim() === '指令原価'
                  )
                  directBranchItems = orderTypeItems.length > 0 ? orderTypeItems : matched
                  break
                }
              }
            }
          }
        }

        const orderLevelItems = (data.items || []).filter((it: any) => {
          const masterType = String(it.master_type || '').trim()
          const masterId = String(it.master_id || '').trim()
          const isOrderCost = !masterType || masterType === '指令原価'
          if (!isOrderCost) return false
          if (!selectedOrder?.order_no) return true
          return (
            masterId === selectedOrder.order_no ||
            masterId.startsWith(`${selectedOrder.order_no}-`) ||
            !masterId
          )
        })

        if (cancelled) return
        if (data.found || directBranchItems.length > 0) {
          let usedBranchItems = false
          const filteredSourceItems = (() => {
            if (reusePastCost) {
              return (data.items || []).filter((it: any) => {
                const masterType = String(it.master_type || '').trim()
                return !masterType || masterType === '指令原価'
              })
            }
            if (isBranchScopedOrder && selectedOrder && selectedBranch) {
              const headerMatches = (data.items || []).filter((it: any) =>
                itemBelongsToBranch(it, selectedOrder.order_no, selectedBranch)
              )
              if (headerMatches.length > 0) {
                usedBranchItems = true
                return headerMatches
              }
              const directMatches = directBranchItems.filter((it: any) =>
                itemBelongsToBranch(it, selectedOrder.order_no, selectedBranch)
              )
              if (directMatches.length > 0) {
                usedBranchItems = true
                return directMatches
              }
              const branchPartKeys = new Set(
                branchOptions
                  .map((branch) => String(branch.part_key || '').trim())
                  .filter(Boolean)
              )
              const orderHasBranchLines = (data.items || []).some((it: any) => {
                if (!isOrderCostItem(it)) return false
                const partKey = String(it.part_key || '').trim()
                if (partKey && branchPartKeys.has(partKey)) return true
                const masterId = String(it.master_id || '').trim()
                return branchOptions.some((branch) =>
                  branchMasterIdKeys(selectedOrder.order_no, branch.branch_no).includes(masterId)
                )
              })
              if (orderHasBranchLines) {
                usedBranchItems = true
                return []
              }
              if (orderLevelItems.length > 0) return orderLevelItems
              return data.items || []
            }
            return orderLevelItems.length > 0 ? orderLevelItems : data.items || []
          })()

          const items = filteredSourceItems.map((it: any) => ({
            id: crypto.randomUUID(),
            component_name: it.component_name || '',
            product_code: it.product_code || '',
            part_name: it.part_name || '',
            spec: it.spec || '',
            quantity: String(it.quantity || 0),
            unit_price: String(it.unit_price || 0),
            material_cost: String(it.material_cost || 0),
            labor_cost: String(it.labor_cost || 0),
            indirect_cost: String(it.indirect_cost || 0),
            cost_type: it.cost_type || '加',
          }))

          setPartRows(items.length > 0 ? items : [createPartRow()])

          if (!reusePastCost && isBranchScopedOrder && selectedBranch && usedBranchItems) {
            const laborFromItems = filteredSourceItems.reduce(
              (sum: number, it: any) => sum + Number(it.labor_cost || 0),
              0
            )
            const autoLabor = calculateAutoLaborCost()
            if (selectedBranch.branch_no === '00') {
              const savedHeaderLabor = Number(data.header?.total_labor_cost || 0)
              const labor =
                savedHeaderLabor > 0 ? savedHeaderLabor : laborFromItems > 0 ? laborFromItems : autoLabor
              setLaborCost(String(labor))
              setLaborIndirectCost(String(calcLaborIndirectFromLabor(labor, fiscalYear)))
            } else {
              setLaborCost(String(laborFromItems))
              setLaborIndirectCost(String(calcLaborIndirectFromLabor(laborFromItems, fiscalYear)))
            }
          } else if (data.header) {
            const savedLabor = Number(data.header.total_labor_cost || 0)
            const autoLabor = reusePastCost ? savedLabor : calculateAutoLaborCost()
            const labor = savedLabor > 0 ? savedLabor : autoLabor
            setLaborCost(String(labor))
            setLaborIndirectCost(String(calcLaborIndirectFromLabor(labor, fiscalYear)))
          }
        } else if (!reusePastCost) {
          setPartRows([createPartRow()])
          setLaborIndirectCost('0')
          setLaborCost(String(calculateAutoLaborCost()))
        } else {
          alert(
            `過去指令 ${branchOrderNo || costLoadWorkOrderId} に原価データが見つかりませんでした`
          )
        }
      } catch (error) {
        console.error('load cost error:', error)
      }
    }

    load()
    return () => {
      cancelled = true
    }
  }, [loadCostDepsKey])

  const saveLineCostRows = async (rows: PartRow[]) => {
    if (!selectedLine) {
      throw new Error('L指令を選択してください')
    }
    if (!selectedPartKey || !selectedLinePart) {
      throw new Error('構成パーツを選択してください')
    }
    const lineCode = selectedLine.line_code
    const branch = {
      branch_no: selectedLinePart.branch_no,
      part_key: selectedLinePart.id,
    }
    const visibleRows = rows.filter(
      (row) =>
        String(row.component_name || '').trim() ||
        String(row.product_code || '').trim() ||
        String(row.part_name || '').trim() ||
        toNumber(row.material_cost) !== 0 ||
        toNumber(row.indirect_cost) !== 0
    )
    const currentItems = visibleRows.map((row) => ({
      component_name: row.component_name || null,
      product_code: row.product_code,
      part_name: row.part_name,
      spec: row.spec,
      quantity: Number(row.quantity),
      unit_price: Number(row.unit_price),
      material_cost: Number(row.material_cost),
      labor_cost: 0,
      indirect_cost: Number(row.indirect_cost),
      cost_type: row.cost_type || '加',
      line_total: Number(row.material_cost) + Number(row.indirect_cost),
      master_type: 'ライン原価',
      master_id: buildOrderBranchMasterId(lineCode, branch.branch_no),
      part_key: selectedPartKey,
    }))
    const kept = lineInstructionItems.filter(
      (item) => !itemBelongsToLinePart(item, lineCode, branch)
    )
    const merged = [...kept, ...currentItems].map((item, index) => ({
      ...item,
      line_no: index + 1,
      labor_cost: 0,
      line_total: Number(item.material_cost || 0) + Number(item.indirect_cost || 0),
    }))

    let material = 0
    let partIndirect = 0
    for (const part of partsForLineDropdown) {
      const source = merged.filter((item) =>
        itemBelongsToLinePart(item, lineCode, { branch_no: part.branch_no, part_key: part.id })
      )
      const qty = constituentPartQuantity(part)
      material += Math.round(source.reduce((sum, item) => sum + Number(item.material_cost || 0), 0) * qty)
      partIndirect += Math.round(source.reduce((sum, item) => sum + Number(item.indirect_cost || 0), 0) * qty)
    }
    const effectiveLaborCost = headerLaborCost
    const laborIndirect = headerLaborIndirectCost
    const headerPayload = {
      total_material_cost: material,
      total_labor_cost: effectiveLaborCost,
      total_indirect_cost: laborIndirect + partIndirect,
      total_cost: material + effectiveLaborCost + laborIndirect + partIndirect,
      fiscal_year: fiscalYear,
    }
    const orderNo = buildLineInstructionOrderNo(lineCode)
    const res = await fetch('/api/work-order-costs', {
      method: 'POST',
      headers: { 'Content-Type': 'application/json' },
      body: JSON.stringify({
        order_no: orderNo,
        upsert_order_no: orderNo,
        work_order_id: null,
        header: headerPayload,
        items: merged,
      }),
    })
    if (!res.ok) throw new Error('L指令原価の保存に失敗しました')

    await fetch(
      `/api/work-order-costs/items-by-master?master_type=${encodeURIComponent('ライン原価')}&master_id=${encodeURIComponent(selectedPartKey)}&fiscal_year=${fiscalYear}`,
      { method: 'DELETE' }
    ).catch(() => undefined)

    const partQty = constituentPartQuantity(selectedLinePart)
    const partMaterialCost = Math.round(
      (visibleRows.reduce((sum, row) => sum + toNumber(row.material_cost), 0) +
        visibleRows.reduce((sum, row) => sum + toNumber(row.indirect_cost), 0)) *
        partQty
    )
    const partRes = await fetch('/api/heater/parts-master', {
      method: 'PUT',
      headers: { 'Content-Type': 'application/json' },
      body: JSON.stringify({
        part_key: selectedPartKey,
        part_name: selectedLinePart.name || selectedPartKey,
        cost_price: partMaterialCost,
      }),
    })
    if (!partRes.ok) throw new Error('パーツマスタ更新に失敗しました')
    setLineInstructionItems(merged)
    return headerPayload
  }

  /** L指令に無いパーツは材料費だけ保存する。工費は機種工費に含まれるため 0。 */
  const savePartMaterialOnly = async (rows: PartRow[]) => {
    if (!selectedPartKey) {
      throw new Error('構成パーツを選択してください')
    }
    const visibleRows = rows.filter(
      (row) =>
        String(row.component_name || '').trim() ||
        String(row.product_code || '').trim() ||
        String(row.part_name || '').trim() ||
        toNumber(row.material_cost) !== 0 ||
        toNumber(row.indirect_cost) !== 0
    )
    const items = visibleRows.map((row, index) => {
      const material = Number(row.material_cost)
      const indirect = Number(row.indirect_cost)
      return {
        line_no: index + 1,
        component_name: row.component_name || null,
        product_code: row.product_code,
        part_name: row.part_name,
        spec: row.spec,
        quantity: Number(row.quantity),
        unit_price: Number(row.unit_price),
        material_cost: material,
        labor_cost: 0,
        indirect_cost: indirect,
        line_total: material + indirect,
        cost_type: row.cost_type || '加',
        master_type: 'ライン原価',
        master_id: selectedPartKey,
        part_key: selectedPartKey,
      }
    })
    const material = items.reduce((sum, item) => sum + item.material_cost, 0)
    const indirect = items.reduce((sum, item) => sum + item.indirect_cost, 0)
    const headerPayload = {
      total_material_cost: material,
      total_labor_cost: 0,
      total_indirect_cost: indirect,
      total_cost: material + indirect,
      fiscal_year: fiscalYear,
    }
    const orderNo = `LINE-${selectedPartKey}-FY${fiscalYear}`
    const res = await fetch('/api/work-order-costs', {
      method: 'POST',
      headers: { 'Content-Type': 'application/json' },
      body: JSON.stringify({
        order_no: orderNo,
        upsert_order_no: orderNo,
        work_order_id: null,
        header: headerPayload,
        items,
      }),
    })
    if (!res.ok) throw new Error('パーツ材料費の保存に失敗しました')

    const partRes = await fetch('/api/heater/parts-master', {
      method: 'PUT',
      headers: { 'Content-Type': 'application/json' },
      body: JSON.stringify({
        part_key: selectedPartKey,
        part_name: orphanPart?.name || selectedPartKey,
        cost_price: Math.round(material + indirect),
      }),
    })
    if (!partRes.ok) throw new Error('パーツマスタ更新に失敗しました')
    return headerPayload
  }

  // 保存処理: 存在すればPUT、なければPOST
  const handleSave = async () => {
    if (mode === 'order') {
      if (!selectedWorkOrderId) {
        alert('D指令を選択してください')
        return
      }
      if (reusePastCost && !sourceWorkOrderId) {
        alert('準用する過去指令を選択してください')
        return
      }
      if (reusePastCost && sourceWorkOrderId) {
        const sourceLabel =
          sourceWorkOrder?.order_no ||
          rankedPastCostOptions.find((row) => row.work_order_id === sourceWorkOrderId)
            ?.order_no ||
          sourceWorkOrderId
        if (
          !confirm(
            `過去指令 ${sourceLabel} の原価を、保存先 D指令 ${selectedOrder?.order_no || ''} として保存します。よろしいですか？`
          )
        ) {
          return
        }
      }
    } else {
      if (!selectedPartKey) {
        alert('構成パーツを選択してください')
        return
      }
      if (!selectedLineId && !isPartWithoutLine) {
        alert(
          lineMastersReady
            ? 'L指令を選択してください'
            : 'L指令を確認しています。少し待ってから保存してください'
        )
        return
      }
    }

    const effectiveLaborCost = headerLaborCost

    const headerPayload = {
      total_material_cost: partRows.reduce((s, r) => s + toNumber(r.material_cost), 0),
      total_labor_cost: effectiveLaborCost,
      total_indirect_cost: headerLaborIndirectCost,
      total_cost:
        effectiveLaborCost + headerLaborIndirectCost + partRows.reduce((s, r) => s + toNumber(r.material_cost) + toNumber(r.labor_cost) + toNumber(r.indirect_cost), 0),
      ...(mode === 'line' ? { fiscal_year: fiscalYear } : {}),
    }

    const itemPartKey = mode === 'line' ? selectedPartKey : ''
    const orderNoForBranch = selectedOrder?.order_no || ''
    const orderMasterId = selectedBranch
      ? buildOrderBranchMasterId(orderNoForBranch, selectedBranch.branch_no)
      : orderNoForBranch
    const toSavedItem = (row: {
      component_name?: string | null
      product_code?: string | null
      part_name?: string | null
      spec?: string | null
      quantity?: string | number | null
      unit_price?: string | number | null
      material_cost?: string | number | null
      labor_cost?: string | number | null
      indirect_cost?: string | number | null
      cost_type?: string | null
      master_type?: string | null
      master_id?: string | null
      part_key?: string | null
    }) => ({
      component_name: row.component_name || null,
      product_code: row.product_code || '',
      part_name: row.part_name || '',
      spec: row.spec || '',
      quantity: Number(row.quantity),
      unit_price: Number(row.unit_price),
      material_cost: Number(row.material_cost),
      labor_cost: Number(row.labor_cost),
      indirect_cost: Number(row.indirect_cost),
      cost_type: row.cost_type || '加',
      line_total: Number(row.material_cost) + Number(row.labor_cost) + Number(row.indirect_cost),
      master_type: row.master_type || (mode === 'order' ? '指令原価' : 'ライン原価'),
      master_id: row.master_id || (mode === 'order' ? orderMasterId : itemPartKey),
      part_key: row.part_key ?? null,
    })
    const visibleBranchRows = partRows.filter(
      (row) =>
        String(row.component_name || '').trim() ||
        String(row.product_code || '').trim() ||
        String(row.part_name || '').trim() ||
        toNumber(row.material_cost) !== 0 ||
        toNumber(row.labor_cost) !== 0 ||
        toNumber(row.indirect_cost) !== 0
    )
    const itemsPayload = (mode === 'order' && selectedBranch ? visibleBranchRows : partRows).map((row, idx) => ({
      line_no: idx + 1,
      ...toSavedItem({
        ...row,
        master_type: mode === 'order' ? '指令原価' : 'ライン原価',
        master_id: mode === 'order' ? orderMasterId : itemPartKey,
        part_key: mode === 'order' ? selectedBranch?.part_key || null : itemPartKey || null,
      }),
    }))

    try {
      if (mode === 'line' && !selectedWorkOrderId) {
        try {
          const savedLineCost = isPartWithoutLine
            ? await savePartMaterialOnly(partRows)
            : await saveLineCostRows(partRows)
          try {
            const key = `linecost:${selectedPartKey}`
            localStorage.setItem(
              key,
              JSON.stringify(
                partRows.map((r) => ({
                  component_name: r.component_name,
                  product_code: r.product_code,
                  part_name: r.part_name,
                  spec: r.spec,
                  quantity: r.quantity,
                  unit_price: r.unit_price,
                  material_cost: r.material_cost,
                  labor: r.labor_cost,
                  indirect_cost: r.indirect_cost,
                  total: calculateRowTotal(r as any),
                  cost_type: r.cost_type || '加',
                  master_type: 'ライン原価',
                  master_id: selectedPartKey,
                }))
              )
            )
          } catch (err) {
            console.error('localStorage save error', err)
          }
          setLineCostSourceYear(fiscalYear)
          alert(
            isPartWithoutLine
              ? `${orphanPart?.name || selectedPartKey} の材料費を保存しました。工費は機種工費に含むため 0 です。合計 ¥${Math.round(savedLineCost.total_cost).toLocaleString('ja-JP')}`
              : `${selectedLine?.line_code || 'L指令'} の原価を保存しました。L指令原価 ¥${Math.round(savedLineCost.total_cost).toLocaleString('ja-JP')}（全パーツの材料費＋全体工費）`
          )
          try {
            const refreshed = await fetch('/api/heater/parts-master')
            if (refreshed.ok) {
              const data = await refreshed.json()
              if (Array.isArray(data)) {
                const mapped = data.map((p: any, i: number) => ({
                  id: p.part_key || p.id || p.product_code || `pm-${i}`,
                  product_code: p.product_code || '',
                  name: p.part_name || p.name || '',
                  cost_price: p.cost_price || 0,
                }))
                setPartsMaster(mapped)
                const updated = mapped.find(
                  (pp: any) => pp.id === selectedPartKey || String(pp.id) === String(selectedPartKey)
                )
                if (updated) {
                  setSelectedPartKey('')
                  setTimeout(() => setSelectedPartKey(updated.id), 10)
                }
              }
            }
          } catch (err) {
            console.error('refresh parts after save failed', err)
          }
        } catch (err) {
          console.error('parts master update error:', err)
          alert(err instanceof Error ? err.message : '保存に失敗しました')
        }
      } else {
        // 既存の挙動: work-order-costs に保存
        // 既存確認 by work_order_id
        const checkRes = await fetch(`/api/work-order-costs?work_order_id=${encodeURIComponent(selectedWorkOrderId)}`)
        const checkJson = await checkRes.json()

        const savingOneBranch =
          mode === 'order' && !reusePastCost && Boolean(selectedBranch)
        let itemsToSave = itemsPayload
        let headerToSave = headerPayload
        if (savingOneBranch && selectedBranch && checkJson.found) {
          const branchPartKeys = new Set(
            branchOptions.map((branch) => String(branch.part_key || '').trim()).filter(Boolean)
          )
          const hasBranchLinkage = (checkJson.items || []).some((item: any) => {
            if (!isOrderCostItem(item)) return false
            const partKey = String(item.part_key || '').trim()
            const masterId = String(item.master_id || '').trim()
            if (partKey && branchPartKeys.has(partKey)) return true
            return branchOptions.some((branch) =>
              branchMasterIdKeys(orderNoForBranch, branch.branch_no).includes(masterId)
            )
          })
          if (hasBranchLinkage) {
            const kept = (checkJson.items || []).filter(
              (item: { master_type?: string | null; master_id?: string | null; part_key?: string | null }) =>
                !itemBelongsToBranch(item, orderNoForBranch, selectedBranch)
            )
            const merged = [...kept.map((item: any) => toSavedItem(item)), ...itemsPayload].map((item, idx) => ({
              ...item,
              line_no: idx + 1,
            }))
            const material = merged.reduce((sum, item) => sum + Number(item.material_cost || 0), 0)
            const lineSum = merged.reduce((sum, item) => sum + Number(item.line_total || 0), 0)
            const keepOrderLabor = selectedBranch.branch_no !== '00'
            const labor = keepOrderLabor
              ? Number(checkJson.header?.total_labor_cost || 0)
              : effectiveLaborCost
            const indirect = keepOrderLabor
              ? Number(checkJson.header?.total_indirect_cost || 0)
              : headerLaborIndirectCost
            itemsToSave = merged
            headerToSave = {
              total_material_cost: material,
              total_labor_cost: labor,
              total_indirect_cost: indirect,
              total_cost: labor + indirect + lineSum,
            }
          }
        }

        if (checkJson.found) {
          // 更新
          const res = await fetch('/api/work-order-costs', {
            method: 'PUT',
            headers: { 'Content-Type': 'application/json' },
            body: JSON.stringify({ work_order_id: selectedWorkOrderId, header: headerToSave, items: itemsToSave }),
          })
          const text = await res.text()
          console.debug('work-order-costs PUT', res.status, text)
          if (res.ok) {
            alert(
              reusePastCost
                ? `過去原価を準用し、D指令 ${selectedOrder?.order_no || ''} に更新しました`
                : '更新しました'
            )
            if (reusePastCost) {
              setReusePastCost(false)
              setSourceWorkOrderId('')
            }
          } else {
            alert('更新に失敗しました')
          }
        } else {
          // 新規登録
          const res = await fetch('/api/work-order-costs', {
            method: 'POST',
            headers: { 'Content-Type': 'application/json' },
            body: JSON.stringify({ order_no: selectedOrder?.order_no, work_order_id: selectedWorkOrderId, header: headerPayload, items: itemsPayload }),
          })
          const text = await res.text()
          console.debug('work-order-costs POST', res.status, text)
          if (res.ok) {
            alert(
              reusePastCost
                ? `過去原価を準用し、D指令 ${selectedOrder?.order_no || ''} に登録しました`
                : '登録しました'
            )
            if (reusePastCost) {
              setReusePastCost(false)
              setSourceWorkOrderId('')
            }
          } else {
            alert('登録に失敗しました')
          }
        }
      }
      // 指令番号つきで保存したL指令だけ、ここでもパーツマスタへ反映する
      if (mode === 'line' && selectedPartKey && selectedWorkOrderId) {
        try {
          const partRes = await fetch('/api/heater/parts-master', {
            method: 'PUT',
            headers: { 'Content-Type': 'application/json' },
            body: JSON.stringify({
              part_key: selectedPartKey,
              part_name: selectedLinePart?.name || selectedPartKey,
              cost_price: Math.round(headerPayload.total_cost),
            }),
          })
          if (!partRes.ok) throw new Error('parts master update failed')
          const updated = await partRes.json()
          // 更新した値をローカルにも反映
          setPartsMaster(prev => prev.map(p => p.id === selectedPartKey || p.id === String(selectedPartKey) ? { ...p, cost_price: Math.round(headerPayload.total_cost) } : p))
          // 保存成功時に localStorage に退避、明細をクリア
          try {
            const key = `linecost:${selectedPartKey}`
            localStorage.setItem(key, JSON.stringify(itemsPayload || []))
          } catch (err) {
            console.error('localStorage save error', err)
          }
          setPartRows([createPartRow()])
          console.debug('parts master updated from work-order save', updated)
          // parts を再取得して UI を更新
          try {
            const refreshed = await fetch('/api/heater/parts-master')
            if (refreshed.ok) {
              const data = await refreshed.json()
              if (Array.isArray(data)) {
                const mapped = data.map((p: any, i: number) => ({ id: p.part_key || p.id || p.product_code || `pm-${i}`, product_code: p.product_code || '', name: p.part_name || p.name || '', cost_price: p.cost_price || 0 }))
                setPartsMaster(mapped)
                const updated = mapped.find((pp: any) => pp.id === selectedPartKey || String(pp.id) === String(selectedPartKey))
                if (updated) {
                  setSelectedPartKey('')
                  setTimeout(() => setSelectedPartKey(updated.id), 10)
                }
              }
            }
          } catch (err) {
            console.error('refresh parts after save failed', err)
          }
        } catch (err) {
          console.error('parts master update error', err)
          alert('パーツマスタの更新に失敗しました')
        }
      }
    } catch (error) {
      console.error('save error:', error)
      alert('保存処理でエラーが発生しました')
    }
  }

  const handleMigrateLineLocalStorage = async () => {
    if (!confirm('ローカル保存のL指令明細をDBに移行します。よろしいですか？')) return

    const keys = Object.keys(localStorage).filter(key => key.startsWith('linecost:'))
    if (keys.length === 0) {
      alert('移行対象のローカル明細がありません')
      return
    }

    let successCount = 0
    let failCount = 0

    for (let i = 0; i < keys.length; i += 1) {
      const key = keys[i]
      const partKey = key.replace('linecost:', '')
      try {
        const raw = localStorage.getItem(key)
        const parsed = raw ? JSON.parse(raw) : []
        if (!Array.isArray(parsed) || parsed.length === 0) continue

        const itemsPayload = parsed.map((item: any, idx: number) => ({
          line_no: idx + 1,
          component_name: item.component_name ?? null,
          product_code: item.product_code ?? '',
          part_name: item.part_name ?? '',
          spec: item.spec ?? '',
          quantity: toNumber(String(item.quantity ?? 0)),
          unit_price: toNumber(String(item.unit_price ?? 0)),
          material_cost: toNumber(String(item.material_cost ?? 0)),
          labor_cost: toNumber(String(item.labor_cost ?? item.labor ?? 0)),
          indirect_cost: toNumber(String(item.indirect_cost ?? 0)),
          line_total: toNumber(String(item.total ?? item.line_total ?? 0)),
          cost_type: item.cost_type ?? '加',
          master_type: 'ライン原価',
          master_id: partKey || null,
        }))

        const headerPayload = {
          total_material_cost: itemsPayload.reduce((s, r) => s + Number(r.material_cost || 0), 0),
          total_labor_cost: itemsPayload.reduce((s, r) => s + Number(r.labor_cost || 0), 0),
          total_indirect_cost: itemsPayload.reduce((s, r) => s + Number(r.indirect_cost || 0), 0),
          total_cost: itemsPayload.reduce((s, r) => s + Number(r.material_cost || 0) + Number(r.labor_cost || 0) + Number(r.indirect_cost || 0), 0),
        }

        const orderNo = buildLineOrderNo(partKey, `IMPORT-${Date.now()}-${i + 1}`)
        const res = await fetch('/api/work-order-costs', {
          method: 'POST',
          headers: { 'Content-Type': 'application/json' },
          body: JSON.stringify({ order_no: orderNo, work_order_id: null, header: headerPayload, items: itemsPayload }),
        })

        if (!res.ok) throw new Error('migrate failed')

        localStorage.removeItem(key)
        successCount += 1
      } catch (err) {
        console.error('linecost migrate error', key, err)
        failCount += 1
      }
    }

    alert(`移行完了: 成功 ${successCount} 件 / 失敗 ${failCount} 件`)
  }

  const paintPreviewSelection = (anchor: { row: number; col: number }, current: { row: number; col: number }) => {
    const root = previewGridRef.current
    if (!root) return
    const top = Math.min(anchor.row, current.row)
    const bottom = Math.max(anchor.row, current.row)
    const left = Math.min(anchor.col, current.col)
    const right = Math.max(anchor.col, current.col)
    root.querySelectorAll<HTMLElement>('[data-excel-row]').forEach((cell) => {
      const row = Number(cell.dataset.excelRow)
      const col = Number(cell.dataset.excelCol)
      cell.style.background = row >= top && row <= bottom && col >= left && col <= right ? '#0369a1' : ''
    })
  }

  const clearPreviewPaint = () => {
    previewGridRef.current?.querySelectorAll<HTMLElement>('[data-excel-row]').forEach((cell) => {
      cell.style.background = ''
    })
  }

  const previewCellFromPoint = (x: number, y: number) => {
    const target = document.elementFromPoint(x, y)
    const cell = target instanceof Element ? target.closest('[data-excel-row]') : null
    if (!(cell instanceof HTMLElement)) return null
    const row = Number(cell.dataset.excelRow)
    const col = Number(cell.dataset.excelCol)
    if (!Number.isFinite(row) || !Number.isFinite(col)) return null
    return { row, col }
  }

  const previewRangeLabel = (anchor: { row: number; col: number }, current: { row: number; col: number }) => {
    const columns = excelPreviewRef.current?.columns || []
    const left = Math.min(anchor.col, current.col)
    const right = Math.max(anchor.col, current.col)
    const top = Math.min(anchor.row, current.row)
    const bottom = Math.max(anchor.row, current.row)
    if (!columns[left] || !columns[right]) return ''
    return `${columns[left]}${top}:${columns[right]}${bottom}`
  }

  const loadExcelPreview = async (file: File, sheet = '') => {
    setIsPreviewing(true)
    try {
      const formData = new FormData()
      formData.append('file', file)
      formData.append('sheet', sheet)
      formData.append('preview', '1')
      const res = await fetch('/api/work-order-costs/analyze-excel', { method: 'POST', body: formData })
      const data = await res.json().catch(() => ({}))
      if (!res.ok) throw new Error(data.error || '表を表示できませんでした')
      const names = Array.isArray(data.sheet_names) ? data.sheet_names.map(String) : []
      setImportSheetNames(names)
      setImportSheet(String(data.sheet_name || names[0] || ''))
      setExcelPreview({
        columns: Array.isArray(data.columns) ? data.columns.map(String) : [],
        rows: Array.isArray(data.rows)
          ? data.rows
              .filter((row: { cells?: unknown }) => row && Array.isArray(row.cells))
              .map((row: { row?: number; cells: unknown[] }) => ({
                row: Number(row.row) || 0,
                cells: row.cells.map((cell) => String(cell ?? '')),
              }))
          : [],
        truncated_rows: Boolean(data.truncated_rows),
        truncated_cols: Boolean(data.truncated_cols),
      })
    } catch (err) {
      console.error('excel preview error:', err)
      setExcelPreview(null)
      setExcelAnalyzeNote(err instanceof Error ? err.message : '表を表示できませんでした')
    } finally {
      setIsPreviewing(false)
    }
  }

  const handleAnalyzeExcel = async (sheet = importSheet, range = importRange) => {
    if (!importFile) {
      alert('Excelファイルを選択してください')
      return
    }
    setIsImporting(true)
    setExcelAnalyzeNote('')
    try {
      const formData = new FormData()
      formData.append('file', importFile)
      formData.append('sheet', sheet)
      formData.append('range', range)
      formData.append('fiscal_year', String(fiscalYear))
      const res = await fetch('/api/work-order-costs/analyze-excel', { method: 'POST', body: formData })
      const data = await res.json().catch(() => ({}))
      if (!res.ok) throw new Error(data.error || '分析に失敗しました')
      const names = Array.isArray(data.sheet_names) ? data.sheet_names.map(String) : []
      setImportSheetNames(names)
      setImportSheet(String(data.sheet_name || names[0] || ''))
      setExcelDrafts(Array.isArray(data.rows) ? data.rows : [])
      const sourceLabel = data.source === 'ai'
        ? `AI分析（${data.model || '最新モデル'}）`
        : '列の読取'
      setExcelAnalyzeNote(
        [sourceLabel, data.note].filter(Boolean).join('。')
      )
    } catch (err) {
      console.error('excel analyze error:', err)
      alert(err instanceof Error ? err.message : '分析に失敗しました')
    } finally {
      setIsImporting(false)
    }
  }

  const handleChooseExcelProduct = (index: number, productCode: string) => {
    setExcelDrafts((prev) =>
      prev.map((row, rowIndex) => {
        if (rowIndex !== index) return row
        const chosen = row.candidates.find((candidate) => candidate.product_code === productCode) || null
        const unitPrice = chosen ? Number(chosen.cost_price || 0) : 0
        const material = Math.round(row.quantity * unitPrice)
        return {
          ...row,
          product_code: chosen?.product_code || '',
          product_name: chosen?.name || '',
          unit_price: unitPrice,
          material_cost: material,
          indirect_cost: calcComponentIndirect(material, 0, '加', fiscalYear),
          status: chosen ? 'matched' : row.candidates.length > 0 ? 'choose' : 'unmatched',
        }
      })
    )
  }

  const handleApplyExcelDrafts = () => {
    if (excelDrafts.length === 0) return
    const nextRows: PartRow[] = excelDrafts.map((row) => ({
      ...createPartRow(),
      component_name: row.material_name,
      product_code: row.product_code,
      part_name: row.product_name || row.material_name,
      spec: row.spec,
      quantity: String(row.quantity),
      unit_price: row.unit_price > 0 ? String(row.unit_price) : '',
      material_cost: String(row.material_cost || 0),
      labor_cost: '0',
      indirect_cost: String(row.indirect_cost || 0),
      cost_type: '加',
    }))
    setPartRows((prev) => {
      const hasExisting = prev.some(
        (row) =>
          String(row.component_name || '').trim() ||
          String(row.product_code || '').trim() ||
          String(row.part_name || '').trim() ||
          String(row.spec || '').trim() ||
          toNumber(row.unit_price) !== 0 ||
          toNumber(row.material_cost) !== 0 ||
          toNumber(row.labor_cost) !== 0 ||
          toNumber(row.indirect_cost) !== 0
      )
      if (!hasExisting) return nextRows
      return [...prev, ...nextRows]
    })
    setExcelAnalyzeNote(`${nextRows.length}行を既存の明細の下に追加しました。残す場合は保存してください`)
  }

  const calculateRowTotal = (row: PartRow) => {
    return toNumber(row.material_cost) + toNumber(row.labor_cost) + toNumber(row.indirect_cost)
  }

  const headerLaborCost = isAutoLaborMode ? calculateAutoLaborCost() : toNumber(laborCost)
  // 工賃欄の金額と同じ基準で間接費を出す。保存済みの 0 や読込の遅れで 40% が消えないようにする。
  const headerLaborIndirectCost = isPartWithoutLine
    ? 0
    : calcLaborIndirectFromLabor(headerLaborCost, fiscalYear)
  const partMaterialTotal = partRows.reduce((sum, row) => sum + toNumber(row.material_cost), 0)
  const partLaborTotal = partRows.reduce((sum, row) => sum + toNumber(row.labor_cost), 0)
  const partIndirectTotal = partRows.reduce((sum, row) => sum + toNumber(row.indirect_cost), 0)
  const productionQty = mode === 'order'
    ? Math.max(1, Number(selectedOrder?.qty || 1))
    : 1
  const constituentQty = mode === 'order'
    ? constituentPartQuantity(selectedBranch)
    : mode === 'line'
      ? constituentPartQuantity(selectedLinePart)
      : 1

  const lineInstructionMaterial = partsForLineDropdown.reduce((sum, part) => {
    const rows = part.id === selectedPartKey
      ? partRows
      : lineInstructionItems.filter((item) =>
          itemBelongsToLinePart(item, selectedLine?.line_code || '', {
            branch_no: part.branch_no,
            part_key: part.id,
          })
        )
    const qty = constituentPartQuantity(part)
    return sum + Math.round(rows.reduce((inner, row) => inner + toNumber(row.material_cost), 0) * qty)
  }, 0)
  const lineInstructionPartIndirect = partsForLineDropdown.reduce((sum, part) => {
    const rows = part.id === selectedPartKey
      ? partRows
      : lineInstructionItems.filter((item) =>
          itemBelongsToLinePart(item, selectedLine?.line_code || '', {
            branch_no: part.branch_no,
            part_key: part.id,
          })
        )
    const qty = constituentPartQuantity(part)
    return sum + Math.round(rows.reduce((inner, row) => inner + toNumber(row.indirect_cost), 0) * qty)
  }, 0)

  const materialTotal = mode === 'line'
    ? isPartWithoutLine
      ? Math.round(partMaterialTotal)
      : lineInstructionMaterial
    : Math.round(partMaterialTotal * constituentQty)
  const laborTotal = mode === 'line'
    ? isPartWithoutLine
      ? 0
      : headerLaborCost
    : headerLaborCost + Math.round(partLaborTotal * constituentQty)
  const indirectTotal = mode === 'line'
    ? isPartWithoutLine
      ? Math.round(partIndirectTotal)
      : headerLaborIndirectCost + lineInstructionPartIndirect
    : headerLaborIndirectCost + Math.round(partIndirectTotal * constituentQty)
  const grandTotal = materialTotal + laborTotal + indirectTotal

  const qtyMaterialTotal = Math.round(materialTotal * productionQty)
  const qtyLaborTotal = Math.round(laborTotal * productionQty)
  const qtyIndirectTotal = Math.round(indirectTotal * productionQty)
  const qtyGrandTotal = qtyMaterialTotal + qtyLaborTotal + qtyIndirectTotal

  
  const yen = (value: number) => `¥${Math.round(value).toLocaleString('ja-JP')}`
  const printablePartRows = partRows.filter(
    (row) =>
      String(row.component_name || '').trim() ||
      String(row.product_code || '').trim() ||
      String(row.part_name || '').trim() ||
      toNumber(row.material_cost) !== 0 ||
      toNumber(row.labor_cost) !== 0 ||
      toNumber(row.indirect_cost) !== 0
  )
  const printTitle = mode === 'order' ? 'D指令原価' : mode === 'line' ? 'L指令原価' : '製品パーツ計算'
  const selectedModel = heaterModels.find((model) => model.model === selectedHeaterModel) || null

  return (
    <>
    <div className="min-h-screen bg-[radial-gradient(circle_at_top,_rgba(254,242,242,0.65),_transparent_60%),linear-gradient(180deg,#0f172a_0%,#111827_45%,#020617_100%)] p-6 sm:p-10 print:hidden">
      <div className="mx-auto max-w-[1600px]">
        <div className="flex flex-col gap-4 sm:flex-row sm:items-center sm:justify-between mb-8">
          <div>
            <div className="flex items-center gap-4">
              <p className="text-rose-200 text-sm uppercase tracking-[0.35em]">Order Costing</p>
              <div className="ml-4 inline-flex flex-wrap bg-slate-800 rounded-full p-1 gap-0.5">
                <button className={`px-3 py-1 rounded-full text-sm ${mode === 'order' ? 'bg-rose-500 text-white' : 'text-slate-300'}`} onClick={() => setMode('order')}>D指令</button>
                <button className={`px-3 py-1 rounded-full text-sm ${mode === 'line' ? 'bg-cyan-500 text-white' : 'text-slate-300'}`} onClick={() => setMode('line')}>L指令</button>
                <button className={`px-3 py-1 rounded-full text-sm ${mode === 'parts' ? 'bg-emerald-500 text-white' : 'text-slate-300'}`} onClick={() => setMode('parts')}>製品パーツ計算</button>
              </div>
            </div>
            <h1 className="text-3xl sm:text-4xl font-semibold text-white">
              {mode === 'order' ? 'D指令原価' : mode === 'line' ? 'L指令原価' : '製品パーツ計算'}
            </h1>
            <p className="mt-2 text-sm text-slate-300">
              {mode === 'order'
                ? `D指令ごとの材料費・工賃・間接費を編集・保存します（${formatFiscalYearLabel(fiscalYear)}）`
                : mode === 'line'
                  ? `構成パーツごとに材料費を計算し、工費は日報のL指令コード単位で全体に1回だけ足します。全パーツの合計がこのL指令の原価です（${formatFiscalYearLabel(fiscalYear)}）。`
                  : '機種を選ぶと該当パーツが表示されます。パーツをクリックして原価計算できます。年度は使いません。'}
            </p>
            {mode === 'line' && partsReturnModel && (
              partsReturnFrom === 'bom' ? (
                <Link
                  href={`/heater/bom?model=${encodeURIComponent(partsReturnModel)}`}
                  className="mt-3 inline-flex rounded-full border border-violet-400/50 bg-violet-950/40 px-4 py-1.5 text-xs font-semibold text-violet-200 hover:bg-violet-900/50"
                >
                  ← 部品表BOM（{partsReturnModel}）に戻る
                </Link>
              ) : (
                <button
                  type="button"
                  onClick={() => {
                    setMode('parts')
                    setSelectedHeaterModel(partsReturnModel)
                  }}
                  className="mt-3 rounded-full border border-emerald-400/50 bg-emerald-950/40 px-4 py-1.5 text-xs font-semibold text-emerald-200 hover:bg-emerald-900/50"
                >
                  ← 製品パーツ計算（{partsReturnModel}）に戻る
                </button>
              )
            )}
          </div>
          <div className="flex items-center gap-3">
            <button
              type="button"
              onClick={() => window.print()}
              className="px-6 py-2 rounded-full border border-sky-300/60 bg-sky-900/40 text-sky-100 hover:border-sky-200 hover:text-white transition"
            >
              印刷
            </button>
            <Link href="/">
              <button className="px-6 py-2 rounded-full border border-rose-300/50 text-rose-100 hover:border-rose-200 hover:text-white transition">
                ← ホーム
              </button>
            </Link>
          </div>
        </div>

        <div className="bg-slate-900/95 rounded-3xl border-2 border-slate-700 shadow-2xl p-6 sm:p-8">
          {mode === 'parts' ? (
            <div className="space-y-6">
              <div className="flex flex-wrap items-end gap-3">
                <div className="min-w-[260px] flex-1">
                  <label className="text-sm font-semibold text-emerald-200">機種（製品）</label>
                  <select
                    value={selectedHeaterModel}
                    onChange={(e) => setSelectedHeaterModel(e.target.value)}
                    className="mt-2 w-full rounded-xl border-2 border-emerald-600/50 bg-slate-800 px-4 py-3 text-slate-100 font-medium focus:border-emerald-400 focus:outline-none"
                  >
                    <option value="">機種を選択してください</option>
                    {heaterModels.map((m) => (
                      <option key={m.model} value={m.model}>
                        {m.model}{m.name ? ` - ${m.name}` : ''}
                      </option>
                    ))}
                  </select>
                </div>
                {selectedHeaterModel && (
                  <button
                    type="button"
                    onClick={() => setShowNewBomPartForm((v) => !v)}
                    className="rounded-xl bg-emerald-600 px-5 py-3 text-sm font-bold text-white hover:bg-emerald-500"
                  >
                    {showNewBomPartForm ? '登録フォームを閉じる' : '＋ パーツ新規登録'}
                  </button>
                )}
                {selectedHeaterModel && (
                  <Link href={`/heater/bom?model=${encodeURIComponent(selectedHeaterModel)}`}>
                    <button type="button" className="rounded-xl border border-orange-400/50 bg-orange-950/40 px-4 py-3 text-sm font-semibold text-orange-100">
                      BOM設定
                    </button>
                  </Link>
                )}
                {selectedHeaterModel && (
                  <button
                    type="button"
                    disabled={realtimeCostLoading || partsCostLoading}
                    onClick={() => void handleApplyRealtimeCost()}
                    className="rounded-xl bg-amber-600 px-5 py-3 text-sm font-bold text-white hover:bg-amber-500 disabled:opacity-50"
                    title="工程管理表の平均STを機種工費に適用します。該当がなければ平均STを手入力できます"
                  >
                    {realtimeCostLoading ? '平均STを検索中…' : 'リアルタイム原価'}
                  </button>
                )}
                {realtimeCostActive && (
                  <button
                    type="button"
                    onClick={clearRealtimeCost}
                    className="rounded-xl border border-slate-500 bg-slate-800 px-4 py-3 text-sm font-semibold text-slate-200 hover:border-slate-400"
                    title="この画面の表示だけ現行BOMに戻します。原価帳票への適用は残ります"
                  >
                    元の原価表示に戻す
                  </button>
                )}
              </div>

              {(realtimeCostPanelOpen || realtimeCostCandidates.length > 0) && (
                <div className="rounded-2xl border border-amber-500/40 bg-amber-950/30 px-4 py-3 text-sm text-amber-100 space-y-3">
                  {realtimeCostCandidates.length > 0 && (
                  <div>
                    <p className="font-bold text-amber-200">平均STがある工程から選択</p>
                    <p className="mt-1 text-xs text-slate-400">
                      機種・関連D指令・ロット実績がある対象のうち、年平均STがあるものだけを表示します。行の「適用」で機種工費に反映し、原価帳票の機種別一覧にも保存されます。
                    </p>
                  </div>
                  )}
                  {showManualAverageSt && (
                    <div className="rounded-xl border border-sky-500/40 bg-sky-950/40 px-3 py-3 space-y-3">
                      <div>
                        <p className="font-bold text-sky-100">平均STを手入力</p>
                        <p className="mt-1 text-xs text-slate-300">
                          {realtimeCostNotice ||
                            '選択中の機種自体の平均STがありません。下の一覧は関連指令や別機種です。この機種の1台あたり平均ST（分）を入力すると、工費と工費間接費に反映します。'}
                        </p>
                      </div>
                      <div className="flex flex-wrap items-end gap-3">
                        <label className="block text-xs text-slate-300">
                          平均ST（分/台）
                          <input
                            type="number"
                            min={1}
                            step={1}
                            inputMode="decimal"
                            value={manualStInput}
                            onChange={(e) => setManualStInput(e.target.value)}
                            placeholder="例: 960"
                            className="mt-1 w-40 rounded-lg border border-sky-500/40 bg-slate-900 px-3 py-2 text-sm text-white"
                          />
                        </label>
                        <button
                          type="button"
                          onClick={() => void applyManualAverageSt()}
                          disabled={realtimeCostSaving || manualStQuote.st_minutes <= 0}
                          className="rounded-lg bg-sky-600 px-4 py-2 text-xs font-bold text-white hover:bg-sky-500 disabled:opacity-50"
                        >
                          {realtimeCostSaving && selectedRealtimeCostId?.startsWith('manual:')
                            ? '保存中…'
                            : '工費に反映'}
                        </button>
                      </div>
                      {manualStQuote.st_minutes > 0 && (
                        <p className="text-xs text-sky-100/90">
                          {formatFiscalYearLabel(fiscalYear)} 工費 {manualStQuote.formula}
                          {' ＝ '}¥{manualStQuote.labor_cost.toLocaleString('ja-JP')}
                          {' ／ 工費間接費 = 工費 × '}
                          {manualIndirectPercent}%
                          {' ＝ ¥'}
                          {manualStQuote.indirect_cost.toLocaleString('ja-JP')}
                        </p>
                      )}
                    </div>
                  )}
                  {realtimeCostCandidates.length > 0 && (
                  <div className="overflow-x-auto rounded-xl border border-amber-500/20">
                    <table className="min-w-full text-left text-xs">
                      <thead className="bg-amber-950/60 text-amber-100/80">
                        <tr>
                          <th className="px-3 py-2 font-semibold">区分</th>
                          <th className="px-3 py-2 font-semibold">対象</th>
                          <th className="px-3 py-2 font-semibold">規格</th>
                          <th className="px-3 py-2 font-semibold">関係</th>
                          <th className="px-3 py-2 font-semibold text-right">年度</th>
                          <th className="px-3 py-2 font-semibold text-right">1台ST</th>
                          <th className="px-3 py-2 font-semibold text-right">完成台数</th>
                          <th className="px-3 py-2 font-semibold text-right">機種工費</th>
                          <th className="px-3 py-2 font-semibold text-right">間接費</th>
                          <th className="px-3 py-2 font-semibold text-center">操作</th>
                        </tr>
                      </thead>
                      <tbody>
                        {realtimeCostCandidates.map((candidate) => {
                          const selected = selectedRealtimeCostId === candidate.id
                          const typeLabel =
                            candidate.target_type === 'model'
                              ? '機種'
                              : candidate.target_type === 'line'
                                ? 'L指令'
                                : 'D指令'
                          return (
                            <tr
                              key={candidate.id}
                              className={`border-t border-amber-500/10 ${
                                selected ? 'bg-amber-900/40' : 'bg-slate-950/30'
                              }`}
                            >
                              <td className="px-3 py-2 whitespace-nowrap">{typeLabel}</td>
                              <td className="px-3 py-2">
                                <p className="font-semibold text-amber-50">{candidate.target_code}</p>
                                <p className="text-slate-400">{candidate.target_name}</p>
                              </td>
                              <td className="px-3 py-2 whitespace-nowrap text-amber-100/80">
                                {candidate.spec_label || (candidate.target_type === 'model' ? '—' : '全体')}
                              </td>
                              <td className="px-3 py-2 whitespace-nowrap text-amber-100/80">
                                {candidate.relation_label}
                              </td>
                              <td className="px-3 py-2 text-right whitespace-nowrap">
                                {candidate.fiscal_year_label}
                              </td>
                              <td className="px-3 py-2 text-right font-bold text-sky-200 whitespace-nowrap">
                                {candidate.st_minutes.toLocaleString('ja-JP')}分
                              </td>
                              <td className="px-3 py-2 text-right whitespace-nowrap">
                                {candidate.annual_completed_qty.toLocaleString('ja-JP')}
                              </td>
                              <td className="px-3 py-2 text-right font-bold text-amber-300 whitespace-nowrap">
                                ¥{Math.round(candidate.labor_cost).toLocaleString()}
                              </td>
                              <td className="px-3 py-2 text-right text-orange-200 whitespace-nowrap">
                                ¥{Math.round(candidate.indirect_cost).toLocaleString()}
                              </td>
                              <td className="px-3 py-2 text-center">
                                <button
                                  type="button"
                                  onClick={() => void applyRealtimeCostCandidate(candidate)}
                                  disabled={realtimeCostSaving}
                                  className={`rounded-lg px-3 py-1 text-xs font-bold disabled:opacity-50 ${
                                    selected
                                      ? 'bg-emerald-600 text-white'
                                      : 'border border-amber-400/60 bg-amber-900/50 text-amber-100 hover:bg-amber-800/70'
                                  }`}
                                >
                                  {selected
                                    ? realtimeCostSaving
                                      ? '保存中…'
                                      : realtimeCostPersisted
                                        ? '適用済'
                                        : '適用中'
                                    : '適用'}
                                </button>
                              </td>
                            </tr>
                          )
                        })}
                      </tbody>
                    </table>
                  </div>
                  )}
                  {realtimeCostActive && realtimeCostInfo && (
                    <div className="rounded-xl border border-amber-400/30 bg-slate-950/40 px-3 py-2">
                      <p className="font-bold text-amber-200">
                        適用中：{realtimeCostInfo.applied_label || '工程管理表の年間平均'}
                        {realtimeCostPersisted ? '（原価帳票に反映）' : ''}
                      </p>
                      <p className="mt-1 text-xs text-amber-100/90">
                        {realtimeCostInfo.fiscal_year_label ? `${realtimeCostInfo.fiscal_year_label} ` : ''}
                        1台当たり制作時間 {realtimeCostInfo.st_minutes.toLocaleString('ja-JP')} 分
                        {realtimeCostInfo.formula ? ` → 工費 ${realtimeCostInfo.formula}` : ''}
                        {` ／ 工費間接費 = 工費 × ${appliedLaborIndirectPercent}%`}
                      </p>
                      {realtimeCostInfo.work_groups.length > 0 && (
                        <ul className="mt-1 space-y-0.5 text-xs text-amber-100/80">
                          {realtimeCostInfo.work_groups.map((g) => (
                            <li key={g.work_group_code}>
                              {g.work_group_name || g.work_group_code}：
                              {g.avg_st_minutes.toLocaleString('ja-JP')} 分/台
                            </li>
                          ))}
                        </ul>
                      )}
                    </div>
                  )}
                </div>
              )}

              <div className="rounded-2xl border border-indigo-500/40 bg-indigo-950/20 p-4 space-y-3">
                <div className="flex flex-wrap items-center justify-between gap-2">
                  <div>
                    <p className="text-sm font-bold text-indigo-200">Excel自動取込</p>
                    <p className="text-xs text-slate-400 mt-1">
                      パーツ一覧: 機種 / パーツキー / パーツ名 / グループ（任意・未指定時は自動推定） / BOM数量は常に1
                      {selectedHeaterModel ? '（機種列が空なら選択中の機種を使用）' : ''}
                    </p>
                    <p className="text-xs text-slate-500 mt-1">
                      原価計算欄: 構成部品名 / 製品コード / 部品名 / 規格 / 数量 / 単価 / 材料費 / 工賃（同一パーツキーの複数行＝明細）。間接費は材料費の5%で取り込む（ファイルの間接費・合計は使わない）。工費の40%は取込後に工賃へ掛ける。加の30%は26年度以前の過去データ用
                    </p>
                  </div>
                  <button
                    type="button"
                    onClick={() => {
                      const header = [
                        '機種',
                        '部品キー',
                        'パーツ名',
                        'グループ',
                        '構成部品名',
                        '製品コード',
                        '部品名',
                        '規格',
                        '数量',
                        '単価',
                        '材料費',
                        '工賃',
                        '間接費',
                        '合計',
                      ]
                      const rows = [
                        ['SP-60S-3T', 'A3B0758', '発生機上段ユニットアングル', '発生機上段', '', '84008700', '鉄　アングル', 't3×30×30×5.5m', 10.816, 207, 2239, '', 672, 2911],
                        ['SP-60S-3T', 'A3B0758', '発生機上段ユニットアングル', '発生機上段', '', '', '溶接ワイヤー', '1φ', 2, 4, 8, '', 2, 10],
                        ['SP-60S-3T', 'A3B0760B', '発生機側板パネル', '発生機上段', '', '84025500', 'カラー鋼板', 't0.5×914×2060', 2, 2720, 5440, '', 1632, 7072],
                        ['SP-60S-3T', 'SP-60工費', '工費', '工費', '', '', '工賃', '', 1, 4500, 0, 4500, 0, 4500],
                      ]
                      const content = [buildCsvRow(header), ...rows.map((r) => buildCsvRow(r))].join('\r\n')
                      downloadCsv('機種別原価取込サンプル.csv', content)
                    }}
                    className="rounded-full border border-indigo-400/50 bg-indigo-900/40 px-4 py-1.5 text-xs font-semibold text-indigo-100 hover:bg-indigo-800/50"
                  >
                    サンプルCSVをダウンロード
                  </button>
                </div>
                <div className="flex flex-wrap items-center gap-3">
                  <input
                    type="file"
                    accept=".csv,.xlsx,.xls"
                    onChange={(e) => {
                      setModelCostImportFile(e.target.files?.[0] ?? null)
                      setModelCostImportResult(null)
                    }}
                    className="rounded-xl border border-indigo-500/50 bg-slate-900 px-3 py-2 text-sm text-indigo-100 file:mr-3 file:rounded-full file:border-0 file:bg-indigo-600 file:px-3 file:py-1 file:text-white"
                  />
                  <button
                    type="button"
                    disabled={modelCostImporting || !modelCostImportFile}
                    onClick={() => void handleImportModelCostExcel()}
                    className="rounded-xl bg-indigo-600 px-5 py-2.5 text-sm font-bold text-white hover:bg-indigo-500 disabled:opacity-50"
                  >
                    {modelCostImporting ? '取込中…' : 'Excel取込実行'}
                  </button>
                </div>
                {modelCostImportResult && (
                  <p className="text-sm text-emerald-300">{modelCostImportResult}</p>
                )}
              </div>

              {partsCostError && (
                <div className="rounded-xl border border-rose-500/40 bg-rose-950/40 px-4 py-3 text-sm text-rose-200 whitespace-pre-wrap">
                  {partsCostError}
                </div>
              )}

              {!selectedHeaterModel ? (
                <div className="rounded-2xl border border-dashed border-slate-600 px-6 py-12 text-center text-slate-400">
                  機種を選択すると、該当パーツ一覧が表示されます
                </div>
              ) : (
                <>
                  <div className={`grid grid-cols-2 gap-3 ${realtimeCostActive ? 'md:grid-cols-3 xl:grid-cols-6' : 'md:grid-cols-3'}`}>
                    <div className="rounded-2xl border border-slate-600 bg-slate-950/60 p-4">
                      <p className="text-xs text-slate-400">機種</p>
                      <p className="mt-1 font-mono text-lg font-bold text-emerald-300">{selectedHeaterModel}</p>
                    </div>
                    <div className="rounded-2xl border border-slate-600 bg-slate-950/60 p-4">
                      <p className="text-xs text-slate-400">パーツ数</p>
                      <p className="mt-1 text-xl font-bold text-sky-300">{displayModelBomParts.length}</p>
                    </div>
                    {realtimeCostActive && realtimeCostInfo && (
                      <>
                        <div className="rounded-2xl border border-sky-500/40 bg-sky-950/30 p-4">
                          <p className="text-xs text-sky-200/80">1台当たり制作時間</p>
                          <p className="mt-1 text-xl font-bold text-sky-200">
                            {realtimeCostInfo.st_minutes.toLocaleString('ja-JP')}
                            <span className="ml-1 text-sm font-semibold text-sky-300/80">分</span>
                          </p>
                        </div>
                        <div className="rounded-2xl border border-amber-500/50 bg-amber-950/40 p-4">
                          <p className="text-xs text-amber-200/80">機種工費</p>
                          <p className="mt-1 text-2xl font-extrabold text-amber-300">
                            ¥{Math.round(realtimeCostInfo.labor_cost).toLocaleString()}
                          </p>
                        </div>
                        <div className="rounded-2xl border border-orange-500/40 bg-orange-950/30 p-4">
                          <p className="text-xs text-orange-200/80">工費間接費（{appliedLaborIndirectPercent}%）</p>
                          <p className="mt-1 text-xl font-bold text-orange-200">
                            ¥{Math.round(realtimeCostInfo.indirect_cost).toLocaleString()}
                          </p>
                        </div>
                      </>
                    )}
                    <div className="rounded-2xl border border-yellow-500/40 bg-yellow-950/30 p-4">
                      <p className="text-xs text-yellow-200/80">
                        BOM合計（1台）{realtimeCostActive ? '・機種工費込' : ''}
                      </p>
                      <p className="mt-1 text-2xl font-extrabold text-yellow-300">¥{Math.round(displayModelBomGrandTotal).toLocaleString()}</p>
                    </div>
                  </div>

                  {showNewBomPartForm && (
                    <div className="rounded-2xl border border-emerald-600/40 bg-emerald-950/20 p-5 space-y-4">
                      <h3 className="text-sm font-bold text-emerald-200">この機種にパーツを新規登録</h3>
                      <div className="grid grid-cols-1 md:grid-cols-3 gap-3">
                        <div>
                          <label className="block text-xs text-slate-400 mb-1">部品キー *</label>
                          <input
                            value={newBomPart.part_key}
                            onChange={(e) => setNewBomPart({ ...newBomPart, part_key: e.target.value })}
                            className="w-full rounded-lg border border-slate-600 bg-slate-900 px-3 py-2 text-sm text-white"
                            placeholder="例: SGR300-FRAME"
                          />
                        </div>
                        <div>
                          <label className="block text-xs text-slate-400 mb-1">品名 *</label>
                          <input
                            value={newBomPart.part_name}
                            onChange={(e) => setNewBomPart({ ...newBomPart, part_name: e.target.value })}
                            className="w-full rounded-lg border border-slate-600 bg-slate-900 px-3 py-2 text-sm text-white"
                          />
                        </div>
                        <div>
                          <label className="block text-xs text-slate-400 mb-1">グループ</label>
                          <select
                            value={newBomPart.part_group}
                            onChange={(e) =>
                              setNewBomPart({
                                ...newBomPart,
                                part_group: e.target.value,
                              })
                            }
                            className="w-full rounded-lg border border-slate-600 bg-slate-900 px-3 py-2 text-sm text-white"
                          >
                            {selectableGroupNames.map((label) => (
                              <option key={label} value={label}>
                                {label}
                              </option>
                            ))}
                          </select>
                        </div>
                        <div>
                          <label className="block text-xs text-slate-400 mb-1">1台当たり必要数</label>
                          <input
                            type="number"
                            min="0"
                            step="0.01"
                            value={newBomPart.quantity}
                            onChange={(e) => setNewBomPart({ ...newBomPart, quantity: parseFloat(e.target.value) || 0 })}
                            className="w-full rounded-lg border border-slate-600 bg-slate-900 px-3 py-2 text-sm text-white"
                          />
                        </div>
                        <div>
                          <label className="block text-xs text-slate-400 mb-1">製品コード</label>
                          <input
                            value={newBomPart.product_code}
                            onChange={(e) => setNewBomPart({ ...newBomPart, product_code: e.target.value })}
                            className="w-full rounded-lg border border-slate-600 bg-slate-900 px-3 py-2 text-sm text-white"
                          />
                        </div>
                        <div>
                          <label className="block text-xs text-slate-400 mb-1">規格</label>
                          <input
                            value={newBomPart.spec}
                            onChange={(e) => setNewBomPart({ ...newBomPart, spec: e.target.value })}
                            className="w-full rounded-lg border border-slate-600 bg-slate-900 px-3 py-2 text-sm text-white"
                          />
                        </div>
                        <div>
                          <label className="block text-xs text-slate-400 mb-1">初期単価 (¥)</label>
                          <input
                            type="number"
                            min="0"
                            step="0.01"
                            value={newBomPart.cost_price}
                            onChange={(e) => setNewBomPart({ ...newBomPart, cost_price: parseFloat(e.target.value) || 0 })}
                            className="w-full rounded-lg border border-slate-600 bg-slate-900 px-3 py-2 text-sm text-white"
                          />
                        </div>
                      </div>
                      <button
                        type="button"
                        disabled={newBomPartSaving}
                        onClick={() => void handleRegisterBomPart()}
                        className="rounded-xl bg-emerald-600 px-5 py-2.5 text-sm font-bold text-white hover:bg-emerald-500 disabled:opacity-50"
                      >
                        {newBomPartSaving ? '登録中…' : 'パーツ＋BOM登録'}
                      </button>
                    </div>
                  )}

                  <div>
                    <div className="mb-2 flex flex-wrap items-center justify-between gap-2">
                      <p className="text-sm font-bold text-slate-200">
                        機種パーツ一覧
                        <span className="ml-2 text-xs font-normal text-slate-400">
                          {groupEditMode
                            ? 'グループ編集モード（区分変更後に「完了」）'
                            : '行をクリックするとL指令形式で原価計算できます'}
                        </span>
                      </p>
                      <div className="flex flex-wrap items-center gap-2">
                        <button
                          type="button"
                          disabled={!selectedHeaterModel || modelBomParts.length === 0}
                          onClick={() => {
                            setGroupEditMode((prev) => {
                              const next = !prev
                              if (!next) {
                                setSelectedBulkPartKeys(new Set())
                                setShowUncategorizedOnly(false)
                              }
                              return next
                            })
                          }}
                          className={`rounded-lg border px-3 py-1.5 text-xs font-semibold ${
                            groupEditMode
                              ? 'border-emerald-400/70 bg-emerald-900/50 text-emerald-100'
                              : 'border-slate-500/60 bg-slate-900/60 text-slate-200 hover:bg-slate-800/80'
                          } disabled:opacity-50`}
                        >
                          {groupEditMode ? 'グループ編集 完了' : 'グループ編集'}
                        </button>
                        <button
                          type="button"
                          disabled={backfillingGroups || !selectedHeaterModel || modelBomParts.length === 0}
                          onClick={() => void handleBackfillPartGroups()}
                          className="rounded-lg border border-violet-500/60 bg-violet-950/40 px-3 py-1.5 text-xs font-semibold text-violet-200 hover:bg-violet-900/50 disabled:opacity-50"
                        >
                          {backfillingGroups ? 'グループ設定中…' : 'グループ自動設定'}
                        </button>
                      </div>
                    </div>

                    {groupEditMode && (
                      <div className="mb-3 rounded-xl border border-emerald-500/40 bg-emerald-950/20 p-3 space-y-4">
                        <div>
                          <p className="text-xs font-bold text-emerald-200 mb-2">
                            グループ名管理（この機種専用）
                            {modelProductCategory ? (
                              <span className="ml-2 font-normal text-slate-400">
                                カテゴリ: {modelProductCategory}
                              </span>
                            ) : null}
                          </p>
                          {groupDefsLoading ? (
                            <p className="text-xs text-slate-400">グループ定義を読み込み中…</p>
                          ) : (
                            <ul className="space-y-2">
                              {modelBomGroupDefs.map((g) => (
                                <li
                                  key={g.group_name}
                                  className="flex flex-wrap items-center gap-2 rounded-lg border border-slate-700 bg-slate-900/60 px-3 py-2"
                                >
                                  <input
                                    value={editingGroupNames[g.group_name] ?? g.group_name}
                                    onChange={(e) =>
                                      setEditingGroupNames((prev) => ({
                                        ...prev,
                                        [g.group_name]: e.target.value,
                                      }))
                                    }
                                    className="min-w-[10rem] flex-1 rounded-lg border border-slate-600 bg-slate-950 px-2 py-1 text-sm text-white"
                                  />
                                  <button
                                    type="button"
                                    disabled={groupNameSaving === g.group_name}
                                    onClick={() => void handleRenameBomGroupName(g.group_name)}
                                    className="rounded-lg border border-cyan-500/50 bg-cyan-950/40 px-2 py-1 text-xs text-cyan-200 hover:bg-cyan-900/50 disabled:opacity-50"
                                  >
                                    {groupNameSaving === g.group_name ? '保存中…' : '名前変更'}
                                  </button>
                                  <button
                                    type="button"
                                    disabled={groupNameSaving === g.group_name}
                                    onClick={() => void handleDeleteBomGroupName(g.group_name)}
                                    className="rounded-lg border border-red-500/50 bg-red-950/40 px-2 py-1 text-xs text-red-300 hover:bg-red-900/50 disabled:opacity-50"
                                  >
                                    削除
                                  </button>
                                </li>
                              ))}
                            </ul>
                          )}
                          <div className="mt-3 flex flex-wrap items-center gap-2">
                            <input
                              value={newGroupNameInput}
                              onChange={(e) => setNewGroupNameInput(e.target.value)}
                              placeholder="新しいグループ名"
                              className="min-w-[12rem] rounded-lg border border-slate-600 bg-slate-950 px-3 py-1.5 text-sm text-white"
                            />
                            <button
                              type="button"
                              disabled={groupNameSaving === '__new__'}
                              onClick={() => void handleAddBomGroupName()}
                              className="rounded-lg border border-emerald-500/60 bg-emerald-900/40 px-3 py-1.5 text-xs font-semibold text-emerald-200 hover:bg-emerald-800/50 disabled:opacity-50"
                            >
                              {groupNameSaving === '__new__' ? '追加中…' : 'グループ追加'}
                            </button>
                          </div>
                        </div>

                        <div className="border-t border-emerald-500/20 pt-3 space-y-3">
                        <div className="flex flex-wrap items-center gap-3 text-xs text-slate-300">
                          <label className="inline-flex items-center gap-2 cursor-pointer">
                            <input
                              type="checkbox"
                              checked={showUncategorizedOnly}
                              onChange={(e) => setShowUncategorizedOnly(e.target.checked)}
                              className="accent-emerald-500"
                            />
                            未分類のみ表示
                            {uncategorizedPartCount > 0 && (
                              <span className="rounded-full bg-amber-900/50 px-2 py-0.5 text-amber-200">
                                {uncategorizedPartCount}件
                              </span>
                            )}
                          </label>
                          <span className="text-slate-500">|</span>
                          <span>各行のグループ列、またはチェック＋一括変更</span>
                        </div>
                        <div className="flex flex-wrap items-center gap-2">
                          <select
                            value={bulkGroupTarget}
                            onChange={(e) => setBulkGroupTarget(e.target.value)}
                            className="rounded-lg border border-slate-600 bg-slate-900 px-2 py-1.5 text-xs text-slate-200"
                          >
                            {selectableGroupNames.map((label) => (
                              <option key={label} value={label}>
                                {label}
                              </option>
                            ))}
                          </select>
                          <button
                            type="button"
                            disabled={bulkGroupUpdating || selectedBulkPartKeys.size === 0}
                            onClick={() => void handleBulkUpdatePartGroup()}
                            className="rounded-lg border border-emerald-500/60 bg-emerald-900/40 px-3 py-1.5 text-xs font-semibold text-emerald-200 hover:bg-emerald-800/50 disabled:opacity-50"
                          >
                            {bulkGroupUpdating
                              ? '一括変更中…'
                              : `選択 ${selectedBulkPartKeys.size} 件を一括変更`}
                          </button>
                        </div>
                        </div>
                      </div>
                    )}

                    <div className="overflow-x-auto rounded-2xl border border-slate-700">
                      <table className="min-w-full text-sm">
                        <thead className="bg-slate-950 text-left text-xs text-slate-400">
                          <tr>
                            {groupEditMode && (
                              <th className="px-3 py-2 w-10">
                                <input
                                  type="checkbox"
                                  checked={
                                    filteredDisplayModelBomParts.length > 0 &&
                                    filteredDisplayModelBomParts.every((row) =>
                                      selectedBulkPartKeys.has(row.part_key)
                                    )
                                  }
                                  onChange={toggleSelectAllVisibleParts}
                                  className="accent-emerald-500"
                                  title="表示中を全選択"
                                />
                              </th>
                            )}
                            <th className="px-3 py-2">グループ</th>
                            <th className="px-3 py-2">部品キー</th>
                            <th className="px-3 py-2">品名</th>
                            <th className="px-3 py-2 text-right">数量</th>
                            <th className="px-3 py-2 text-right">単価</th>
                            <th className="px-3 py-2 text-right">材料費</th>
                            <th className="px-3 py-2 text-right">工賃</th>
                            <th className="px-3 py-2 text-right">間接費</th>
                            <th className="px-3 py-2 text-right">合計</th>
                            <th className="px-3 py-2 text-center">操作</th>
                          </tr>
                        </thead>
                        <tbody>
                          {partsCostLoading ? (
                            <tr>
                              <td colSpan={groupEditMode ? 11 : 10} className="px-3 py-8 text-center text-slate-500">読み込み中…</td>
                            </tr>
                          ) : filteredDisplayModelBomParts.length === 0 ? (
                            <tr>
                              <td colSpan={groupEditMode ? 11 : 10} className="px-3 py-8 text-center text-slate-500">
                                {showUncategorizedOnly
                                  ? '未分類のパーツはありません'
                                  : 'この機種にパーツがありません。「＋ パーツ新規登録」から追加してください'}
                              </td>
                            </tr>
                          ) : (
                            groupedModelBomParts.map((group) => {
                              const collapsed = Boolean(collapsedPartGroups[group.name])
                              return (
                                <Fragment key={`group-${group.name}`}>
                                  <tr
                                    className="border-t border-slate-700 bg-slate-900/90"
                                  >
                                    <td colSpan={groupEditMode ? 11 : 10} className="px-3 py-2">
                                      <button
                                        type="button"
                                        onClick={() => togglePartGroupCollapsed(group.name)}
                                        className="flex w-full items-center gap-3 text-left"
                                      >
                                        <span className="text-slate-400">{collapsed ? '▶' : '▼'}</span>
                                        <span className="text-sm font-bold text-violet-200">{group.name}</span>
                                        <span className="text-xs text-slate-400">{group.parts.length}件</span>
                                        <span className="ml-auto text-xs text-slate-300">
                                          小計 ¥{Math.round(group.subtotal).toLocaleString()}
                                          <span className="ml-3 text-slate-500">
                                            材料 ¥{Math.round(group.material_total).toLocaleString()} /
                                            工賃 ¥{Math.round(group.labor_total).toLocaleString()} /
                                            間接 ¥{Math.round(group.indirect_total).toLocaleString()}
                                          </span>
                                        </span>
                                      </button>
                                    </td>
                                  </tr>
                                  {!collapsed &&
                                    group.parts.map((row) => {
                                      const isRealtimeLaborRow =
                                        realtimeCostActive && isLaborFeePartRow(row)
                                      const isUncategorized = row.part_group === UNCATEGORIZED_BOM_GROUP
                                      return (
                                        <tr
                                          key={row.part_key}
                                          onClick={
                                            groupEditMode
                                              ? undefined
                                              : () => openPartCostEditor(row.part_key)
                                          }
                                          className={`border-t border-slate-800 ${
                                            groupEditMode
                                              ? isUncategorized
                                                ? 'bg-amber-950/20'
                                                : 'bg-slate-900/20'
                                              : `cursor-pointer hover:bg-cyan-950/40 ${
                                                  isRealtimeLaborRow ? 'bg-amber-950/30' : ''
                                                }`
                                          }`}
                                        >
                                          {groupEditMode && (
                                            <td
                                              className="px-3 py-2 text-center"
                                              onClick={(e) => e.stopPropagation()}
                                            >
                                              <input
                                                type="checkbox"
                                                checked={selectedBulkPartKeys.has(row.part_key)}
                                                onChange={() => toggleBulkPartSelection(row.part_key)}
                                                className="accent-emerald-500"
                                              />
                                            </td>
                                          )}
                                          <td className="px-3 py-2" onClick={(e) => e.stopPropagation()}>
                                            <select
                                              value={row.part_group}
                                              disabled={updatingPartGroupKey === row.part_key || bulkGroupUpdating}
                                              onChange={(e) =>
                                                void handleUpdatePartGroup(row.part_key, e.target.value)
                                              }
                                              className={`w-full min-w-[7rem] rounded-lg border px-2 py-1 text-xs text-slate-200 ${
                                                isUncategorized
                                                  ? 'border-amber-500/60 bg-amber-950/30'
                                                  : 'border-slate-600 bg-slate-900'
                                              }`}
                                            >
                                              {partGroupOptions.map((label) => (
                                                <option key={label} value={label}>
                                                  {label}
                                                </option>
                                              ))}
                                            </select>
                                          </td>
                                          <td className="px-3 py-2 font-mono text-cyan-300">{row.part_key}</td>
                                          <td className="px-3 py-2 text-slate-300">
                                            {row.part_name || '-'}
                                            {isRealtimeLaborRow && (
                                              <span className="ml-2 rounded-full border border-amber-400/50 bg-amber-900/40 px-2 py-0.5 text-[10px] font-semibold text-amber-200">
                                                RT工費
                                              </span>
                                            )}
                                          </td>
                                          <td className="px-3 py-2 text-right text-slate-300">{row.bom_quantity}</td>
                                          <td className="px-3 py-2 text-right text-sky-300">¥{Math.round(row.unit_cost).toLocaleString()}</td>
                                          <td className="px-3 py-2 text-right text-slate-300">¥{Math.round(row.material_cost).toLocaleString()}</td>
                                          <td className={`px-3 py-2 text-right ${isRealtimeLaborRow ? 'font-bold text-amber-300' : 'text-slate-300'}`}>
                                            ¥{Math.round(row.labor_cost).toLocaleString()}
                                          </td>
                                          <td className={`px-3 py-2 text-right ${isRealtimeLaborRow ? 'font-bold text-orange-200' : 'text-slate-300'}`}>¥{Math.round(row.indirect_cost).toLocaleString()}</td>
                                          <td className="px-3 py-2 text-right font-bold text-yellow-300">¥{Math.round(row.subtotal).toLocaleString()}</td>
                                          <td className="px-3 py-2 text-center" onClick={(e) => e.stopPropagation()}>
                                            <div className="flex flex-wrap items-center justify-center gap-1">
                                              {groupEditMode && (
                                                <button
                                                  type="button"
                                                  onClick={() => openPartCostEditor(row.part_key)}
                                                  className="rounded-lg border border-cyan-500/60 bg-cyan-950/40 px-2 py-1 text-xs font-semibold text-cyan-200 hover:bg-cyan-900/50"
                                                >
                                                  原価
                                                </button>
                                              )}
                                              <button
                                                type="button"
                                                disabled={deletingBomPartKey === row.part_key}
                                                onClick={() => void handleDeleteBomPart(row.part_key)}
                                                className="rounded-lg border border-red-500/60 bg-red-950/40 px-2.5 py-1 text-xs font-semibold text-red-300 hover:bg-red-900/50 disabled:opacity-50"
                                              >
                                                {deletingBomPartKey === row.part_key ? '削除中…' : '削除'}
                                              </button>
                                            </div>
                                          </td>
                                        </tr>
                                      )
                                    })}
                                </Fragment>
                              )
                            })
                          )}
                        </tbody>
                      </table>
                    </div>
                  </div>
                </>
              )}
            </div>
          ) : (
          <>
          <div className="grid grid-cols-1 gap-6 lg:grid-cols-[1.2fr_1fr]">
            <div>
                <div className="flex flex-wrap items-end justify-between gap-3">
                  <label className="text-sm font-semibold text-slate-200">
                    {mode === 'order' ? 'D指令' : 'L指令 / パーツ'}
                  </label>
                </div>
                <div className="mt-2 flex flex-wrap gap-2">
                  <FiscalYearSelect
                    value={fiscalYear}
                    onChange={setFiscalYear}
                    className="w-44 shrink-0"
                    hint={false}
                  />
                  {mode === 'order' ? (
                    <>
                      <select
                        value={selectedWorkOrderId}
                        onChange={(event) => {
                          const nextId = event.target.value
                          setSelectedWorkOrderId(nextId)
                          if (sourceWorkOrderId && sourceWorkOrderId === nextId) {
                            setSourceWorkOrderId('')
                          }
                        }}
                        className="min-w-[220px] flex-1 rounded-xl border-2 border-slate-600 bg-slate-800 px-4 py-3 text-slate-100 font-medium shadow-sm focus:border-rose-400 focus:ring-2 focus:ring-rose-500/50 focus:outline-none"
                      >
                        <option value="">
                          {isLoading ? '読み込み中...' : `${formatFiscalYearLabel(fiscalYear)}のD指令を選択`}
                        </option>
                        {getSortedOrders().map((order) => (
                          <option key={order.id} value={order.id}>
                            {order.order_no} {order.product_name ? `- ${order.product_name}` : ''}
                          </option>
                        ))}
                      </select>
                      <button
                        type="button"
                        onClick={() => handleSort('order_no')}
                        className="px-4 py-2 rounded-xl bg-slate-700 hover:bg-slate-600 text-slate-100 text-sm font-medium transition border-2 border-slate-600"
                        title="D指令番号でソート"
                      >
                        {sortDirection === 'asc' ? '↑' : '↓'}
                      </button>
                    </>
                  ) : (
                    <>
                      <select
                        value={selectedLineId}
                        onChange={(event) => {
                          const nextId = event.target.value
                          setSelectedLineId(nextId)
                          const line = lineMasters.find((item) => item.id === nextId)
                          const assigned = [
                            line?.part_key,
                            ...(line?.part_assignments || []).map((a) => a.part_key),
                          ].filter(Boolean) as string[]
                          if (assigned.length === 0) {
                            setSelectedPartKey('')
                            return
                          }
                          if (!assigned.includes(selectedPartKey)) {
                            setSelectedPartKey(assigned[0])
                          }
                        }}
                        className="min-w-[180px] flex-1 rounded-xl border-2 border-slate-600 bg-slate-800 px-4 py-3 text-slate-100 font-medium shadow-sm focus:border-cyan-400 focus:ring-2 focus:ring-cyan-500/50 focus:outline-none"
                      >
                        <option value="">{formatFiscalYearLabel(fiscalYear)}のL指令を選択</option>
                        {linesForDropdown.map((line) => (
                          <option key={line.id} value={line.id}>
                            {line.line_code}
                            {line.name ? ` - ${line.name}` : ''}
                          </option>
                        ))}
                      </select>
                      <select
                        value={selectedPartKey}
                        onChange={(e) => setSelectedPartKey(e.target.value)}
                        disabled={!selectedLineId && !selectedPartKey}
                        className="min-w-[180px] flex-1 rounded-xl border-2 border-slate-600 bg-slate-800 px-4 py-3 text-slate-100 font-medium shadow-sm focus:border-cyan-400 focus:ring-2 focus:ring-cyan-500/50 focus:outline-none disabled:opacity-50"
                      >
                        <option value="">
                          {!selectedLineId && !selectedPartKey
                            ? '先にL指令を選択'
                            : partsForLineDropdown.length === 0 && !orphanPart
                              ? 'このL指令に構成パーツがありません'
                              : '構成パーツを選択してください'}
                        </option>
                        {partsForLineDropdown.map((p, idx) => (
                          <option key={p.id || p.product_code || idx} value={p.id || p.product_code || ''}>
                            {`${p.branch_no} ${p.name}${p.bom_quantity === 1 ? '' : ` ×${p.bom_quantity}`}`}
                          </option>
                        ))}
                        {(isPartWithoutLine || pendingLineMatch) && orphanPart && (
                          <option value={orphanPart.id}>
                            {orphanPart.name === orphanPart.id
                              ? orphanPart.id
                              : `${orphanPart.id} ${orphanPart.name}`}
                          </option>
                        )}
                      </select>
                    </>
                  )}
                </div>
              {isPartWithoutLine && (
                <p className="mt-2 text-xs text-cyan-200">
                  このパーツはL指令に未登録です。工費は機種工費に含まれるため、ここでは 0 です。材料費だけ編集できます。
                </p>
              )}
              {pendingLineMatch && (
                <p className="mt-2 text-xs text-slate-400">L指令の割り当てを確認しています...</p>
              )}
              {mode === 'line' &&
                lineCostSourceYear &&
                lineCostSourceYear !== fiscalYear && (
                  <p className="mt-2 text-xs text-amber-300">
                    {formatFiscalYearLabel(lineCostSourceYear)}の構成部品（材料費・材料間接費）を引き継いで表示しています。使用材料や単価を直して保存すると、{formatFiscalYearLabel(fiscalYear)}として残ります（前年度は変わりません）。
                  </p>
                )}
              {mode === 'order' && (selectedOrder?.cost_mode === 'bom' || branchOptions.length > 0) && (
                <div className="mt-3">
                  <label className="text-xs font-semibold text-violet-300">枝番</label>
                  <select
                    value={selectedBranchId}
                    onChange={(event) => setSelectedBranchId(event.target.value)}
                    className="mt-1 w-full rounded-xl border-2 border-violet-500/60 bg-slate-800 px-4 py-2 text-slate-100 text-sm shadow-sm focus:border-violet-400 focus:ring-2 focus:ring-violet-500/50 focus:outline-none"
                  >
                    {branchOptions.length === 0 ? (
                      <option value="">枝番なし</option>
                    ) : (
                      branchOptions.map((branch) => (
                        <option key={branch.id} value={branch.id}>
                          {`${selectedOrder?.order_no || ''}-${branch.branch_no}-${branch.part_name || '部品名未設定'}${
                            constituentPartQuantity(branch) === 1
                              ? ''
                              : ` ×${constituentPartQuantity(branch)}`
                          }`}
                        </option>
                      ))
                    )}
                  </select>
                </div>
              )}
              {mode === 'order' && (
                <div className="mt-4 rounded-xl border border-amber-500/40 bg-amber-950/30 p-3 space-y-3">
                  <label className="flex items-start gap-3 cursor-pointer">
                    <input
                      type="checkbox"
                      checked={reusePastCost}
                      disabled={!selectedWorkOrderId}
                      onChange={(event) => {
                        const checked = event.target.checked
                        setReusePastCost(checked)
                        if (!checked) {
                          setSourceWorkOrderId('')
                        }
                      }}
                      className="mt-1 h-4 w-4 rounded border-amber-400 text-amber-500 focus:ring-amber-400"
                    />
                    <span>
                      <span className="block text-sm font-semibold text-amber-100">
                        過去原価計算を準用する
                      </span>
                      <span className="block text-xs text-amber-200/80 mt-0.5">
                        類似する過去D指令の原価を読み込み、いま選択中のD指令（
                        {selectedOrder?.order_no || '未選択'}
                        ）として保存します
                      </span>
                    </span>
                  </label>
                  {reusePastCost && (
                    <div>
                      <label className="text-xs font-semibold text-amber-200">
                        準用する過去指令番号
                      </label>
                      <select
                        value={sourceWorkOrderId}
                        onChange={(event) => setSourceWorkOrderId(event.target.value)}
                        className="mt-1 w-full rounded-xl border-2 border-amber-500/50 bg-slate-800 px-3 py-2 text-sm text-slate-100 focus:border-amber-400 focus:ring-2 focus:ring-amber-500/40 focus:outline-none"
                      >
                        <option value="">過去指令を選択してください</option>
                        {rankedPastCostOptions.map((row) => (
                          <option key={row.work_order_id} value={row.work_order_id}>
                            {row.order_no}
                            {row.product_name ? ` - ${row.product_name}` : ''}
                            {row.model ? ` / ${row.model}` : ''}
                            {`（¥${Math.round(row.total_cost).toLocaleString()}）`}
                          </option>
                        ))}
                      </select>
                      {pastCostsLoading && (
                        <p className="mt-1 text-xs text-amber-200/70">過去原価一覧を読み込み中...</p>
                      )}
                      {!pastCostsLoading && rankedPastCostOptions.length === 0 && (
                        <p className="mt-1 text-xs text-amber-200/70">
                          準用できる過去原価がありません
                        </p>
                      )}
                      {sourceWorkOrderId && (
                        <p className="mt-2 text-xs text-amber-100">
                          表示中: 過去指令の原価 → 保存先は{' '}
                          <span className="font-semibold">{selectedOrder?.order_no}</span>
                        </p>
                      )}
                    </div>
                  )}
                </div>
              )}
              {isLoading && (
                <p className="mt-2 text-xs text-slate-400">読み込み中...</p>
              )}
              {error && <p className="mt-2 text-xs text-rose-400">{error}</p>}
            </div>
            <div className="rounded-2xl bg-slate-800/80 border-2 border-slate-600 p-4">
              <p className="text-xs text-rose-400 uppercase tracking-[0.3em]">Selected</p>
                <p className="mt-2 text-lg font-semibold text-slate-100">
                  {mode === 'order' ? (selectedOrder ? selectedOrder.order_no : '未選択') : (selectedLinePart ? selectedLinePart.name : '未選択')}
                </p>
                <p className="mt-1 text-sm text-slate-300">
                  {mode === 'order' ? (selectedOrder?.product_name || '製品名未設定') : (selectedLinePart ? `コード: ${selectedLinePart.id}` : '構成パーツ未選択')}
                </p>
                {mode === 'order' ? (
                  <>
                    <p className="text-sm text-slate-400">型式: {selectedOrder?.model || '-'}</p>
                    <p className="text-sm text-slate-400">数量: {selectedOrder?.qty?.toLocaleString() || '-'}</p>
                    {!isPartWithoutLine && (headerLaborCost > 0 || (effectiveDurationMinutes != null && effectiveDurationMinutes > 0)) && (
                      <p className="text-sm text-rose-200">
                        工費
                        {effectiveDurationMinutes != null && effectiveDurationMinutes > 0
                          ? ` ${effectiveDurationMinutes.toLocaleString('ja-JP')}分`
                          : ''}
                        {` ¥${headerLaborCost.toLocaleString('ja-JP')}`}
                        {` ／ 間接費 ¥${headerLaborIndirectCost.toLocaleString('ja-JP')}`}
                        {`（${Math.round(laborIndirectRateForFiscalYear(fiscalYear) * 100)}%）`}
                      </p>
                    )}
                    {reusePastCost && sourceWorkOrderId && (
                      <p className="text-sm text-amber-300">
                        準用元: {sourceWorkOrder?.order_no ||
                          rankedPastCostOptions.find((r) => r.work_order_id === sourceWorkOrderId)
                            ?.order_no ||
                          sourceWorkOrderId}
                      </p>
                    )}
                    {(selectedOrder?.cost_mode === 'bom' || branchOptions.length > 0) && (
                      <p className="text-sm text-violet-300">
                        枝番: {selectedBranch ? `${selectedBranch.branch_no} / ${selectedBranch.part_name || '部品名未設定'}` : '未選択'}
                        {selectedBranch && constituentPartQuantity(selectedBranch) !== 1
                          ? `（構成数量 ${constituentPartQuantity(selectedBranch)}）`
                          : ''}
                      </p>
                    )}
                  </>
                ) : (
                  <>
                    <p className="text-sm text-slate-400">
                      {isPartWithoutLine
                        ? 'L指令なし'
                        : pendingLineMatch
                          ? 'L指令を確認中'
                          : selectedLine
                            ? `${selectedLine.line_code}${selectedLine.name ? ` / ${selectedLine.name}` : ''}`
                            : 'L指令未選択'}
                    </p>
                    <p className="text-sm text-cyan-300">
                      {isPartWithoutLine
                        ? '工費は機種工費に含む（このパーツの工費は 0）'
                        : '工費はL指令全体（パーツ按分なし）'}
                      {!isPartWithoutLine && selectedLinePart && selectedLinePart.bom_quantity !== 1
                        ? ` / 構成数量 ${selectedLinePart.bom_quantity}`
                        : ''}
                    </p>
                  </>
                )}
            </div>
          </div>

          {mode === 'line' && selectedLine && (
            <div className="mt-6 rounded-xl border border-cyan-700/50 bg-slate-900/70 p-4">
              <p className="text-sm font-semibold text-cyan-200">
                {formatFiscalYearLabel(fiscalYear)}の完成と仕掛
              </p>
              <p className="mt-1 text-xs text-slate-400">
                制作数は確定日報の合計です。使用数は完成個数 × 必要数です。工費は完成個数で割ったL指令全体のままで、仕掛には載せていません。
              </p>
              <p className="mt-2 text-sm text-slate-200">
                完成個数 {Number(selectedLine.accumulated_completed_qty || 0).toLocaleString('ja-JP')}
              </p>
              {partsForLineDropdown.length === 0 ? (
                <p className="mt-2 text-xs text-slate-400">構成パーツが未登録です。</p>
              ) : (
                <div className="mt-3 overflow-x-auto">
                  <table className="min-w-full text-sm text-slate-200">
                    <thead>
                      <tr className="text-left text-xs text-slate-400">
                        <th className="py-2 pr-3">パーツ</th>
                        <th className="py-2 pr-3 text-right">必要数</th>
                        <th className="py-2 pr-3 text-right">制作数</th>
                        <th className="py-2 pr-3 text-right">使用数</th>
                        <th className="py-2 pr-3 text-right">仕掛</th>
                        <th className="py-2 text-right">仕掛材料</th>
                      </tr>
                    </thead>
                    <tbody>
                      {partsForLineDropdown.map((part) => {
                        const required = Number(part.bom_quantity || 1)
                        const produced = Number(lineProducedByPart[part.id] || 0)
                        const consumed = Number(selectedLine.accumulated_completed_qty || 0) * required
                        const wip = produced - consumed
                        const materialRows =
                          part.id === selectedPartKey
                            ? partRows
                            : lineInstructionItems.filter((item) =>
                                itemBelongsToLinePart(item, selectedLine.line_code, {
                                  branch_no: part.branch_no,
                                  part_key: part.id,
                                })
                              )
                        const unitMaterial = materialRows.reduce(
                          (sum, row) => sum + toNumber(row.material_cost) + toNumber(row.indirect_cost),
                          0
                        )
                        const wipMaterial = Math.round(Math.max(0, wip) * unitMaterial)
                        return (
                          <tr key={part.id} className="border-t border-slate-700">
                            <td className="py-2 pr-3">
                              {part.branch_no} {part.name}
                            </td>
                            <td className="py-2 pr-3 text-right">{required.toLocaleString('ja-JP')}</td>
                            <td className="py-2 pr-3 text-right">{produced.toLocaleString('ja-JP')}</td>
                            <td className="py-2 pr-3 text-right">{consumed.toLocaleString('ja-JP')}</td>
                            <td className={`py-2 pr-3 text-right ${wip < 0 ? 'text-amber-300' : ''}`}>
                              {wip.toLocaleString('ja-JP')}
                            </td>
                            <td className="py-2 text-right">¥{wipMaterial.toLocaleString('ja-JP')}</td>
                          </tr>
                        )
                      })}
                    </tbody>
                  </table>
                </div>
              )}
            </div>
          )}

          {mode === 'order' && (
            <div className="mt-8 rounded-xl border border-emerald-600/50 bg-emerald-950/30 p-4">
              <label className="text-sm font-semibold text-emerald-200">計算済みパーツを読み込む</label>
              <p className="mt-1 text-xs text-slate-400">
                ドロップダウンで複数のパーツにチェックを入れると、それぞれの原価明細を下の表に続けて表示します。D指令の作業工賃はそのまま残ります。
              </p>
              <div className="relative mt-3 max-w-xl">
                <button
                  type="button"
                  onClick={() => setCalculatedPartListOpen((open) => !open)}
                  className="flex w-full items-center justify-between rounded-xl border-2 border-emerald-600/50 bg-slate-800 px-4 py-3 text-left text-slate-100"
                >
                  <span className="min-w-0 truncate">
                    {calculatedPartListLoading
                      ? 'パーツ一覧を読み込み中…'
                      : selectedCalculatedPartLabels.length > 0
                        ? selectedCalculatedPartLabels.map((item) => item.partName).join('、')
                        : 'パーツを選択（複数可）'}
                  </span>
                  <span className="text-emerald-300">{calculatedPartListOpen ? '▲' : '▼'}</span>
                </button>
                {calculatedPartListOpen && (
                  <div className="absolute z-50 mt-1 w-full rounded-xl border-2 border-emerald-600 bg-slate-900 shadow-2xl">
                    <div className="border-b border-slate-700 p-2">
                      <input
                        value={calculatedPartFilter}
                        onChange={(event) => setCalculatedPartFilter(event.target.value)}
                        placeholder="機種名・パーツ名で絞り込み"
                        className="w-full rounded-lg border border-slate-600 bg-slate-800 px-3 py-2 text-sm text-slate-100"
                      />
                    </div>
                    <div className="max-h-64 overflow-auto">
                      {filteredCalculatedPartOptions.length === 0 ? (
                        <p className="px-4 py-3 text-sm text-slate-400">
                          {calculatedPartListLoading ? '読み込み中…' : '原価明細があるパーツがありません'}
                        </p>
                      ) : (
                        filteredCalculatedPartOptions.map((option) => (
                          <label
                            key={option.part_key}
                            className="flex cursor-pointer items-start gap-3 border-b border-slate-800 px-4 py-2 hover:bg-emerald-900/40"
                          >
                            <input
                              type="checkbox"
                              checked={calculatedPartSelected.includes(option.part_key)}
                              onChange={() => toggleCalculatedPart(option.part_key)}
                              className="mt-1 accent-emerald-500"
                            />
                            <span>
                              <span className="block text-xs font-semibold text-emerald-300">
                                {option.model_name || '機種未設定'}
                              </span>
                              <span className="block text-sm font-bold text-slate-100">
                                {option.part_name || option.part_key}
                              </span>
                            </span>
                          </label>
                        ))
                      )}
                    </div>
                  </div>
                )}
              </div>
              {selectedCalculatedPartLabels.length > 0 && (
                <div className="mt-3 flex flex-wrap gap-2">
                  {selectedCalculatedPartLabels.map((item) => (
                    <span
                      key={item.partKey}
                      className="rounded-full border border-emerald-500/60 bg-emerald-900/40 px-3 py-1 text-sm text-emerald-50"
                    >
                      {item.modelName ? `${item.modelName} / ` : ''}
                      {item.partName}
                    </span>
                  ))}
                </div>
              )}
              <div className="mt-3">
                <button
                  type="button"
                  disabled={calculatedPartBusy || calculatedPartSelected.length === 0}
                  onClick={() => void applyCalculatedParts(calculatedPartSelected)}
                  className="rounded-xl bg-emerald-600 px-5 py-2 text-sm font-bold text-white hover:bg-emerald-500 disabled:opacity-50"
                >
                  {calculatedPartBusy
                    ? '読み込み中…'
                    : `選択した${calculatedPartSelected.length}件の原価を表示`}
                </button>
              </div>
              {calculatedPartNotice && (
                <p className="mt-2 text-sm text-emerald-100">{calculatedPartNotice}</p>
              )}
            </div>
          )}

          <div className="mt-8 overflow-x-auto border-2 border-slate-700 rounded-xl">
            <table className="min-w-full text-sm">
              <thead className="text-left bg-gradient-to-r from-slate-800 to-slate-700">
                <tr>
                  <th className="py-4 pr-4 pl-4 font-bold text-slate-200 border-b-2 border-slate-600">構成部品名</th>
                  <th className="py-4 pr-4 font-bold text-slate-200 border-b-2 border-slate-600">商品コード</th>
                  <th className="py-4 pr-4 font-bold text-slate-200 border-b-2 border-slate-600">部品名</th>
                  <th className="py-4 pr-4 font-bold text-slate-200 border-b-2 border-slate-600">規格</th>
                  <th className="py-4 pr-4 font-bold text-slate-200 border-b-2 border-slate-600">数量</th>
                  <th className="py-4 pr-4 font-bold text-slate-200 border-b-2 border-slate-600">単価</th>
                  <th className="py-4 pr-4 font-bold text-slate-200 border-b-2 border-slate-600">材料費</th>
                  <th className="py-4 pr-4 font-bold text-slate-200 border-b-2 border-slate-600">工賃</th>
                  <th className="py-4 pr-4 font-bold text-slate-200 border-b-2 border-slate-600">区分</th>
                  <th className="py-4 pr-4 font-bold text-slate-200 border-b-2 border-slate-600">間接費</th>
                  <th className="py-4 pr-4 font-bold text-slate-200 border-b-2 border-slate-600">合計</th>
                  <th className="py-4 pr-4 font-bold text-slate-200 border-b-2 border-slate-600">削除</th>
                </tr>
              </thead>
              <tbody className="text-slate-300">
                <tr className="bg-rose-900/40 border-b border-rose-800/50">
                  <td className="py-4 pr-4 pl-4 text-slate-500">-</td>
                  <td className="py-4 pr-4 text-slate-500">-</td>
                  <td className="py-4 pr-4">
                    <div className="flex items-center gap-2">
                      <span className="font-bold text-rose-300">工賃</span>
                      {mode === 'order' && !isAutoLaborMode && (
                        <span className="text-xs font-semibold text-amber-300 bg-amber-900/60 px-2 py-1 rounded">
                          所要時間未設定
                        </span>
                      )}
                      {mode === 'order' &&
                        isAutoLaborMode &&
                        orderReportTotalMinutes <= 0 &&
                        !isOrderCompleted &&
                        orderStandardMinutes > 0 && (
                        <span className="text-xs font-semibold text-emerald-300 bg-emerald-900/60 px-2 py-1 rounded">
                          D指令マスタ {orderStandardMinutes.toLocaleString('ja-JP')}分
                        </span>
                      )}
                    </div>
                  </td>
                  <td className="py-4 pr-4 font-medium text-rose-400">固定</td>
                  <td className="py-4 pr-4 text-rose-300 font-medium">
                    {isPartWithoutLine ? (
                      <div>
                        <div>0 分</div>
                        <div className="mt-1 text-xs text-cyan-200">機種工費に含む</div>
                      </div>
                    ) : (
                    <>
                    <div>{effectiveDurationMinutes ?? '-'} 分</div>
                    {headerLaborIndirectCost > 0 && (
                      <div className="mt-1 text-xs font-semibold text-rose-100">
                        間接費 ¥{headerLaborIndirectCost.toLocaleString('ja-JP')}
                      </div>
                    )}
                    </>
                    )}
                    {mode === 'order' && orderReportTotalMinutes > 0 && (
                      <div className="mt-1 text-xs text-rose-200/80">
                        日報 {orderReportTotalMinutes.toLocaleString('ja-JP')}分
                        ÷ {orderProductionQty.toLocaleString('ja-JP')}台
                      </div>
                    )}
                    {mode === 'line' && selectedLine && (
                      <div className="mt-1 text-xs text-rose-200/80">
                        {lineLaborQuantity?.kind === 'work_report' ? (
                          <>
                            日報 {lineLaborQuantity.totalMinutes.toLocaleString('ja-JP')}分
                            ÷ 完成 {lineLaborQuantity.qty.toLocaleString('ja-JP')}個
                            （L指令全体・{formatFiscalYearLabel(fiscalYear)}）
                          </>
                        ) : lineLaborQuantity?.kind === 'standard' ? (
                          <>マスタ所要時間 {lineLaborQuantity.totalMinutes.toLocaleString('ja-JP')}分（L指令全体）</>
                        ) : (
                          <span className="text-amber-300">
                            確定日報の所要時間と完成個数が未入力です。全体工費を手入力できます
                          </span>
                        )}
                      </div>
                    )}
                  </td>
                  <td className="py-4 pr-4 text-rose-300 font-medium">
                    {isPartWithoutLine ? '-' : calculateLaborUnitPrice().toFixed(3)}
                  </td>
                  <td className="py-4 pr-4 text-slate-500">-</td>
                  <td className="py-4 pr-4">
                    <input
                      type="number"
                      min="0"
                      value={isPartWithoutLine ? 0 : isAutoLaborMode ? calculateAutoLaborCost() : laborCost}
                      onChange={(event) => setLaborCost(event.target.value)}
                      disabled={isAutoLaborMode || isPartWithoutLine}
                      className={`w-24 rounded-lg border-2 bg-slate-800 text-slate-100 px-3 py-2 text-right font-medium shadow-sm focus:outline-none [appearance:textfield] [&::-webkit-outer-spin-button]:appearance-none [&::-webkit-inner-spin-button]:appearance-none ${
                        isAutoLaborMode || isPartWithoutLine
                          ? 'border-green-600 text-green-300 cursor-not-allowed'
                          : 'border-rose-600 focus:border-rose-400 focus:ring-2 focus:ring-rose-500/50'
                      }`}
                    />
                  </td>
                  <td className="py-4 pr-4 text-rose-300 font-medium">
                    {Math.round(laborIndirectRateForFiscalYear(fiscalYear) * 100)}%
                  </td>
                  <td className="py-4 pr-4">
                    <input
                      type="number"
                      min="0"
                      value={headerLaborIndirectCost}
                      readOnly
                      title={isPartWithoutLine ? '工費は機種工費に含むため 0' : '工賃×年度率で自動計算（27年度以降は40%）'}
                      className="w-24 rounded-lg border-2 border-rose-600 bg-slate-800 text-rose-200 px-3 py-2 text-right font-medium shadow-sm cursor-not-allowed [appearance:textfield] [&::-webkit-outer-spin-button]:appearance-none [&::-webkit-inner-spin-button]:appearance-none"
                    />
                  </td>
                  <td className="py-4 pr-4 font-bold text-lg text-rose-300">
                    {(headerLaborCost + headerLaborIndirectCost).toLocaleString()}
                  </td>
                  <td className="py-4 pr-4 text-slate-500 text-center">-</td>
                </tr>

                {partRows.map((row) => {
                  const totalCost = isPartWithoutLine
                    ? toNumber(row.material_cost) + toNumber(row.indirect_cost)
                    : calculateRowTotal(row)

                  const rowIndex = partRows.indexOf(row)
                  const isEven = rowIndex % 2 === 0

                  return (
                    <tr key={row.id} className={`border-b border-slate-700 ${isEven ? 'bg-slate-800/50' : 'bg-slate-900/30'}`}>
                      <td className="py-4 pr-4 pl-4">
                        <input
                          value={row.component_name}
                          onChange={(event) => handlePartChange(row.id, 'component_name', event.target.value)}
                          className="w-40 rounded-lg border-2 border-slate-600 bg-slate-800 text-slate-100 px-3 py-2 font-medium shadow-sm focus:border-emerald-400 focus:ring-2 focus:ring-emerald-500/50 focus:outline-none"
                          placeholder="例: 制御ボックス本体"
                        />
                      </td>
                      <td className="py-4 pr-4">
                        <input
                          value={row.product_code}
                          onChange={(event) => handlePartChange(row.id, 'product_code', event.target.value)}
                          onBlur={() => fetchProductByCode(row.id, row.product_code)}
                          onKeyDown={(event) => {
                            if (event.key === 'Enter') {
                              fetchProductByCode(row.id, row.product_code)
                            }
                          }}
                          className="w-32 rounded-lg border-2 border-slate-600 bg-slate-800 text-slate-100 px-3 py-2 font-medium shadow-sm focus:border-blue-400 focus:ring-2 focus:ring-blue-500/50 focus:outline-none"
                          placeholder="商品コード"
                        />
                      </td>
                      <td className="py-4 pr-4 relative">
                        <div className="relative">
                          <input
                            value={row.part_name}
                            onChange={(event) => handlePartNameInput(row.id, event.target.value)}
                            onFocus={() => setSearchingRowId(row.id)}
                            onBlur={() => setTimeout(() => setSearchingRowId(null), 200)}
                            className="w-48 rounded-lg border-2 border-slate-600 bg-slate-800 text-slate-100 px-3 py-2 font-medium shadow-sm focus:border-blue-400 focus:ring-2 focus:ring-blue-500/50 focus:outline-none"
                            placeholder="部品名を入力（2文字以上）"
                          />
                          {searchingRowId === row.id && getFilteredProducts(row.id).length > 0 && (
                            <div className="absolute z-50 mt-1 w-96 max-h-60 overflow-auto bg-slate-800 border-2 border-blue-500 rounded-lg shadow-2xl">
                              {isSearching && (
                                <div className="px-4 py-2 text-xs text-slate-400 bg-slate-700">
                                  検索中...
                                </div>
                              )}
                              {getFilteredProducts(row.id).map((product) => (
                                <div
                                  key={product.id}
                                  onClick={() => handleSelectProduct(row.id, product)}
                                  className="px-4 py-3 cursor-pointer hover:bg-blue-900/50 border-b border-slate-700 last:border-0 transition"
                                >
                                  <div className="text-sm font-bold text-slate-100">{product.name}</div>
                                  <div className="text-xs text-slate-400 mt-1">
                                      コード: <span className="text-blue-300">{product.product_code || product.id}</span> | 
                                      単価: <span className="text-emerald-300">¥{product.cost_price?.toLocaleString() || '0'}</span>
                                  </div>
                                </div>
                              ))}
                            </div>
                          )}
                        </div>
                      </td>
                      <td className="py-4 pr-4">
                        <input
                          value={row.spec}
                          onChange={(event) => handlePartChange(row.id, 'spec', event.target.value)}
                          className="w-24 rounded-lg border-2 border-slate-600 bg-slate-800 text-slate-100 px-3 py-2 text-right font-medium shadow-sm focus:border-blue-400 focus:ring-2 focus:ring-blue-500/50 focus:outline-none [appearance:textfield] [&::-webkit-outer-spin-button]:appearance-none [&::-webkit-inner-spin-button]:appearance-none"
                          placeholder="規格"
                        />
                      </td>
                      <td className="py-4 pr-4">
                        <input
                          type="number"
                          min="0"
                          step="any"
                          value={row.quantity}
                          onChange={(event) => handlePartChange(row.id, 'quantity', event.target.value)}
                          className="w-20 rounded-lg border-2 border-slate-600 bg-slate-800 text-slate-100 px-3 py-2 text-right font-medium shadow-sm focus:border-blue-400 focus:ring-2 focus:ring-blue-500/50 focus:outline-none [appearance:textfield] [&::-webkit-outer-spin-button]:appearance-none [&::-webkit-inner-spin-button]:appearance-none"
                        />
                      </td>
                      <td className="py-4 pr-4">
                        <input
                          type="number"
                          min="0"
                          value={row.unit_price}
                          onChange={(event) => handlePartChange(row.id, 'unit_price', event.target.value)}
                          onKeyDown={(event) => {
                            if (event.key === 'Enter') {
                              handleUpdateCostPrice(row.id)
                            }
                          }}
                          className="w-24 rounded-lg border-2 border-slate-600 bg-slate-800 text-slate-100 px-3 py-2 text-right font-medium shadow-sm focus:border-blue-400 focus:ring-2 focus:ring-blue-500/50 focus:outline-none [appearance:textfield] [&::-webkit-outer-spin-button]:appearance-none [&::-webkit-inner-spin-button]:appearance-none"
                          placeholder="単価"
                          title="ENTERキーで製品マスタの原価を更新"
                        />
                      </td>
                      <td className="py-4 pr-4">
                        <input
                          type="number"
                          min="0"
                          value={row.material_cost}
                          onChange={(event) => handlePartChange(row.id, 'material_cost', event.target.value)}
                          className="w-24 rounded-lg border-2 border-slate-600 bg-slate-800 text-slate-100 px-3 py-2 text-right font-medium shadow-sm focus:border-blue-400 focus:ring-2 focus:ring-blue-500/50 focus:outline-none [appearance:textfield] [&::-webkit-outer-spin-button]:appearance-none [&::-webkit-inner-spin-button]:appearance-none"
                          placeholder="材料費"
                        />
                      </td>
                      <td className="py-4 pr-4">
                        <input
                          type="number"
                          min="0"
                          value={isPartWithoutLine ? 0 : row.labor_cost}
                          onChange={(event) => handlePartChange(row.id, 'labor_cost', event.target.value)}
                          disabled={isPartWithoutLine}
                          title={isPartWithoutLine ? '工費は機種工費に含むため 0' : undefined}
                          className="w-24 rounded-lg border-2 border-slate-600 bg-slate-800 text-slate-100 px-3 py-2 text-right font-medium shadow-sm focus:border-blue-400 focus:ring-2 focus:ring-blue-500/50 focus:outline-none [appearance:textfield] [&::-webkit-outer-spin-button]:appearance-none [&::-webkit-inner-spin-button]:appearance-none"
                        />
                      </td>
                      <td className="py-4 pr-4">
                        <select
                          value={row.cost_type}
                          onChange={(e) => handlePartChange(row.id, 'cost_type', e.target.value)}
                          title={
                            usesNewCostMethod(fiscalYear)
                              ? '27年度以降の材料間接費は区分に関係なく材料費の5%です。加の30%は26年度以前の過去データ用です。'
                              : '加は材料費と工賃の合計の30%、直は5%です（過去データの間接費）。'
                          }
                          className="w-20 rounded-lg border-2 border-slate-600 bg-slate-800 text-slate-100 px-2 py-2 font-medium shadow-sm focus:border-blue-400 focus:ring-2 focus:ring-blue-500/50 focus:outline-none"
                        >
                          <option value="加">加</option>
                          <option value="直">直</option>
                        </select>
                      </td>
                      <td className="py-4 pr-4">
                        <input
                          type="number"
                          min="0"
                          value={row.indirect_cost}
                          onChange={(event) => handlePartChange(row.id, 'indirect_cost', event.target.value)}
                          className="w-24 rounded-lg border-2 border-slate-600 bg-slate-800 text-slate-100 px-3 py-2 text-right font-medium shadow-sm focus:border-blue-400 focus:ring-2 focus:ring-blue-500/50 focus:outline-none [appearance:textfield] [&::-webkit-outer-spin-button]:appearance-none [&::-webkit-inner-spin-button]:appearance-none"
                        />
                      </td>
                      <td className="py-4 pr-4 text-right font-bold text-lg text-cyan-300 bg-cyan-900/20">
                        {totalCost.toLocaleString()}
                      </td>
                      <td className="py-4 pr-4">
                        <button
                          type="button"
                          onClick={() => handleDeleteRow(row.id)}
                          className="px-3 py-1 rounded-lg bg-red-900/50 hover:bg-red-800 text-red-200 text-sm font-medium transition border border-red-700 hover:border-red-600"
                          title="この行を削除"
                        >
                          ✕
                        </button>
                      </td>
                    </tr>
                  )
                })}
              </tbody>
            </table>
          </div>

          <div className="mt-6 flex flex-wrap items-center justify-between gap-3 border-t-2 border-slate-700 pt-6">
            <div className="w-full mb-4 p-4 rounded-xl bg-gradient-to-r from-slate-800/80 to-slate-900/80 border-2 border-cyan-600/50">
              <p className="text-[28px] text-cyan-400 uppercase tracking-[0.3em] font-semibold">原価合計額</p>
              <div className={`mt-3 grid grid-cols-1 gap-3 ${mode === 'order' ? 'md:grid-cols-2' : ''}`}>
                <div className="rounded-lg border border-cyan-700/40 bg-slate-900/60 p-3">
                  <p className="text-xs text-cyan-300 mb-2">
                    {mode === 'line'
                      ? isPartWithoutLine
                        ? 'パーツ材料費（工費は機種工費に含む）'
                        : 'L指令原価（全パーツの材料費＋全体工費）'
                      : constituentQty === 1
                        ? '内訳合計（単価ベース）'
                        : `内訳合計（1台・構成数量 ${constituentQty.toLocaleString()}）`}
                  </p>
                  <div className="grid grid-cols-[1fr_auto] gap-y-1 text-sm text-slate-200">
                    <span>材料費計</span><span>¥{materialTotal.toLocaleString()}</span>
                    <span>工賃計</span><span>¥{laborTotal.toLocaleString()}</span>
                    <span>間接費計</span><span>¥{indirectTotal.toLocaleString()}</span>
                    <span className="font-bold text-cyan-300">総合計</span><span className="font-bold text-cyan-300">¥{grandTotal.toLocaleString()}</span>
                  </div>
                </div>
                {mode === 'order' && <div className="rounded-lg border border-emerald-700/40 bg-slate-900/60 p-3">
                  <p className="text-xs text-emerald-300 mb-2">制作数量掛け（数量: {productionQty.toLocaleString()}）</p>
                  <div className="grid grid-cols-[1fr_auto] gap-y-1 text-sm text-slate-200">
                    <span>材料費計</span><span>¥{qtyMaterialTotal.toLocaleString()}</span>
                    <span>工賃計</span><span>¥{qtyLaborTotal.toLocaleString()}</span>
                    <span>間接費計</span><span>¥{qtyIndirectTotal.toLocaleString()}</span>
                    <span className="font-bold text-emerald-300">総合計</span><span className="font-bold text-emerald-300">¥{qtyGrandTotal.toLocaleString()}</span>
                  </div>
                </div>}
              </div>
            </div>
            <div className="w-full rounded-xl border border-indigo-500/50 bg-indigo-950/30 p-4">
              <p className="text-sm font-semibold text-indigo-100">Excelから原価構成を分析</p>
              <p className="mt-1 text-xs text-slate-400">
                材料名と数量を読み、商品マスタと照合します。単価はマスタ、材料費と間接費は自動計算です。表の上をドラッグすると、Excelと同じように範囲を指定できます。すでに明細があるときは、その下に追加します。
              </p>
              <div className="mt-3 flex flex-wrap items-center gap-3">
                <input
                  type="file"
                  accept=".csv,.xlsx,.xls,.xlsm"
                  onChange={(event) => {
                    const file = event.target.files?.[0] ?? null
                    setImportFile(file)
                    setImportSheet('')
                    setImportSheetNames([])
                    setImportRange('')
                    setExcelPreview(null)
                    setExcelDrafts([])
                    setExcelAnalyzeNote('')
                    if (file) void loadExcelPreview(file, '')
                  }}
                  className="rounded-full border-2 border-indigo-500 bg-slate-800 px-4 py-2 text-indigo-100 file:mr-3 file:rounded-full file:border-0 file:bg-indigo-600 file:px-3 file:py-1 file:font-semibold file:text-white hover:border-indigo-400"
                />
                {importSheetNames.length > 1 && (
                  <select
                    value={importSheet}
                    onChange={(event) => {
                      const next = event.target.value
                      setImportSheet(next)
                      setImportRange('')
                      setExcelDrafts([])
                      setExcelAnalyzeNote('')
                      if (importFile) void loadExcelPreview(importFile, next)
                    }}
                    className="rounded-xl border border-indigo-500/60 bg-slate-900 px-3 py-2 text-sm text-slate-100"
                  >
                    {importSheetNames.map((name) => (
                      <option key={name} value={name}>{name}</option>
                    ))}
                  </select>
                )}
                <input
                  value={importRange}
                  onChange={(event) => setImportRange(event.target.value)}
                  placeholder="ドラッグした範囲"
                  className="w-44 rounded-xl border border-indigo-500/60 bg-slate-900 px-3 py-2 text-sm text-slate-100 placeholder:text-slate-500"
                />
                <button
                  type="button"
                  onClick={() => void handleAnalyzeExcel(importSheet, importRange)}
                  disabled={isImporting || !importFile}
                  className="rounded-full border-2 border-indigo-500 bg-gradient-to-r from-indigo-800 to-indigo-700 px-6 py-3 font-bold text-indigo-100 hover:border-indigo-400 shadow-md transition disabled:opacity-60 disabled:cursor-not-allowed"
                >
                  {isImporting ? '分析中...' : '分析'}
                </button>
                <button
                  type="button"
                  onClick={handleApplyExcelDrafts}
                  disabled={excelDrafts.length === 0}
                  className="rounded-full border-2 border-emerald-500 bg-emerald-800 px-6 py-3 font-bold text-emerald-50 disabled:opacity-50"
                >
                  既存明細に追加
                </button>
              </div>
              {(isPreviewing || excelPreview) && (
                <div className="mt-3">
                  {isPreviewing && <p className="text-sm text-indigo-100">表を表示しています...</p>}
                  {excelPreview && excelPreview.rows.length > 0 && (
                    <div
                      ref={previewGridRef}
                      className="max-h-96 cursor-cell overflow-auto rounded-lg border border-slate-500 bg-slate-950 select-none touch-none"
                      onPointerDown={(event) => {
                        if (event.button !== 0) return
                        const pos = previewCellFromPoint(event.clientX, event.clientY)
                        if (!pos) return
                        event.preventDefault()
                        event.currentTarget.setPointerCapture(event.pointerId)
                        previewAnchorRef.current = pos
                        previewCurrentRef.current = pos
                        paintPreviewSelection(pos, pos)
                      }}
                      onPointerMove={(event) => {
                        const anchor = previewAnchorRef.current
                        const grid = previewGridRef.current
                        if (!anchor || !grid) return
                        const rect = grid.getBoundingClientRect()
                        if (event.clientY > rect.bottom - 28) grid.scrollTop += 18
                        if (event.clientY < rect.top + 28) grid.scrollTop -= 18
                        const pos = previewCellFromPoint(event.clientX, event.clientY)
                        if (!pos) return
                        previewCurrentRef.current = pos
                        paintPreviewSelection(anchor, pos)
                      }}
                      onPointerUp={() => {
                        const anchor = previewAnchorRef.current
                        const current = previewCurrentRef.current
                        previewAnchorRef.current = null
                        previewCurrentRef.current = null
                        if (!anchor || !current) return
                        clearPreviewPaint()
                        const label = previewRangeLabel(anchor, current)
                        if (label) setImportRange(label)
                      }}
                      onPointerCancel={() => {
                        previewAnchorRef.current = null
                        previewCurrentRef.current = null
                        clearPreviewPaint()
                      }}
                    >
                      <table className="border-collapse text-[11px] leading-tight text-slate-100">
                        <thead>
                          <tr>
                            <th className="sticky top-0 left-0 z-30 min-w-10 border border-slate-600 bg-slate-800 px-1 py-1" />
                            {excelPreview.columns.map((column) => (
                              <th key={column} className="sticky top-0 z-20 min-w-16 border border-slate-600 bg-slate-800 px-2 py-1 text-center font-semibold text-slate-300">
                                {column}
                              </th>
                            ))}
                          </tr>
                        </thead>
                        <tbody>
                          {excelPreview.rows.map((row) => (
                            <tr key={row.row}>
                              <th className="sticky left-0 z-10 border border-slate-600 bg-slate-800 px-1 py-1 text-center font-semibold text-slate-300">
                                {row.row}
                              </th>
                              {row.cells.map((cell, colIndex) => {
                                const selected = excelRangeSelection
                                  ? columnIndex(excelPreview.columns[colIndex] || '') >= excelRangeSelection.startCol
                                    && columnIndex(excelPreview.columns[colIndex] || '') <= excelRangeSelection.endCol
                                    && row.row - 1 >= excelRangeSelection.startRow
                                    && row.row - 1 <= excelRangeSelection.endRow
                                  : false
                                return (
                                  <td
                                    key={`${row.row}-${excelPreview.columns[colIndex]}`}
                                    data-excel-row={row.row}
                                    data-excel-col={colIndex}
                                    className={`h-6 max-w-40 truncate border px-1.5 py-0.5 ${selected ? 'border-sky-300 bg-sky-700' : 'border-slate-700 bg-slate-900'}`}
                                  >
                                    {cell}
                                  </td>
                                )
                              })}
                            </tr>
                          ))}
                        </tbody>
                      </table>
                    </div>
                  )}
                  {excelPreview && (excelPreview.truncated_rows || excelPreview.truncated_cols) && (
                    <p className="mt-1 text-xs text-slate-400">表示は200行・18列までです。それより先は範囲欄に入力できます。</p>
                  )}
                </div>
              )}
              {excelAnalyzeNote && <p className="mt-2 text-sm text-indigo-100">{excelAnalyzeNote}</p>}
              {excelDrafts.length > 0 && (
                <div className="mt-3 max-h-80 overflow-auto rounded-xl border border-slate-700">
                  <table className="min-w-full text-xs text-slate-200">
                    <thead className="bg-slate-900 text-slate-400">
                      <tr>
                        <th className="px-2 py-2 text-left">材料名</th>
                        <th className="px-2 py-2 text-left">規格</th>
                        <th className="px-2 py-2 text-right">数量</th>
                        <th className="px-2 py-2 text-left">商品マスタ</th>
                        <th className="px-2 py-2 text-right">単価</th>
                        <th className="px-2 py-2 text-right">材料費</th>
                        <th className="px-2 py-2 text-right">間接費</th>
                      </tr>
                    </thead>
                    <tbody>
                      {excelDrafts.map((row, index) => (
                        <tr key={`${row.material_name}-${index}`} className="border-t border-slate-800">
                          <td className="px-2 py-2">{row.material_name}</td>
                          <td className="px-2 py-2">{row.spec}</td>
                          <td className="px-2 py-2 text-right">{row.quantity}</td>
                          <td className="px-2 py-2">
                            <select
                              value={row.product_code}
                              onChange={(event) => handleChooseExcelProduct(index, event.target.value)}
                              className="w-full min-w-52 rounded-lg border border-slate-600 bg-slate-900 px-2 py-1"
                            >
                              <option value="">
                                {row.status === 'unmatched' ? '該当なし' : '候補を選択'}
                              </option>
                              {row.candidates.map((candidate) => (
                                <option key={candidate.product_code} value={candidate.product_code}>
                                  {candidate.product_code} {candidate.name}
                                  {candidate.spec ? ` / ${candidate.spec}` : ''}
                                </option>
                              ))}
                            </select>
                          </td>
                          <td className="px-2 py-2 text-right">{row.unit_price > 0 ? row.unit_price.toLocaleString('ja-JP') : ''}</td>
                          <td className="px-2 py-2 text-right">{row.material_cost > 0 ? row.material_cost.toLocaleString('ja-JP') : ''}</td>
                          <td className="px-2 py-2 text-right">{row.indirect_cost > 0 ? row.indirect_cost.toLocaleString('ja-JP') : ''}</td>
                        </tr>
                      ))}
                    </tbody>
                  </table>
                </div>
              )}
            </div>
            <div className="flex gap-3">
              <button
                type="button"
                onClick={handleBulkApplyProductCostPrice}
                disabled={isBulkUpdatingUnitPrice}
                className="rounded-full border-2 border-emerald-500 bg-gradient-to-r from-emerald-800 to-emerald-700 px-6 py-3 font-bold text-emerald-100 hover:border-emerald-400 shadow-md transition disabled:opacity-60 disabled:cursor-not-allowed"
              >
                {isBulkUpdatingUnitPrice ? '一括更新中...' : '単価を製品マスタ値に一括更新'}
              </button>
              <button
                type="button"
                onClick={handleSave}
                className="rounded-full border-2 border-cyan-500 bg-gradient-to-r from-cyan-800 to-cyan-700 px-6 py-3 font-bold text-cyan-100 hover:border-cyan-400 shadow-md transition"
              >
                保存
              </button>
              {mode === 'line' && (
                <button
                  type="button"
                  onClick={handleMigrateLineLocalStorage}
                  className="rounded-full border-2 border-amber-500 bg-gradient-to-r from-amber-800 to-amber-700 px-6 py-3 font-bold text-amber-100 hover:border-amber-400 shadow-md transition"
                >
                  ローカル明細移行
                </button>
              )}
              <button
                type="button"
                onClick={handleAddPartRow}
                className="rounded-full border-2 border-rose-500 bg-gradient-to-r from-rose-900 to-red-900 px-6 py-3 font-bold text-rose-200 hover:border-rose-400 hover:from-rose-800 hover:to-red-800 shadow-md transition"
              >
                + 部品行を追加
              </button>
            </div>
            <p className="text-sm font-medium text-slate-400">
              {isPartWithoutLine
                ? '工費は機種工費に含まれるため 0 です。材料の行だけ追加できます。'
                : '1行目は工賃固定、2行目以降は部品を追加できます。'}
            </p>
          </div>

          </>
          )}
        </div>
      </div>
    </div>
    <div className="cost-print-sheet hidden print:block bg-white text-black">
      <style>{`
        @page cost-sheet {
          size: A4 landscape;
          margin: 1cm;
        }
        @media print {
          html,
          html.dark,
          html.light,
          body {
            background: #ffffff !important;
            background-color: #ffffff !important;
            color-scheme: light !important;
          }
          .cost-print-sheet {
            page: cost-sheet;
            margin: 0;
            padding: 0;
            background: #ffffff !important;
          }
          .cost-print-sheet table { width: 100%; border-collapse: collapse; }
          .cost-print-sheet th, .cost-print-sheet td {
            border: 1px solid #94a3b8;
            padding: 4px 6px;
            font-size: 11px;
            vertical-align: top;
          }
          .cost-print-sheet th { background: #e2e8f0; text-align: left; }
          .cost-print-sheet td.num, .cost-print-sheet th.num { text-align: right; }
        }
      `}</style>
      <h1 className="text-xl font-bold">{printTitle}</h1>
      <p className="mt-1 text-xs text-slate-700">
        {mode === 'parts'
          ? `機種: ${selectedHeaterModel || '未選択'}${selectedModel?.name ? ` ${selectedModel.name}` : ''}`
          : formatFiscalYearLabel(fiscalYear)}
        {' / '}
        印刷 {new Date().toLocaleString('ja-JP')}
      </p>
      {mode === 'order' && (
        <p className="mt-1 text-sm">
          {selectedOrder
            ? `${selectedOrder.order_no || ''} ${selectedOrder.product_name || ''} 数量 ${Number(selectedOrder.qty || 0).toLocaleString('ja-JP')}台`
            : 'D指令未選択'}
          {selectedBranch
            ? ` / 枝番 ${selectedBranch.branch_no} ${selectedBranch.part_name || ''}`
            : ''}
        </p>
      )}
      {mode === 'line' && (
        <p className="mt-1 text-sm">
          {selectedLine?.line_code || 'L指令未選択'}
          {selectedLinePart ? ` / ${selectedLinePart.name || selectedLinePart.id}` : ''}
        </p>
      )}
      {mode === 'parts' ? (
        <table className="mt-3">
          <thead>
            <tr>
              <th>グループ</th>
              <th>部品キー</th>
              <th>パーツ名</th>
              <th className="num">数量</th>
              <th className="num">単価</th>
              <th className="num">材料費</th>
              <th className="num">工賃</th>
              <th className="num">間接費</th>
              <th className="num">合計</th>
            </tr>
          </thead>
          <tbody>
            {filteredDisplayModelBomParts.map((row) => (
              <tr key={row.part_key}>
                <td>{row.part_group}</td>
                <td>{row.part_key}</td>
                <td>{row.part_name || ''}</td>
                <td className="num">{row.bom_quantity}</td>
                <td className="num">{yen(row.unit_cost)}</td>
                <td className="num">{yen(row.material_cost)}</td>
                <td className="num">{yen(row.labor_cost)}</td>
                <td className="num">{yen(row.indirect_cost)}</td>
                <td className="num">{yen(row.subtotal)}</td>
              </tr>
            ))}
          </tbody>
          <tfoot>
            <tr>
              <td colSpan={8}>総合計</td>
              <td className="num">{yen(displayModelBomGrandTotal)}</td>
            </tr>
          </tfoot>
        </table>
      ) : (
        <>
          <table className="mt-3">
            <thead>
              <tr>
                <th>構成部品名</th>
                <th>商品コード</th>
                <th>部品名</th>
                <th>規格</th>
                <th className="num">数量</th>
                <th className="num">単価</th>
                <th className="num">材料費</th>
                <th className="num">工賃</th>
                <th>区分</th>
                <th className="num">間接費</th>
                <th className="num">合計</th>
              </tr>
            </thead>
            <tbody>
              {!isPartWithoutLine && (
                <tr>
                  <td>工賃</td>
                  <td />
                  <td>
                    {effectiveDurationMinutes != null ? `${effectiveDurationMinutes}分` : ''}
                    {mode === 'order' && orderReportTotalMinutes > 0
                      ? `（日報 ${orderReportTotalMinutes}分 ÷ ${orderProductionQty}台）`
                      : ''}
                  </td>
                  <td />
                  <td className="num" />
                  <td className="num" />
                  <td className="num" />
                  <td className="num">{yen(headerLaborCost)}</td>
                  <td />
                  <td className="num">{yen(headerLaborIndirectCost)}</td>
                  <td className="num">{yen(headerLaborCost + headerLaborIndirectCost)}</td>
                </tr>
              )}
              {printablePartRows.map((row) => (
                <tr key={row.id}>
                  <td>{row.component_name}</td>
                  <td>{row.product_code}</td>
                  <td>{row.part_name}</td>
                  <td>{row.spec}</td>
                  <td className="num">{row.quantity}</td>
                  <td className="num">{row.unit_price ? yen(toNumber(row.unit_price)) : ''}</td>
                  <td className="num">{yen(toNumber(row.material_cost))}</td>
                  <td className="num">{yen(isPartWithoutLine ? 0 : toNumber(row.labor_cost))}</td>
                  <td>{row.cost_type}</td>
                  <td className="num">{yen(toNumber(row.indirect_cost))}</td>
                  <td className="num">
                    {yen(
                      isPartWithoutLine
                        ? toNumber(row.material_cost) + toNumber(row.indirect_cost)
                        : calculateRowTotal(row)
                    )}
                  </td>
                </tr>
              ))}
            </tbody>
          </table>
          <table className="mt-3">
            <thead>
              <tr>
                <th />
                <th className="num">材料費</th>
                <th className="num">工賃</th>
                <th className="num">間接費</th>
                <th className="num">総合計</th>
              </tr>
            </thead>
            <tbody>
              <tr>
                <td>{mode === 'order' && constituentQty !== 1 ? `内訳合計（1台・構成数量 ${constituentQty}）` : '内訳合計'}</td>
                <td className="num">{yen(materialTotal)}</td>
                <td className="num">{yen(laborTotal)}</td>
                <td className="num">{yen(indirectTotal)}</td>
                <td className="num">{yen(grandTotal)}</td>
              </tr>
              {mode === 'order' && (
                <tr>
                  <td>制作数量掛け（数量 {productionQty.toLocaleString('ja-JP')}）</td>
                  <td className="num">{yen(qtyMaterialTotal)}</td>
                  <td className="num">{yen(qtyLaborTotal)}</td>
                  <td className="num">{yen(qtyIndirectTotal)}</td>
                  <td className="num">{yen(qtyGrandTotal)}</td>
                </tr>
              )}
            </tbody>
          </table>
        </>
      )}
    </div>
    </>
  )
}