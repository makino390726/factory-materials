/**
 * Factory Materials 取説用の画面と印刷イメージ
 * 用法: node scripts/capture-factory-manual.mjs
 */
import fs from 'fs'
import path from 'path'
import { createRequire } from 'module'
import { fileURLToPath } from 'url'

const require = createRequire(path.join(path.dirname(fileURLToPath(import.meta.url)), '..', '..', 'estimate-system', 'package.json'))
const puppeteer = require('puppeteer')

const __dirname = path.dirname(fileURLToPath(import.meta.url))
const ROOT = path.join(__dirname, '..')
const OUT_DIR = path.join(ROOT, 'docs', 'manual', 'screenshots')
const BASE = (process.env.MANUAL_BASE_URL || 'https://factory-materials.vercel.app').replace(/\/$/, '')

const sleep = (ms) => new Promise((resolve) => setTimeout(resolve, ms))

const SCREENS = [
  { file: '00-menu', path: '/', title: 'メインメニュー', waitText: '在庫管理システム' },
  { file: '01-scan', path: '/stock/scan', title: '現場操作', waitText: 'QR' },
  { file: '02-work-reports', path: '/work-reports', title: '作業日報入力', waitText: '日報' },
  { file: '03-sets', path: '/stock/sets', title: 'セット品払い出し', waitText: 'セット' },
  { file: '04-receive', path: '/stock/receive', title: '入出庫管理表', waitText: '入出庫' },
  { file: '05-inventory', path: '/inventory', title: '在庫管理ダッシュボード', waitText: '在庫' },
  { file: '06-register', path: '/products/register', title: '製品登録', waitText: '登録' },
  { file: '07-labels', path: '/labels/products', title: '製品ラベル印刷', waitText: 'ラベル' },
  { file: '08-import', path: '/products/import', title: '製品データインポート', waitText: 'インポート' },
  { file: '09-products', path: '/products', title: '製品マスタ', waitText: '製品' },
  { file: '10-cost-reports', path: '/work-orders/cost-reports', title: '原価計算結果一覧', waitText: '原価' },
  { file: '11-plan', path: '/heater/manufacturing-plan', title: '製造計画', waitText: '製造計画' },
  { file: '12-allocation', path: '/manufacturing-plan-allocation', title: '配分計算', waitText: '配分' },
  { file: '13-schedule', path: '/production-schedule', title: '生産スケジュール', waitText: 'スケジュール' },
  { file: '14-cost', path: '/work-orders/cost', title: '原価計算', waitText: '原価' },
  { file: '15-bom', path: '/heater/bom', title: '部品表', waitText: '部品' },
  { file: '16-parts-usage', path: '/heater/parts-usage', title: '商品コード別使用機種', waitText: '使用機種' },
  { file: '17-models', path: '/heater/models', title: '機種マスタ', waitText: '機種' },
  { file: '18-model-orders', path: '/heater/model-orders', title: '機種別制作指令', waitText: '指令' },
  { file: '19-process', path: '/process-management', title: '入庫伝票処理', waitText: '工程' },
  { file: '20-instructions', path: '/work-instructions', title: '製作指図書', waitText: '指図書' },
  { file: '21-production-value', path: '/production-value', title: '生産額集計', waitText: '生産額' },
  { file: '22-parts-master', path: '/heater/parts-master', title: 'パーツリスト', waitText: 'パーツ' },
  { file: '23-drawing', path: '/heater/drawing-cost', title: '図面原価', waitText: '図面' },
  { file: '24-staffs', path: '/staffs', title: 'スタッフマスタ', waitText: 'スタッフ' },
  { file: '25-lines', path: '/lines', title: 'L指令マスタ', waitText: 'L指令' },
  { file: '26-summary', path: '/work-reports/summary', title: '日報集計', waitText: '集計' },
  { file: '27-notify', path: '/notifications/send', title: '通知送信管理', waitText: '通知' },
  { file: '28-orders', path: '/work-orders', title: 'D指令マスタ', waitText: 'D指令' },
  { file: '29-machines', path: '/machines', title: '機械設備分類マスタ', waitText: '機械' },
  { file: '30-groups', path: '/work-group-master', title: '作業グループマスタ', waitText: 'グループ' },
  { file: '31-contents', path: '/work-contents', title: '作業内容マスタ', waitText: '作業' },
  { file: '32-masters-import', path: '/masters/import', title: 'マスタCSV取込', waitText: 'CSV' },
]

