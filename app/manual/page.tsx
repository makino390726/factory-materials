import Link from 'next/link'
import fs from 'fs'
import path from 'path'

const MANUAL = 'factory-materials-manual.docx'

function manualExists(): boolean {
  try {
    return fs.existsSync(path.join(process.cwd(), 'public', 'manual', MANUAL))
  } catch {
    return false
  }
}

export default function ManualDownloadPage() {
  const hasDocx = manualExists()
  const downloadUrl = `/manual/${encodeURIComponent(MANUAL)}`

  return (
    <div className="min-h-screen bg-slate-950 px-6 py-10 text-slate-200">
      <div className="mx-auto max-w-2xl">
        <Link href="/" className="text-sm text-slate-400 hover:text-slate-200">
          ← メインメニュー
        </Link>
        <h1 className="mt-4 text-3xl font-bold text-cyan-300">取扱説明書のダウンロード</h1>
        <p className="mt-3 text-sm leading-7 text-slate-400">
          Factory Materials 在庫管理システムの画面と、印刷がある画面の印刷イメージです。Word（.docx）でダウンロードし、内容の確認・修正ができます。
        </p>

        <div className="mt-6 rounded-2xl border border-slate-700 bg-slate-900 p-6">
          <p className="text-lg font-bold text-white">Factory Materials 在庫管理システム 取扱説明書</p>
          <p className="mt-2 text-sm leading-6 text-slate-400">
            メインメニューから各機能までの画面イメージと、できることの説明。棚卸表、監査帳票、原価、製造計画、配分、生産スケジュール、生産額、パーツリスト、日報集計、ラベルの印刷イメージ付き。
          </p>
          {hasDocx ? (
            <>
              <a
                href={downloadUrl}
                download={MANUAL}
                className="mt-5 inline-block rounded-lg bg-cyan-600 px-5 py-3 text-sm font-bold text-white hover:bg-cyan-500"
              >
                Word 形式でダウンロード（.docx）
              </a>
              <p className="mt-3 text-xs text-slate-500">
                <a href={downloadUrl} className="text-cyan-300">
                  {MANUAL}
                </a>
              </p>
            </>
          ) : (
            <p className="mt-4 text-sm text-amber-200">
              ファイルがありません。プロジェクトで <code>node scripts/build-factory-manual.mjs</code> を実行してください。
            </p>
          )}
        </div>
      </div>
    </div>
  )
}
