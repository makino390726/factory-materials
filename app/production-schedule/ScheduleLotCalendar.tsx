'use client'

import { useMemo, useRef, type CSSProperties } from 'react'

const WEEKDAYS = ['日', '月', '火', '水', '木', '金', '土']
const ROW_H = 28
const SEQ_W = 44
const MODEL_W = 176
const GROUP_W = 92
const LABEL_W = SEQ_W + MODEL_W + GROUP_W
const DAY_W = 52
const MONTH_H = 22
const DAY_H = 36
const HEADER_H = MONTH_H + DAY_H
const LOT_COLOR_HEX = [
  '#0ea5e9',
  '#8b5cf6',
  '#10b981',
  '#f59e0b',
  '#f43f5e',
  '#06b6d4',
  '#d946ef',
  '#65a30d',
]

type ColoredLot = ScheduleCalendarLot & { color: string }

export type ScheduleCalendarLot = {
  key: string
  model: string
  quantity: number
  sequence: number
  start_date: string
  end_date: string
  lead_time_working_days?: number
  total_days: number
  work_groups: Array<{
    work_group_code: string
    work_group_name: string
    start_date: string
    end_date: string
  }>
}

export type ScheduleCalendarCell = {
  date: string
  work_group_code: string
  lot_key: string | null
  actual_minutes: number
  has_actual: boolean
}

type Day = { iso: string; day: number; dow: number; monthStart: boolean }

function todayIso() {
  const now = new Date()
  return `${now.getFullYear()}-${String(now.getMonth() + 1).padStart(2, '0')}-${String(now.getDate()).padStart(2, '0')}`
}

function parseIso(iso: string) {
  const [year, month, day] = iso.split('-').map(Number)
  return new Date(year, (month || 1) - 1, day || 1)
}

function isoFromParts(year: number, monthIndex: number, day: number) {
  return `${year}-${String(monthIndex + 1).padStart(2, '0')}-${String(day).padStart(2, '0')}`
}

function shortDate(iso: string) {
  const match = iso.match(/^\d{4}-(\d{2})-(\d{2})$/)
  if (!match) return iso
  return `${Number(match[1])}/${Number(match[2])}`
}

function buildDays(start: Date, months: number): Day[] {
  const list: Day[] = []
  const cursor = new Date(start.getFullYear(), start.getMonth(), 1)
  const last = new Date(start.getFullYear(), start.getMonth() + months, 0)
  while (cursor <= last) {
    list.push({
      iso: isoFromParts(cursor.getFullYear(), cursor.getMonth(), cursor.getDate()),
      day: cursor.getDate(),
      dow: cursor.getDay(),
      monthStart: cursor.getDate() === 1 && list.length > 0,
    })
    cursor.setDate(cursor.getDate() + 1)
  }
  return list
}

function buildDaysBetween(startIso: string, endIso: string): Day[] {
  const list: Day[] = []
  const cursor = parseIso(startIso)
  const last = parseIso(endIso)
  if (Number.isNaN(cursor.getTime()) || Number.isNaN(last.getTime()) || last < cursor) return list
  while (cursor <= last) {
    list.push({
      iso: isoFromParts(cursor.getFullYear(), cursor.getMonth(), cursor.getDate()),
      day: cursor.getDate(),
      dow: cursor.getDay(),
      monthStart: cursor.getDate() === 1 && list.length > 0,
    })
    cursor.setDate(cursor.getDate() + 1)
  }
  return list
}

function monthBands(days: Day[]) {
  const bands: Array<{ key: string; label: string; days: number }> = []
  for (const day of days) {
    const key = day.iso.slice(0, 7)
    const last = bands[bands.length - 1]
    if (!last || last.key !== key) {
      const [year, month] = key.split('-').map(Number)
      bands.push({ key, label: `${year}年${month}月`, days: 1 })
    } else {
      last.days += 1
    }
  }
  return bands
}