async function loginStaff() {
  const staffsRes = await fetch(`${BASE}/api/staffs`)
  if (!staffsRes.ok) throw new Error('スタッフ一覧を取得できません')
  const staffs = await staffsRes.json()
  const loginId = String(staffs?.[0]?.login_id || '').trim()
  if (!loginId) throw new Error('ログインIDがありません')
  const loginRes = await fetch(`${BASE}/api/login`, {
    method: 'POST',
    headers: { 'Content-Type': 'application/json' },
    body: JSON.stringify({ login_id: loginId }),
  })
  const login = await loginRes.json()
  if (!loginRes.ok || !login.success) throw new Error('ログインに失敗しました')
  return login.staff
}

async function openPage(page, route, waitText) {
  await page.goto(`${BASE}${route}`, { waitUntil: 'domcontentloaded', timeout: 90000 })
  await sleep(2200)
  if (!waitText) return
  const started = Date.now()
  while (Date.now() - started < 20000) {
    const hit = await page.evaluate((text) => document.body.innerText.includes(text), waitText)
    if (hit) return
    await sleep(500)
  }
}

async function shotViewport(page, file) {
  await page.screenshot({ path: path.join(OUT_DIR, `${file}.png`), fullPage: false })
}

async function shotPrint(page, file, rootSelector) {
  await page.emulateMediaType('print')
  await sleep(600)
  await page.evaluate((selector) => {
    const el = selector ? document.querySelector(selector) : document.body
    if (!el) return
    el.style.setProperty('display', 'block', 'important')
    el.style.setProperty('visibility', 'visible', 'important')
    el.style.setProperty('position', 'relative', 'important')
    el.style.setProperty('background', '#fff', 'important')
    el.style.setProperty('color', '#111', 'important')
    el.scrollIntoView({ block: 'start' })
  }, rootSelector || 'body')
  await sleep(300)
  const box = await page.evaluate((selector) => {
    const el = selector ? document.querySelector(selector) : document.body
    if (!el) return null
    const rect = el.getBoundingClientRect()
    const text = (el.innerText || '').replace(/\s/g, '')
    return {
      x: Math.max(0, rect.x),
      y: Math.max(0, rect.y),
      width: rect.width,
      height: rect.height,
      text: text.slice(0, 80),
      length: text.length,
    }
  }, rootSelector || '')
  if (!box || box.length < 8) {
    throw new Error(`印刷内容が空です: ${rootSelector || 'body'} ${box ? box.text : ''}`)
  }
  const viewport = page.viewport()
  await page.screenshot({
    path: path.join(OUT_DIR, `${file}.png`),
    clip: {
      x: Math.min(box.x, viewport.width - 20),
      y: Math.min(Math.max(0, box.y), viewport.height - 20),
      width: Math.max(20, Math.min(box.width, viewport.width - Math.min(box.x, viewport.width - 20))),
      height: Math.max(20, Math.min(box.height, 1100, viewport.height - Math.min(Math.max(0, box.y), viewport.height - 20))),
    },
  })
  await page.emulateMediaType('screen')
}

async function setNativeValue(page, selector, value) {
  await page.evaluate(
    (sel, next) => {
      const el = document.querySelector(sel)
      if (!el) return
      const proto = el instanceof HTMLSelectElement ? HTMLSelectElement.prototype : HTMLInputElement.prototype
      const setter = Object.getOwnPropertyDescriptor(proto, 'value')?.set
      setter?.call(el, next)
      el.dispatchEvent(new Event('input', { bubbles: true }))
      el.dispatchEvent(new Event('change', { bubbles: true }))
    },
    selector,
    value
  )
}

async function clickButton(page, label) {
  const clicked = await page.evaluate((text) => {
    const button = [...document.querySelectorAll('button')].find((el) =>
      el.textContent.replace(/\s/g, '').includes(text.replace(/\s/g, ''))
    )
    if (!button || button.disabled) return false
    button.click()
    return true
  }, label)
  if (!clicked) throw new Error(`ボタンがありません: ${label}`)
}

async function waitForText(page, text, timeout = 20000) {
  const started = Date.now()
  while (Date.now() - started < timeout) {
    const hit = await page.evaluate((value) => document.body.innerText.includes(value), text)
    if (hit) return
    await sleep(400)
  }
  throw new Error(`表示されません: ${text}`)
}

