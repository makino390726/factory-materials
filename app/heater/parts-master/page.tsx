'use client';

import { useState, useEffect, useMemo } from 'react';
import Link from 'next/link';
import { calcComponentIndirect } from '@/lib/fiscal-cost-method';
import { formatFiscalYearLabel, getCurrentFiscalYear } from '@/lib/fiscal-year';

interface PartsMaster {
  part_key: string;
  product_code: string | null;
  shelf_no: string | null;
  part_name: string;
  spec: string | null;
  cost_price: number;
  material_cost_total?: number;
  indirect_cost_total?: number;
}

interface Product {
  id: string;
  product_code: string;
  name: string;
}

interface CostLine {
  id: string;
  component_name: string;
  product_code: string;
  part_name: string;
  spec: string;
  quantity: string;
  unit_price: string;
  material_cost: string;
  labor_cost: string;
  indirect_cost: string;
  cost_type: string;
}

function toCostLine(row: Record<string, unknown>, index: number): CostLine {
  return {
    id: String(row.id || `line-${index}`),
    component_name: String(row.component_name || ''),
    product_code: String(row.product_code || ''),
    part_name: String(row.part_name || ''),
    spec: String(row.spec || ''),
    quantity: String(row.quantity ?? ''),
    unit_price: String(row.unit_price ?? ''),
    material_cost: String(row.material_cost ?? 0),
    labor_cost: String(row.labor_cost ?? 0),
    indirect_cost: String(row.indirect_cost ?? 0),
    cost_type: String(row.cost_type || '加'),
  };
}

function lineNumber(value: string) {
  const number = Number(value);
  return Number.isFinite(number) ? number : 0;
}

function normalizeSearch(value: string) {
  return value
    .trim()
    .toLowerCase()
    .replace(/[！-～]/g, (ch) => String.fromCharCode(ch.charCodeAt(0) - 0xfee0));
}

function partPayload(formData: PartsMaster, partKey: string) {
  return {
    part_key: partKey,
    part_name: formData.part_name.trim(),
    product_code: formData.product_code || null,
    shelf_no: formData.shelf_no || null,
    spec: formData.spec || null,
    cost_price: formData.cost_price,
  };
}