export default function ScheduleLotCalendar({
  lots,
  cells,
  modelLabel,
  rangeStart,
  sundayDates = [],
  weekdayExtraMinutes = 0,
}: {
  lots: ScheduleCalendarLot[]
  cells: ScheduleCalendarCell[]
  modelLabel: (model: string) => string
  rangeStart: string
  sundayDates?: string[]
  weekdayExtraMinutes?: number
}) {
  const sundaySet = useMemo(() => new Set(sundayDates), [sundayDates])
  const today = todayIso()
  const topScrollRef = useRef<HTMLDivElement>(null)
  const bodyScrollRef = useRef<HTMLDivElement>(null)
  const syncingScroll = useRef(false)
  const period = useMemo(() => {
    const starts = lots.map((lot) => lot.start_date).filter(Boolean).sort()
    const ends = lots.map((lot) => lot.end_date).filter(Boolean).sort()
    const start = starts[0] || rangeStart || today
    const end = ends[ends.length - 1] || start
    return { start, end: end < start ? start : end }
  }, [lots, rangeStart, today])
  const days = useMemo(() => buildDaysBetween(period.start, period.end), [period.end, period.start])
  const bands = useMemo(() => monthBands(days), [days])
  const coloredLots = useMemo(
    () =>
      lots.map((lot, index) => ({
        ...lot,
        color: LOT_COLOR_HEX[index % LOT_COLOR_HEX.length],
      })),
    [lots]
  )
  const shownLots = coloredLots
  const actualByKey = useMemo(() => {
    const map = new Map<string, number>()
    for (const cell of cells) {
      if (!cell.has_actual || !cell.lot_key) continue
      map.set(`${cell.lot_key}|${cell.work_group_code}|${cell.date}`, cell.actual_minutes)
    }
    return map
  }, [cells])
  const width = LABEL_W + days.length * DAY_W

  const syncScroll = (source: 'top' | 'body') => {
    const top = topScrollRef.current
    const body = bodyScrollRef.current
    if (!top || !body || syncingScroll.current) return
    syncingScroll.current = true
    if (source === 'top') body.scrollLeft = top.scrollLeft
    else top.scrollLeft = body.scrollLeft
    syncingScroll.current = false
  }

  return (
    <div className="schedule-lot-gantt flex flex-col gap-2 text-slate-900">
      <div className="flex flex-wrap items-center justify-between gap-2 rounded-xl bg-white px-3 py-2 shadow-sm no-print">
        <div className="flex flex-wrap items-center gap-2">
          <h2 className="text-lg font-bold text-slate-900">
            {period.start} 〜 {period.end}
          </h2>
          <span className="text-sm text-slate-500">全 {shownLots.length} ロット</span>
        </div>
        <div className="flex flex-wrap gap-2 text-xs">
          <Legend className="bg-sky-500 text-white" label="リードタイムの色" />
          <Legend className="bg-white text-slate-900" label="着手日" />
          <Legend className="bg-white text-slate-900" label="完了日" />
          <Legend className="bg-emerald-100 text-emerald-950" label="実績" />
          {weekdayExtraMinutes > 0 ? (
            <Legend className="bg-orange-100 text-orange-950" label={`平日 +${weekdayExtraMinutes}分`} />
          ) : null}
          {sundayDates.length > 0 ? (
            <Legend className="bg-rose-200 text-rose-950" label="日曜出勤" />
          ) : null}
        </div>
      </div>

      <div className="rounded-xl bg-white shadow-sm no-print">
        {shownLots.length === 0 ? (
          <p className="px-4 py-8 text-sm text-slate-500">表示するロットはありません。</p>
        ) : (
          <>
            <div
              ref={topScrollRef}
              className="schedule-lot-scroll overflow-x-scroll overflow-y-hidden"
              onScroll={() => syncScroll('top')}
            >
              <div style={{ width, height: 16 }} />
            </div>
            <div
              ref={bodyScrollRef}
              className="schedule-lot-scroll overflow-x-scroll"
              onScroll={() => syncScroll('body')}
            >
              <CalendarGrid
                lots={shownLots}
                days={days}
                bands={bands}
                today={today}
                width={width}
                modelLabel={modelLabel}
                actualByKey={actualByKey}
                sundaySet={sundaySet}
              />
            </div>
          </>
        )}
      </div>

      <div className="schedule-print-only space-y-3">
        {printMonths(lots).map((monthKey) => {
          const monthDate = parseIso(`${monthKey}-01`)
          const monthDays = buildDays(monthDate, 1)
          const monthLots = coloredLots
          return (
            <div key={`print-${monthKey}`} className="schedule-print-lot-gantt">
              <p className="schedule-print-month-title">
                {monthDate.getFullYear()}年{monthDate.getMonth() + 1}月
              </p>
              <CalendarGrid
                lots={monthLots}
                days={monthDays}
                bands={monthBands(monthDays)}
                today={today}
                width={LABEL_W + monthDays.length * 28}
                dayWidth={28}
                modelLabel={modelLabel}
                actualByKey={actualByKey}
                sundaySet={sundaySet}
                compact
              />
            </div>
          )
        })}
      </div>
    </div>
  )
}

function printMonths(lots: ScheduleCalendarLot[]) {
  const keys = new Set<string>()
  for (const lot of lots) {
    const cursor = parseIso(lot.start_date)
    const end = parseIso(lot.end_date)
    while (cursor <= end) {
      keys.add(`${cursor.getFullYear()}-${String(cursor.getMonth() + 1).padStart(2, '0')}`)
      cursor.setMonth(cursor.getMonth() + 1, 1)
    }
  }
  return [...keys].sort()
}