async function main() {
  fs.mkdirSync(OUT_DIR, { recursive: true })
  const staff = await loginStaff()
  const browser = await puppeteer.launch({
    headless: true,
    executablePath: process.env.CHROME_PATH || 'C:\\Program Files\\Google\\Chrome\\Application\\chrome.exe',
    args: ['--no-sandbox', '--disable-setuid-sandbox'],
  })
  const page = await browser.newPage()
  page.on('dialog', (dialog) => {
    dialog.accept().catch(() => undefined)
  })
  await page.evaluateOnNewDocument((value) => {
    sessionStorage.setItem('staff', value)
  }, JSON.stringify(staff))
  await page.setViewport({ width: 1440, height: 900, deviceScaleFactor: 1 })

  const manifest = []
  const record = async (file, title, fn) => {
    try {
      await fn()
      manifest.push({ file: `${file}.png`, title, status: 'ok' })
      console.log(`OK  ${file}.png  ${title}`)
    } catch (error) {
      const message = error instanceof Error ? error.message : String(error)
      manifest.push({ file: `${file}.png`, title, status: 'fail', error: message })
      console.error(`NG  ${file}  ${message}`)
      await page.emulateMediaType('screen').catch(() => undefined)
    }
  }

  const only = new Set(
    String(process.env.ONLY || '')
      .split(',')
      .map((item) => item.trim())
      .filter(Boolean)
  )
  const wanted = (file) => only.size === 0 || only.has(file)

  for (const item of SCREENS) {
    if (!wanted(item.file)) continue
    await record(item.file, item.title, async () => {
      await openPage(page, item.path, item.waitText)
      await shotViewport(page, item.file)
    })
  }

  if (wanted('05-inventory-print')) await record('05-inventory-print', '棚卸表 印刷', async () => {
    await openPage(page, '/inventory', '棚卸表印刷')
    await page.waitForFunction(() => /棚卸表印刷（A4）\s*\d+件/.test(document.body.innerText), { timeout: 30000 })
    await page.evaluate(() => document.body.setAttribute('data-print-target', 'audit-tags'))
    await shotPrint(page, '05-inventory-print', '#inventory-audit-print-root')
  })

  if (wanted('05-inventory-report-print')) await record('05-inventory-report-print', '監査帳票 印刷', async () => {
    await openPage(page, '/inventory', '監査帳票')
    await page.evaluate(() => {
      window.confirm = () => true
      window.print = () => {}
      window.alert = () => {}
    })
    await page.evaluate(() => {
      const inputs = [...document.querySelectorAll('input[type="date"]')]
      const values = ['2026-09-01', '2026-12-01']
      inputs.slice(0, 2).forEach((el, index) => {
        const setter = Object.getOwnPropertyDescriptor(HTMLInputElement.prototype, 'value')?.set
        setter?.call(el, values[index])
        el.dispatchEvent(new Event('input', { bubbles: true }))
        el.dispatchEvent(new Event('change', { bubbles: true }))
      })
    })
    await page.waitForFunction(
      () => [...document.querySelectorAll('button')].some((button) => button.textContent.includes('監査帳票印刷') && !button.disabled),
      { timeout: 15000 }
    )
    await clickButton(page, '監査帳票印刷')
    await page.waitForFunction(
      () => (document.querySelector('#inventory-audit-report-print-root')?.innerText || '').replace(/\s/g, '').length > 8,
      { timeout: 20000 }
    )
    await page.evaluate(() => document.body.setAttribute('data-print-target', 'audit-report'))
    await shotPrint(page, '05-inventory-report-print', '#inventory-audit-report-print-root')
  })

  if (wanted('10-cost-reports-print')) await record('10-cost-reports-print', '原価計算結果一覧 印刷', async () => {
    await openPage(page, '/work-orders/cost-reports', '原価')
    await page.waitForFunction(
      () => document.body.innerText.includes('読込中') === false && document.querySelectorAll('tbody tr').length > 0,
      { timeout: 30000 }
    )
    await shotPrint(page, '10-cost-reports-print', 'table')
  })

  if (wanted('11-plan-print')) await record('11-plan-print', '製造計画 印刷', async () => {
    await openPage(page, '/heater/manufacturing-plan', '製造計画')
    await page.waitForFunction(() => document.body.innerText.includes('製造台数（台）'), { timeout: 20000 })
    await page.evaluate(() => {
      const nodes = [...document.querySelectorAll('h2, h3, p, span, div, button')].filter((node) =>
        node.textContent.includes('機種別製造台数入力')
      )
      nodes.sort((a, b) => a.textContent.length - b.textContent.length)
      nodes[0]?.scrollIntoView({ block: 'start' })
    })
    await sleep(500)
    await page.screenshot({ path: path.join(OUT_DIR, '11-plan-print.png'), fullPage: false })
  })

  if (wanted('12-allocation-print')) await record('12-allocation-print', '配分計算 印刷', async () => {
    await openPage(page, '/manufacturing-plan-allocation', '配分')
    await page.evaluate(() => {
      const select = document.querySelector('select')
      if (!select) return
      const option = [...select.options].find((item) => item.value)
      if (!option) return
      const setter = Object.getOwnPropertyDescriptor(HTMLSelectElement.prototype, 'value')?.set
      setter?.call(select, option.value)
      select.dispatchEvent(new Event('change', { bubbles: true }))
    })
    await sleep(2000)
    await shotPrint(page, '12-allocation-print', 'table')
  })

  if (wanted('13-schedule-print')) await record('13-schedule-print', '生産スケジュール 印刷', async () => {
    await openPage(page, '/production-schedule', 'スケジュール')
    await page.waitForFunction(
      () => [...(document.querySelector('select')?.options || [])].some((option) => option.value),
      { timeout: 20000 }
    )
    const planValue = await page.$eval('select', (select) => [...select.options].find((option) => option.value)?.value || '')
    if (!planValue) throw new Error('製造計画がありません')
    await page.select('select', planValue)
    await page.waitForFunction(
      () => [...document.querySelectorAll('button')].some((button) => button.textContent.includes('スケジュール算出') && !button.disabled),
      { timeout: 20000 }
    )
    await clickButton(page, 'スケジュール算出')
    await page.waitForFunction(() => Boolean(document.querySelector('.schedule-print-root')), { timeout: 60000 })
    await shotPrint(page, '13-schedule-print', '.schedule-print-root')
  })

  if (wanted('14-cost-print')) await record('14-cost-print', '原価計算 印刷', async () => {
    await openPage(page, '/work-orders/cost', '原価')
    await shotPrint(page, '14-cost-print', '.cost-print-sheet')
  })

  if (wanted('16-parts-usage-print')) await record('16-parts-usage-print', '使用機種 印刷', async () => {
    await openPage(page, '/heater/parts-usage', '使用機種')
    await page.waitForFunction(() => document.querySelectorAll('tbody tr').length > 0, { timeout: 30000 })
    await shotPrint(page, '16-parts-usage-print', 'table')
  })

  if (wanted('21-production-value-print')) await record('21-production-value-print', '生産額集計 印刷', async () => {
    await openPage(page, '/production-value', '生産額')
    await page.waitForFunction(
      () => document.body.innerText.includes('集計中') === false && document.querySelectorAll('tbody tr').length > 0,
      { timeout: 30000 }
    )
    await shotPrint(page, '21-production-value-print', 'table')
  })

  if (wanted('22-parts-master-print')) await record('22-parts-master-print', 'パーツリスト 印刷', async () => {
    await openPage(page, '/heater/parts-master', 'パーツ')
    await shotPrint(page, '22-parts-master-print', 'table')
  })

  if (wanted('26-summary-print')) await record('26-summary-print', '日報集計 印刷', async () => {
    await openPage(page, '/work-reports/summary', '集計')
    await shotPrint(page, '26-summary-print', 'table')
  })

  if (wanted('07-labels-print')) await record('07-labels-print', '製品ラベル 印刷プレビュー', async () => {
    await openPage(page, '/labels/products', 'ラベル')
    await page.waitForFunction(
      () => [...document.querySelectorAll('select')].some((select) => select.textContent.includes('製品を選択') && [...select.options].some((option) => option.value)),
      { timeout: 20000 }
    )
    await page.evaluate(() => {
      const select = [...document.querySelectorAll('select')].find((el) => el.textContent.includes('製品を選択'))
      const option = [...select.options].find((item) => item.value)
      const setter = Object.getOwnPropertyDescriptor(HTMLSelectElement.prototype, 'value')?.set
      setter?.call(select, option.value)
      select.dispatchEvent(new Event('change', { bubbles: true }))
    })
    await sleep(800)
    await clickButton(page, 'プレビュー')
    await page.waitForFunction(() => document.body.innerText.includes('印刷プレビュー'), { timeout: 15000 })
    await shotViewport(page, '07-labels-print')
  })

  await browser.close()
  fs.writeFileSync(
    path.join(OUT_DIR, 'manifest.json'),
    JSON.stringify({ capturedAt: new Date().toISOString(), baseUrl: BASE, pages: manifest }, null, 2),
    'utf8'
  )
  const failed = manifest.filter((item) => item.status === 'fail').length
  console.log(`\n完了: 成功 ${manifest.length - failed} / 失敗 ${failed} → ${OUT_DIR}`)
  if (failed) process.exitCode = 1
}

main().catch((error) => {
  console.error(error)
  process.exit(1)
})