export default function PartsListPage() {
  const [parts, setParts] = useState<PartsMaster[]>([]);
  const [loading, setLoading] = useState(false);
  const [error, setError] = useState<string | null>(null);
  const [isRecalculating, setIsRecalculating] = useState(false);
  const [isEditing, setIsEditing] = useState(false);
  const [editingPartKey, setEditingPartKey] = useState<string | null>(null);
  const [partQuery, setPartQuery] = useState('');
  const [costLines, setCostLines] = useState<CostLine[]>([]);
  const [costLinesLoading, setCostLinesLoading] = useState(false);
  const [costSourceYear, setCostSourceYear] = useState<number | null>(null);
  const [costSaving, setCostSaving] = useState(false);
  const fiscalYear = getCurrentFiscalYear();
  const [formData, setFormData] = useState<PartsMaster>({
    part_key: '',
    product_code: '',
    shelf_no: '',
    part_name: '',
    spec: '',
    cost_price: 0,
  });
  const [allProducts, setAllProducts] = useState<Product[]>([]);
  const [showProductList, setShowProductList] = useState(false);
  const [productSearchQuery, setProductSearchQuery] = useState('');
  const [productPage, setProductPage] = useState(1);
  const productsPerPage = 10;

  useEffect(() => {
    fetchParts();
    fetchAllProducts();
  }, []);

  useEffect(() => {
    if (!editingPartKey) {
      setCostLines([]);
      setCostSourceYear(null);
      return;
    }
    let cancelled = false;
    const partKey = editingPartKey;
    setCostLinesLoading(true);
    setError(null);
    fetch(`/api/work-order-costs/items-by-part-key?part_key=${encodeURIComponent(partKey)}`)
      .then(async (res) => {
        const data = await res.json();
        if (!res.ok) throw new Error(data.error || '原価明細の読込に失敗しました');
        return data as { items?: Record<string, unknown>[]; source_fiscal_year?: number };
      })
      .then((data) => {
        if (cancelled) return;
        setCostLines((data.items || []).map(toCostLine));
        setCostSourceYear(Number(data.source_fiscal_year) || fiscalYear);
      })
      .catch((err) => {
        if (cancelled) return;
        setCostLines([]);
        setError(err instanceof Error ? err.message : '原価明細の読込に失敗しました');
      })
      .finally(() => {
        if (!cancelled) setCostLinesLoading(false);
      });
    return () => {
      cancelled = true;
    };
  }, [editingPartKey, fiscalYear]);

  const fetchAllProducts = async () => {
    try {
      const res = await fetch('/api/products');
      if (!res.ok) throw new Error('Failed to fetch products');
      const data = await res.json();
      setAllProducts(data || []);
    } catch (err) {
      console.error('Error fetching products:', err);
    }
  };

  const fetchParts = async () => {
    setLoading(true);
    setError(null);
    try {
      const res = await fetch('/api/heater/parts-master');
      if (!res.ok) throw new Error('Failed to fetch parts');
      const data = await res.json();
      setParts(data || []);
    } catch (err) {
      setError(err instanceof Error ? err.message : 'Unknown error');
    } finally {
      setLoading(false);
    }
  };

  const handleRecalculate = async () => {
    if (!confirm('全パーツの原価を再計算しますか？\n（明細合計→ヘッダ→パーツマスタ。工賃の不正表示も合わせて修正します）')) {
      return;
    }
    
    setIsRecalculating(true);
    setError(null);
    
    try {
      const res = await fetch('/api/heater/parts-master/recalculate', {
        method: 'POST',
      });
      
      if (!res.ok) {
        const errorData = await res.json();
        throw new Error(errorData.error || '再計算に失敗しました');
      }
      
      const result = await res.json();
      
      let message = `原価再計算が完了しました。\n対象: ${result.totalParts}件\nパーツ更新: ${result.updatedCount}件`;
      if (result.lineTotalUpdated != null) {
        message += `\n明細合計更新: ${result.lineTotalUpdated}件`;
      }
      if (result.headersUpdated != null) {
        message += `\nヘッダ更新: ${result.headersUpdated}件`;
      }
      
      if (result.skippedCount && result.skippedCount > 0) {
        message += `\n保持: ${result.skippedCount}件（L指令原価データなし）`;
      }
      
      alert(message);
      
      // 再読み込み
      await fetchParts();
    } catch (err) {
      const errorMsg = err instanceof Error ? err.message : '不明なエラー';
      setError(errorMsg);
      alert(`エラー: ${errorMsg}`);
    } finally {
      setIsRecalculating(false);
    }
  };

  const handleCreate = async (e: React.FormEvent) => {
    e.preventDefault();
    if (!formData.part_key.trim() || !formData.part_name.trim()) {
      setError('部品キーと品名は必須です');
      return;
    }
    try {
      const payload = partPayload(formData, formData.part_key.trim());
      const res = await fetch('/api/heater/parts-master', {
        method: 'POST',
        headers: { 'Content-Type': 'application/json' },
        body: JSON.stringify(payload),
      });
      if (!res.ok) {
        const errorData = await res.json();
        throw new Error(errorData.error || 'Failed to create part');
      }
      await fetchParts();
      resetForm();
    } catch (err) {
      const errorMsg = err instanceof Error ? err.message : 'Unknown error';
      setError(errorMsg);
      console.error('部品登録エラー:', errorMsg);
    }
  };

  const resetForm = () => {
    setFormData({
      part_key: '',
      product_code: '',
      shelf_no: '',
      part_name: '',
      spec: '',
      cost_price: 0,
    });
    setPartQuery('');
    setProductSearchQuery('');
    setEditingPartKey(null);
    setIsEditing(false);
  };

  const loadPartForEdit = (part: PartsMaster) => {
    setEditingPartKey(part.part_key);
    setFormData({
      ...part,
      product_code: part.product_code || '',
      shelf_no: part.shelf_no || '',
      spec: part.spec || '',
      cost_price: part.cost_price || 0,
    });
    setProductSearchQuery(part.product_code || '');
    setIsEditing(true);
  };

  const beginNewPart = () => {
    setEditingPartKey(null);
    setIsEditing(false);
    setFormData({
      part_key: '',
      product_code: '',
      shelf_no: '',
      part_name: '',
      spec: '',
      cost_price: 0,
    });
    setProductSearchQuery('');
  };

  const handlePartSelect = (value: string) => {
    if (value === '__new__') {
      beginNewPart();
      return;
    }
    const part = parts.find((item) => item.part_key === value);
    if (part) loadPartForEdit(part);
  };

  const handleUpdate = async (e: React.FormEvent, partKey = editingPartKey) => {
    e.preventDefault();
    if (!partKey) return;
    if (!formData.part_name.trim()) {
      setError('品名は必須です');
      return;
    }
    try {
      const payload = partPayload(formData, partKey);
      const res = await fetch('/api/heater/parts-master', {
        method: 'PUT',
        headers: { 'Content-Type': 'application/json' },
        body: JSON.stringify(payload),
      });
      if (!res.ok) {
        const errorData = await res.json().catch(() => ({}));
        throw new Error(errorData.error || '部品の更新に失敗しました');
      }
      await fetchParts();
      resetForm();
    } catch (err) {
      setError(err instanceof Error ? err.message : 'Unknown error');
    }
  };

  const handleSubmit = (e: React.FormEvent) => {
    const key = formData.part_key.trim();
    const existing = parts.find((part) => part.part_key === key);
    if (existing && editingPartKey !== key) {
      e.preventDefault();
      loadPartForEdit(existing);
      setError(null);
      return;
    }
    if (existing) return handleUpdate(e, key);
    return handleCreate(e);
  };


  // 商品選択
  const handleSelectProduct = (product: Product) => {
    setFormData({
      ...formData,
      product_code: product.product_code,
    });
    setShowProductList(false);
    setProductPage(1);
  };

  // フィルタリング済みの商品一覧
  const filteredProducts = allProducts.filter(
    (product) =>
      product.name.toLowerCase().includes(productSearchQuery.toLowerCase()) ||
      product.product_code.toLowerCase().includes(productSearchQuery.toLowerCase())
  );

  const totalPages = Math.ceil(filteredProducts.length / productsPerPage);
  const startIdx = (productPage - 1) * productsPerPage;
  const displayedProducts = filteredProducts.slice(
    startIdx,
    startIdx + productsPerPage
  );

  const filteredParts = useMemo(() => {
    const query = normalizeSearch(partQuery);
    const matched = query
      ? parts.filter(
          (part) =>
            normalizeSearch(part.part_key).includes(query) ||
            normalizeSearch(part.part_name || '').includes(query)
        )
      : parts;
    if (editingPartKey && !matched.some((part) => part.part_key === editingPartKey)) {
      const current = parts.find((part) => part.part_key === editingPartKey);
      return current ? [current, ...matched] : matched;
    }
    return matched;
  }, [parts, partQuery, editingPartKey]);

  const updateCostLine = (id: string, key: keyof CostLine, value: string) => {
    setCostLines((prev) =>
      prev.map((row) => {
        if (row.id !== id) return row;
        const updated = { ...row, [key]: value };
        const material = lineNumber(key === 'material_cost' ? value : updated.material_cost);
        const labor = lineNumber(key === 'labor_cost' ? value : updated.labor_cost);
        if (key === 'quantity' || key === 'unit_price') {
          const quantity = lineNumber(updated.quantity);
          const unitPrice = lineNumber(updated.unit_price);
          if (unitPrice > 0) {
            const nextMaterial = Math.round(quantity * unitPrice);
            return {
              ...updated,
              material_cost: String(nextMaterial),
              indirect_cost: String(calcComponentIndirect(nextMaterial, labor, updated.cost_type, fiscalYear)),
            };
          }
        }
        if (key === 'quantity' || key === 'unit_price' || key === 'material_cost' || key === 'labor_cost' || key === 'cost_type') {
          return {
            ...updated,
            indirect_cost: String(calcComponentIndirect(material, labor, updated.cost_type, fiscalYear)),
          };
        }
        return updated;
      })
    );
  };

  const addCostLine = () => {
    setCostLines((prev) => [
      ...prev,
      {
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
      },
    ]);
  };

  const saveCostLines = async () => {
    if (!editingPartKey) return;
    setCostSaving(true);
    setError(null);
    try {
      const res = await fetch('/api/work-order-costs/items-by-part-key', {
        method: 'PUT',
        headers: { 'Content-Type': 'application/json' },
        body: JSON.stringify({
          part_key: editingPartKey,
          part_name: formData.part_name,
          fiscal_year: fiscalYear,
          items: costLines,
        }),
      });
      const data = await res.json();
      if (!res.ok) throw new Error(data.error || '構成の保存に失敗しました');
      setCostLines((data.items || []).map(toCostLine));
      setCostSourceYear(fiscalYear);
      if (Number.isFinite(Number(data.cost_price))) {
        setFormData((prev) => ({ ...prev, cost_price: Number(data.cost_price) }));
      }
      await fetchParts();
    } catch (err) {
      setError(err instanceof Error ? err.message : '構成の保存に失敗しました');
    } finally {
      setCostSaving(false);
    }
  };

  const costLineTotal = (row: CostLine) =>
    lineNumber(row.material_cost) + lineNumber(row.labor_cost) + lineNumber(row.indirect_cost);

  const handleDelete = async (partKey: string) => {
    if (!confirm(`部品 ${partKey} を削除しますか？`)) return;
    try {
      const res = await fetch(`/api/heater/parts-master?part_key=${encodeURIComponent(partKey)}`, {
        method: 'DELETE',
      });
      if (!res.ok) throw new Error('Failed to delete part');
      if (editingPartKey === partKey) resetForm();
      await fetchParts();
    } catch (err) {
      setError(err instanceof Error ? err.message : 'Unknown error');
    }
  };

  return (
    <div className="min-h-screen bg-gradient-to-b from-slate-950 via-purple-950 to-slate-950 relative overflow-hidden p-8">
      {/* 背景の電子回路パターン */}
      <div className="absolute inset-0 opacity-10">
        <svg className="w-full h-full" viewBox="0 0 1200 800">
          <pattern id="circuit" x="0" y="0" width="200" height="200" patternUnits="userSpaceOnUse">
            <path d="M 0 50 L 50 50 L 50 0" stroke="currentColor" strokeWidth="2" fill="none" className="text-cyan-400" />
            <path d="M 150 150 L 100 150 L 100 200" stroke="currentColor" strokeWidth="2" fill="none" className="text-cyan-400" />
            <circle cx="50" cy="50" r="3" fill="currentColor" className="text-cyan-400" />
            <circle cx="100" cy="150" r="3" fill="currentColor" className="text-cyan-400" />
          </pattern>
          <rect width="1200" height="800" fill="url(#circuit)" />
        </svg>
      </div>

      <div className="relative z-10 max-w-6xl mx-auto">
        <div className="flex items-center justify-between mb-8">
          <h1 className="text-3xl font-bold text-transparent bg-clip-text bg-gradient-to-r from-amber-400 via-yellow-400 to-orange-400">パーツリスト</h1>
          <Link href="/">
            <button className="px-6 py-2 bg-gradient-to-r from-slate-700 to-slate-800 hover:from-slate-600 hover:to-slate-700 text-white font-medium rounded-lg transition-all duration-300 border border-slate-600 hover:border-slate-500">
              ← ホーム
            </button>
          </Link>
        </div>

        {error && (
          <div className="bg-red-50 border border-red-200 rounded-lg p-4 mb-6 text-red-700">
            {error}
          </div>
        )}

        {/* フォーム */}
        <div id="parts-form" className="bg-white rounded-lg shadow-sm border border-slate-200 p-6 mb-6">
          <h2 className="text-lg font-semibold text-slate-900 mb-1">
            {isEditing ? `部品を編集（${editingPartKey}）` : '新しい部品を追加'}
          </h2>
          <p className="text-sm text-slate-500 mb-4">
            ドロップダウンから既存の部品を選ぶと編集できます。新規登録を選ぶと、新しい部品キーを入力できます。
          </p>
          <form onSubmit={handleSubmit} className="space-y-4">
            <div className="grid grid-cols-1 md:grid-cols-2 gap-4">
              <div>
                <label className="block text-sm font-medium text-slate-700 mb-1" htmlFor="part-key-filter">
                  部品キー *
                </label>
                <input
                  id="part-key-filter"
                  type="text"
                  value={partQuery}
                  onChange={(e) => setPartQuery(e.target.value)}
                  placeholder="部品キーまたは品名で絞り込み"
                  autoComplete="off"
                  className="mb-2 w-full px-4 py-2 border border-slate-300 rounded-lg focus:outline-none focus:ring-2 focus:ring-blue-500"
                />
                <select
                  aria-label="部品キー"
                  value={isEditing && editingPartKey ? editingPartKey : '__new__'}
                  onChange={(e) => handlePartSelect(e.target.value)}
                  className="w-full px-4 py-2 border border-slate-300 rounded-lg bg-white focus:outline-none focus:ring-2 focus:ring-blue-500"
                >
                  <option value="__new__">新規登録</option>
                  {filteredParts.map((part) => (
                    <option key={part.part_key} value={part.part_key}>
                      {part.part_key}　{part.part_name}
                    </option>
                  ))}
                </select>
                {!isEditing && (
                  <input
                    type="text"
                    value={formData.part_key}
                    onChange={(e) => setFormData({ ...formData, part_key: e.target.value })}
                    placeholder="新しい部品キー"
                    autoComplete="off"
                    className="mt-2 w-full px-4 py-2 border border-slate-300 rounded-lg focus:outline-none focus:ring-2 focus:ring-blue-500"
                  />
                )}
                {partQuery.trim() && filteredParts.length === 0 && (
                  <p className="mt-1 text-xs text-slate-500">該当する部品がありません</p>
                )}
              </div>
              <div>
                <label className="block text-sm font-medium text-slate-700 mb-1">
                  商品コード
                </label>
                <div className="relative">
                  <input
                    type="text"
                    placeholder="商品名またはコードで検索..."
                    value={formData.product_code || ''}
                    onChange={(e) => {
                      const value = e.target.value;
                      setProductSearchQuery(value);
                      // 直接入力時は formData に反映
                      setFormData((prev) => ({
                        ...prev,
                        product_code: value || null,
                      }));
                      setProductPage(1);
                      setShowProductList(value.length > 0);
                    }}
                    onFocus={() => setShowProductList((formData.product_code || '').length > 0 || allProducts.length > 0)}
                    onBlur={() => setTimeout(() => setShowProductList(false), 200)}
                    autoComplete="off"
                    className="w-full px-4 py-2 border border-slate-300 rounded-lg focus:outline-none focus:ring-2 focus:ring-blue-500"
                  />
                  {showProductList && (
                    <div className="absolute top-full left-0 right-0 mt-1 border border-slate-300 rounded-lg bg-white shadow-lg z-50">
                      {filteredProducts.length === 0 ? (
                        <div className="px-4 py-3 text-sm text-slate-500">該当なし</div>
                      ) : (
                        <>
                          <div className="max-h-64 overflow-y-auto">
                            {displayedProducts.map((product) => (
                              <button
                                key={product.id}
                                type="button"
                                onClick={() => handleSelectProduct(product)}
                                className="w-full text-left px-4 py-3 hover:bg-blue-50 border-b border-slate-200 last:border-b-0 transition-colors"
                              >
                                <div className="font-medium text-slate-900">{product.name}</div>
                                <div className="text-xs text-slate-500">{product.product_code}</div>
                              </button>
                            ))}
                          </div>
                          {totalPages > 1 && (
                            <div className="flex items-center justify-between px-4 py-2 border-t border-slate-200 text-xs text-slate-600 bg-slate-50">
                              <span>
                                {filteredProducts.length} 件中 {startIdx + 1}-
                                {Math.min(startIdx + productsPerPage, filteredProducts.length)} 件
                              </span>
                              <div className="flex gap-2">
                                <button
                                  type="button"
                                  disabled={productPage <= 1}
                                  onClick={() => setProductPage(productPage - 1)}
                                  className="px-2 py-1 rounded border border-slate-300 disabled:opacity-40 hover:bg-slate-200"
                                >
                                  前へ
                                </button>
                                <span className="px-2 py-1">
                                  {productPage}/{totalPages}
                                </span>
                                <button
                                  type="button"
                                  disabled={productPage >= totalPages}
                                  onClick={() => setProductPage(productPage + 1)}
                                  className="px-2 py-1 rounded border border-slate-300 disabled:opacity-40 hover:bg-slate-200"
                                >
                                  次へ
                                </button>
                              </div>
                            </div>
                          )}
                        </>
                      )}
                    </div>
                  )}
                </div>
              </div>
            </div>
            <div className="grid grid-cols-1 md:grid-cols-2 gap-4">
              <div>
                <label className="block text-sm font-medium text-slate-700 mb-1">品名 *</label>
                <input
                  type="text"
                  value={formData.part_name}
                  onChange={(e) => setFormData({ ...formData, part_name: e.target.value })}
                  placeholder="例: 取り扱い説明書"
                  className="w-full px-4 py-2 border border-slate-300 rounded-lg focus:outline-none focus:ring-2 focus:ring-blue-500"
                />
              </div>
              <div>
                <label className="block text-sm font-medium text-slate-700 mb-1">棚番</label>
                <input
                  type="text"
                  value={formData.shelf_no || ''}
                  onChange={(e) => setFormData({ ...formData, shelf_no: e.target.value || null })}
                  placeholder="例: A-01"
                  className="w-full px-4 py-2 border border-slate-300 rounded-lg focus:outline-none focus:ring-2 focus:ring-blue-500"
                />
              </div>
            </div>
            <div>
              <label className="block text-sm font-medium text-slate-700 mb-1">規格</label>
              <textarea
                value={formData.spec || ''}
                onChange={(e) => setFormData({ ...formData, spec: e.target.value || null })}
                placeholder="例: 110K"
                rows={2}
                className="w-full px-4 py-2 border border-slate-300 rounded-lg focus:outline-none focus:ring-2 focus:ring-blue-500"
              />
            </div>
            <div>
              <label className="block text-sm font-medium text-slate-700 mb-1">原価</label>
              <input
                type="number"
                step="0.01"
                value={formData.cost_price}
                onChange={(e) => setFormData({ ...formData, cost_price: parseFloat(e.target.value) || 0 })}
                placeholder="例: 1000.00"
                className="w-full px-4 py-2 border border-slate-300 rounded-lg focus:outline-none focus:ring-2 focus:ring-blue-500"
              />
            </div>
            <div className="flex gap-2 pt-2">
              <button
                type="submit"
                className="px-6 py-2 bg-blue-600 hover:bg-blue-700 text-white font-medium rounded-lg transition-colors"
              >
                {isEditing ? '更新' : '追加'}
              </button>
              {isEditing && (
                <button
                  type="button"
                  onClick={resetForm}
                  className="px-6 py-2 bg-slate-300 hover:bg-slate-400 text-slate-900 font-medium rounded-lg transition-colors"
                >
                  キャンセル
                </button>
              )}
            </div>
          </form>
        </div>

        {editingPartKey && (
          <div className="bg-white rounded-lg shadow-sm border border-slate-200 p-6 mb-6 print:hidden">
            <div className="flex flex-wrap items-center justify-between gap-3 mb-3">
              <div>
                <h2 className="text-lg font-semibold text-slate-900">原価計算欄（{editingPartKey}）</h2>
                <p className="text-sm text-slate-500">
                  {costSourceYear && costSourceYear !== fiscalYear
                    ? `${formatFiscalYearLabel(costSourceYear)}の構成を表示しています。保存すると${formatFiscalYearLabel(fiscalYear)}として残ります。`
                    : `${formatFiscalYearLabel(fiscalYear)}の構成部品です。行を直して保存すると、この部品の原価明細が更新されます。`}
                </p>
              </div>
              <div className="flex gap-2">
                <button
                  type="button"
                  onClick={addCostLine}
                  className="px-4 py-2 bg-slate-700 hover:bg-slate-600 text-white text-sm font-medium rounded-lg"
                >
                  行を追加
                </button>
                <button
                  type="button"
                  onClick={saveCostLines}
                  disabled={costSaving || costLinesLoading}
                  className="px-4 py-2 bg-blue-600 hover:bg-blue-700 disabled:bg-blue-300 text-white text-sm font-medium rounded-lg"
                >
                  {costSaving ? '保存中...' : '構成を保存'}
                </button>
              </div>
            </div>
            {costLinesLoading ? (
              <p className="text-sm text-slate-500">明細を読み込み中...</p>
            ) : costLines.length === 0 ? (
              <p className="text-sm text-slate-500">この部品の原価明細はありません。行を追加して構成を登録できます。</p>
            ) : (
              <div className="overflow-x-auto">
                <table className="w-full text-sm">
                  <thead className="bg-slate-50 border-b border-slate-200">
                    <tr>
                      {['構成部品名', '商品コード', '部品名', '規格', '数量', '単価', '材料費', '工賃', '間接費', '合計', ''].map((label) => (
                        <th key={label || 'action'} className="px-2 py-2 text-left font-semibold text-slate-900 whitespace-nowrap">
                          {label}
                        </th>
                      ))}
                    </tr>
                  </thead>
                  <tbody className="divide-y divide-slate-200">
                    {costLines.map((row) => (
                      <tr key={row.id}>
                        <td className="px-2 py-2">
                          <input value={row.component_name} onChange={(e) => updateCostLine(row.id, 'component_name', e.target.value)} className="w-36 px-2 py-1 border border-slate-300 rounded" />
                        </td>
                        <td className="px-2 py-2">
                          <input value={row.product_code} onChange={(e) => updateCostLine(row.id, 'product_code', e.target.value)} className="w-28 px-2 py-1 border border-slate-300 rounded" />
                        </td>
                        <td className="px-2 py-2">
                          <input value={row.part_name} onChange={(e) => updateCostLine(row.id, 'part_name', e.target.value)} className="w-40 px-2 py-1 border border-slate-300 rounded" />
                        </td>
                        <td className="px-2 py-2">
                          <input value={row.spec} onChange={(e) => updateCostLine(row.id, 'spec', e.target.value)} className="w-24 px-2 py-1 border border-slate-300 rounded" />
                        </td>
                        <td className="px-2 py-2">
                          <input type="number" value={row.quantity} onChange={(e) => updateCostLine(row.id, 'quantity', e.target.value)} className="w-20 px-2 py-1 border border-slate-300 rounded text-right" />
                        </td>
                        <td className="px-2 py-2">
                          <input type="number" value={row.unit_price} onChange={(e) => updateCostLine(row.id, 'unit_price', e.target.value)} className="w-24 px-2 py-1 border border-slate-300 rounded text-right" />
                        </td>
                        <td className="px-2 py-2">
                          <input type="number" value={row.material_cost} onChange={(e) => updateCostLine(row.id, 'material_cost', e.target.value)} className="w-24 px-2 py-1 border border-slate-300 rounded text-right" />
                        </td>
                        <td className="px-2 py-2">
                          <input type="number" value={row.labor_cost} onChange={(e) => updateCostLine(row.id, 'labor_cost', e.target.value)} className="w-24 px-2 py-1 border border-slate-300 rounded text-right" />
                        </td>
                        <td className="px-2 py-2 text-right text-slate-700 whitespace-nowrap">¥{lineNumber(row.indirect_cost).toLocaleString()}</td>
                        <td className="px-2 py-2 text-right font-medium text-slate-900 whitespace-nowrap">¥{costLineTotal(row).toLocaleString()}</td>
                        <td className="px-2 py-2">
                          <button
                            type="button"
                            onClick={() => setCostLines((prev) => prev.filter((item) => item.id !== row.id))}
                            className="px-2 py-1 text-xs text-rose-700 border border-rose-300 rounded hover:bg-rose-50"
                          >
                            削除
                          </button>
                        </td>
                      </tr>
                    ))}
                  </tbody>
                </table>
              </div>
            )}
          </div>
        )}

        {/* テーブル */}
        <div className="bg-white rounded-lg shadow-sm border border-slate-200 overflow-hidden">
          <div className="flex justify-between items-center px-6 py-3 border-b border-slate-200 bg-slate-50">
            <h2 className="text-lg font-semibold text-slate-900">パーツ一覧</h2>
            <div className="flex gap-2">
              <button
                onClick={handleRecalculate}
                disabled={isRecalculating || loading}
                className="px-4 py-2 bg-purple-600 hover:bg-purple-700 disabled:bg-purple-300 text-white font-medium rounded-lg transition-colors text-sm print:hidden"
              >
                {isRecalculating ? '再計算中...' : '原価再計算'}
              </button>
              <button
                onClick={() => window.print()}
                className="px-4 py-2 bg-green-600 hover:bg-green-700 text-white font-medium rounded-lg transition-colors text-sm print:hidden"
              >
                印刷
              </button>
            </div>
          </div>
          {loading ? (
            <div className="p-12 text-center text-slate-500">
              <div className="inline-block animate-spin rounded-full h-8 w-8 border-b-2 border-slate-900 mb-3"></div>
              <p>読み込み中...</p>
            </div>
          ) : parts.length === 0 ? (
            <div className="p-12 text-center text-slate-500">
              <p className="text-lg font-medium">部品がまだ登録されていません</p>
            </div>
          ) : (
            <div className="overflow-x-auto">
              <table className="w-full text-sm print:text-xs">
                <thead className="bg-slate-50 border-b border-slate-200 print:bg-gray-100">
                  <tr>
                    <th className="px-6 py-3 text-left font-semibold text-slate-900 print:px-2 print:py-2">部品キー</th>
                    <th className="px-6 py-3 text-left font-semibold text-slate-900 print:px-2 print:py-2">品名</th>
                    <th className="px-6 py-3 text-right font-semibold text-slate-900 print:px-2 print:py-2">材料費（集計）</th>
                    <th className="px-6 py-3 text-right font-semibold text-slate-900 print:px-2 print:py-2">間接費（集計）</th>
                    <th className="px-6 py-3 text-right font-semibold text-slate-900 print:px-2 print:py-2">原価（合計）</th>
                    <th className="px-6 py-3 text-right font-semibold text-slate-900 print:hidden">操作</th>
                  </tr>
                </thead>
                <tbody className="divide-y divide-slate-200">
                  {parts.map((part) => (
                    <tr
                      key={part.part_key}
                      className={`hover:bg-slate-50 print:hover:bg-white ${
                        editingPartKey === part.part_key ? 'bg-amber-50' : ''
                      }`}
                    >
                      <td className="px-6 py-3 text-xs font-medium text-slate-900 print:px-2 print:py-2">{part.part_key}</td>
                      <td className="px-6 py-3 text-slate-900 print:px-2 print:py-2">{part.part_name}</td>
                      <td className="px-6 py-3 text-right text-slate-900 print:px-2 print:py-2">¥{(part.material_cost_total || 0).toLocaleString()}</td>
                      <td className="px-6 py-3 text-right text-slate-900 print:px-2 print:py-2">¥{(part.indirect_cost_total || 0).toLocaleString()}</td>
                      <td className="px-6 py-3 text-right font-medium text-slate-900 print:px-2 print:py-2">¥{part.cost_price?.toLocaleString() || 0}</td>
                      <td className="space-x-2 px-6 py-3 text-right print:hidden">
                        <button
                          onClick={() => {
                            loadPartForEdit(part);
                            document.getElementById('parts-form')?.scrollIntoView({ behavior: 'smooth', block: 'start' });
                          }}
                          className="rounded border border-cyan-400/50 bg-cyan-700 px-3 py-1 text-xs font-medium text-white transition-colors hover:bg-cyan-600"
                        >
                          編集
                        </button>
                        <button
                          onClick={() => handleDelete(part.part_key)}
                          className="rounded border border-rose-400/50 bg-rose-700 px-3 py-1 text-xs font-medium text-white transition-colors hover:bg-rose-600"
                        >
                          削除
                        </button>
                      </td>
                    </tr>
                  ))}
                </tbody>
              </table>
            </div>
          )}
        </div>
      </div>
    </div>
  );
}