function CalendarGrid({
  lots,
  days,
  bands,
  today,
  width,
  dayWidth = DAY_W,
  modelLabel,
  actualByKey,
  sundaySet,
  compact = false,
}: {
  lots: ColoredLot[]
  days: Day[]
  bands: Array<{ key: string; label: string; days: number }>
  today: string
  width: number
  dayWidth?: number
  modelLabel: (model: string) => string
  actualByKey: Map<string, number>
  sundaySet: Set<string>
  compact?: boolean
}) {
  return (
    <div style={{ width }}>
      <div className="sticky top-0 z-30 flex border-b border-slate-300 bg-slate-100">
        <div className="sticky left-0 z-40 flex shrink-0 border-r border-slate-300 bg-slate-100">
          <HeaderCell width={SEQ_W}>順序</HeaderCell>
          <HeaderCell width={MODEL_W}>機種</HeaderCell>
          <HeaderCell width={GROUP_W}>工程</HeaderCell>
        </div>
        <div>
          <div className="flex" style={{ height: MONTH_H }}>
            {bands.map((band) => (
              <div
                key={band.key}
                className="flex shrink-0 items-center border-r border-slate-300 px-2 text-[11px] font-semibold text-slate-700"
                style={{ width: band.days * dayWidth }}
              >
                {band.label}
              </div>
            ))}
          </div>
          <div className="flex" style={{ height: DAY_H }}>
            {days.map((day) => (
              <div
                key={day.iso}
                className={`flex shrink-0 flex-col items-center justify-center border-r border-slate-200 text-[11px] leading-tight ${
                  day.dow === 0 ? 'text-rose-600' : day.dow === 6 ? 'text-sky-700' : 'text-slate-600'
                } ${day.iso === today ? 'bg-rose-50' : ''} ${sundaySet.has(day.iso) ? 'bg-rose-100' : ''} ${day.monthStart ? 'shadow-[inset_2px_0_0_0_#64748b]' : ''}`}
                style={{ width: dayWidth, height: DAY_H }}
              >
                <span>{compact ? '' : WEEKDAYS[day.dow]}</span>
                <span
                  className={
                    day.iso === today
                      ? 'inline-flex h-5 w-5 items-center justify-center rounded-full bg-rose-600 text-[11px] font-bold text-white'
                      : 'font-semibold'
                  }
                >
                  {day.day}
                </span>
                {sundaySet.has(day.iso) ? <span className="text-[9px] font-semibold text-rose-700">出勤</span> : null}
              </div>
            ))}
          </div>
        </div>
      </div>

      {lots.map((lot, index) => (
        <LotBand
          key={lot.key}
          lot={lot}
          days={days}
          today={today}
          dayWidth={dayWidth}
          stripe={index % 2 === 1}
          modelLabel={modelLabel}
          actualByKey={actualByKey}
          compact={compact}
        />
      ))}
    </div>
  )
}

function LotBand({
  lot,
  days,
  today,
  dayWidth,
  stripe,
  modelLabel,
  actualByKey,
  compact,
}: {
  lot: ColoredLot
  days: Day[]
  today: string
  dayWidth: number
  stripe: boolean
  modelLabel: (model: string) => string
  actualByKey: Map<string, number>
  compact: boolean
}) {
  const labelBg = stripe ? 'bg-slate-50' : 'bg-white'
  const rows = 1 + lot.work_groups.length
  const name = modelLabel(lot.model)
  return (
    <div className="flex shadow-[inset_0_2px_0_0_#cbd5e1]" style={{ height: ROW_H * rows }}>
      <div className={`sticky left-0 z-10 flex shrink-0 border-r border-slate-300 ${labelBg}`}>
        <div
          className="flex items-start justify-center border-r border-slate-200 px-1 py-1 text-[12px] font-semibold text-slate-800"
          style={{ width: SEQ_W }}
        >
          {lot.sequence}
        </div>
        <div className="border-r border-slate-200 px-1.5 py-1" style={{ width: MODEL_W }}>
          <div className="flex items-center gap-1 truncate text-[12px] font-semibold text-slate-900" title={name}>
            <span
              className="inline-block h-2.5 w-4 shrink-0 rounded-sm"
              style={{ backgroundColor: lot.color }}
            />
            <span className="truncate">{name}</span>
          </div>
          <div className="text-[10px] leading-tight text-slate-600">
            着手 {shortDate(lot.start_date)} ／ 完了 {shortDate(lot.end_date)}
          </div>
          <div className="text-[10px] leading-tight text-slate-500">
            {lot.quantity}台 ／ 稼働日LT {lot.lead_time_working_days ?? lot.total_days}日
          </div>
        </div>
        <div style={{ width: GROUP_W }}>
          <RowLabel title={`ロット期間 ${lot.start_date}〜${lot.end_date}`}>期間</RowLabel>
          {lot.work_groups.map((group) => (
            <RowLabel
              key={group.work_group_code}
              title={`${group.work_group_name} ${group.start_date}〜${group.end_date}`}
            >
              {group.work_group_name}
            </RowLabel>
          ))}
        </div>
      </div>
      <div className="shrink-0">
        <DayRow
          days={days}
          today={today}
          dayWidth={dayWidth}
          start={lot.start_date}
          end={lot.end_date}
          startLabel={compact ? '着' : '着手日'}
          endLabel={compact ? '完' : '完了日'}
          startClass="bg-white text-slate-900"
          endClass="bg-white text-slate-900"
          spanColor={lot.color}
        />
        {lot.work_groups.map((group) => (
          <DayRow
            key={group.work_group_code}
            days={days}
            today={today}
            dayWidth={dayWidth}
            start={group.start_date}
            end={group.end_date}
            startLabel={compact ? '着' : '着手'}
            endLabel={compact ? '完' : '完了'}
            startClass="bg-white text-slate-900"
            endClass="bg-white text-slate-900"
            spanColor={lot.color}
            actualFor={(iso) => actualByKey.get(`${lot.key}|${group.work_group_code}|${iso}`) || 0}
          />
        ))}
      </div>
    </div>
  )
}

function DayRow({
  days,
  today,
  dayWidth,
  start,
  end,
  startLabel,
  endLabel,
  startClass,
  endClass,
  spanColor,
  actualFor,
}: {
  days: Day[]
  today: string
  dayWidth: number
  start: string
  end: string
  startLabel: string
  endLabel: string
  startClass: string
  endClass: string
  spanColor: string
  actualFor?: (iso: string) => number
}) {
  return (
    <div className="flex" style={{ height: ROW_H }}>
      {days.map((day) => {
        const inSpan = day.iso >= start && day.iso <= end
        const marks: Array<{ kind: string; className: string }> = []
        if (day.iso === start) marks.push({ kind: startLabel, className: startClass })
        if (day.iso === end) marks.push({ kind: endLabel, className: endClass })
        const actual = actualFor?.(day.iso) || 0
        if (actual > 0) marks.push({ kind: '実績', className: 'bg-emerald-100 text-emerald-950' })
        const weekend = day.dow === 0 || day.dow === 6
        const title = [
          inSpan ? `${start}〜${end}` : '',
          day.iso === start ? `着手 ${start}` : '',
          day.iso === end ? `完了 ${end}` : '',
          actual > 0 ? `実績 ${actual}分` : '',
        ]
          .filter(Boolean)
          .join(' / ')
        return (
          <div
            key={day.iso}
            className={`flex shrink-0 items-center justify-center overflow-hidden border-r border-b border-slate-200 ${
              inSpan
                ? 'schedule-lot-span'
                : day.iso === today
                  ? 'bg-rose-50'
                  : weekend
                    ? 'bg-slate-50'
                    : 'bg-white'
            } ${day.monthStart ? 'shadow-[inset_2px_0_0_0_#64748b]' : ''}`}
            style={
              inSpan
                ? ({
                    width: dayWidth,
                    height: ROW_H,
                    backgroundColor: spanColor,
                    ['--lot-bg']: spanColor,
                  } as CSSProperties)
                : { width: dayWidth, height: ROW_H }
            }
            title={title || undefined}
          >
            {marks.length > 0 ? (
              <div className="flex max-h-full flex-col items-center justify-center gap-px">
                {marks.map((mark) => (
                  <span
                    key={mark.kind}
                    className={`rounded px-0.5 text-[10px] font-semibold leading-none ${mark.className}`}
                  >
                    {mark.kind}
                  </span>
                ))}
              </div>
            ) : null}
          </div>
        )
      })}
    </div>
  )
}

function HeaderCell({ width, children }: { width: number; children: string }) {
  return (
    <div
      className="flex items-end border-r border-slate-200 px-1.5 pb-1 text-xs font-semibold text-slate-700"
      style={{ width, height: HEADER_H }}
    >
      {children}
    </div>
  )
}

function RowLabel({ title, children }: { title: string; children: string }) {
  return (
    <div
      className="flex items-center truncate border-b border-slate-200 px-1 text-[11px] font-medium text-slate-800"
      style={{ height: ROW_H }}
      title={title}
    >
      {children}
    </div>
  )
}

function Legend({ className, label }: { className: string; label: string }) {
  return <span className={`rounded border border-black/5 px-2 py-1 font-semibold ${className}`}>{label}</span>
}
