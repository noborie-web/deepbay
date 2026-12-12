'use client'

import { useState, useRef, useEffect } from 'react'
import { Copy, Pencil, MoreHorizontal } from 'lucide-react'
import Badge from '@/components/ui/Badge'
import SellerBadge from '@/components/extraction/SellerBadge'
import ExclusionSummaryModal from './ExclusionSummaryModal'
import ListForSellerModal from './ListForSellerModal'
import type { Extraction } from '@/types/database'

interface Props {
  extraction: Extraction
  // ユーザー要望(2026-10-15): 商品ページからの補完が残っているかを、抽出結果を
  // 開かなくても一覧で分かるようにする。集計できなかった抽出では undefined。
  enrichPending?: { pending: number; total: number }
  onViewResult: (id: string) => void
  onDelete?: (id: string) => void
  onEdit?: (id: string) => void
  onList?: (id: string) => void
}

export default function ExtractionRow({ extraction, enrichPending, onViewResult, onDelete, onEdit, onList }: Props) {
  const isManual = !extraction.is_bulk
  const [menuOpen, setMenuOpen] = useState(false)
  const [exclusionSummaryOpen, setExclusionSummaryOpen] = useState(false)
  const [listForSellerOpen, setListForSellerOpen] = useState(false)
  const menuRef = useRef<HTMLDivElement>(null)

  // メモ欄インライン編集
  const [memo, setMemo] = useState(extraction.memo ?? '')
  const [editingMemo, setEditingMemo] = useState(false)
  const [memoDraft, setMemoDraft] = useState(memo)
  const [savingMemo, setSavingMemo] = useState(false)
  const memoInputRef = useRef<HTMLInputElement>(null)

  // 抽出リスト名のインライン編集。以前は鉛筆アイコンだけで保存先が無かった
  const [name, setName] = useState(extraction.name ?? '')
  const [editingName, setEditingName] = useState(false)
  const [nameDraft, setNameDraft] = useState(name)
  const [savingName, setSavingName] = useState(false)
  const nameInputRef = useRef<HTMLInputElement>(null)

  useEffect(() => {
    if (editingMemo) memoInputRef.current?.focus()
  }, [editingMemo])

  useEffect(() => {
    if (editingName) nameInputRef.current?.focus()
  }, [editingName])

  function startEditingMemo() {
    setMemoDraft(memo)
    setEditingMemo(true)
  }

  async function saveMemo() {
    const next = memoDraft.trim()
    setEditingMemo(false)
    if (next === memo) return
    setSavingMemo(true)
    const prev = memo
    setMemo(next)
    try {
      const res = await fetch(`/api/extractions/${extraction.id}`, {
        method: 'PATCH',
        headers: { 'Content-Type': 'application/json' },
        body: JSON.stringify({ memo: next }),
      })
      if (!res.ok) throw new Error()
    } catch {
      setMemo(prev)
      alert('メモの保存に失敗しました')
    } finally {
      setSavingMemo(false)
    }
  }

  function startEditingName() {
    setNameDraft(name)
    setEditingName(true)
  }

  async function saveName() {
    const next = nameDraft.trim()
    setEditingName(false)
    if (next === name) return
    setSavingName(true)
    const prev = name
    setName(next)
    try {
      const res = await fetch(`/api/extractions/${extraction.id}`, {
        method: 'PATCH',
        headers: { 'Content-Type': 'application/json' },
        body: JSON.stringify({ name: next }),
      })
      if (!res.ok) throw new Error()
    } catch {
      setName(prev)
      alert('抽出リスト名の保存に失敗しました')
    } finally {
      setSavingName(false)
    }
  }

  useEffect(() => {
    function handleClickOutside(e: MouseEvent) {
      if (menuRef.current && !menuRef.current.contains(e.target as Node)) {
        setMenuOpen(false)
      }
    }
    if (menuOpen) document.addEventListener('mousedown', handleClickOutside)
    return () => document.removeEventListener('mousedown', handleClickOutside)
  }, [menuOpen])

  const [idCopied, setIdCopied] = useState(false)
  // クリップボードAPIが使えない環境(アプリ内ブラウザ等)でもコピーできるよう、
  // 失敗したら選択+execCommandに切り替える。コピーできたことを表示で知らせる
  async function copyId() {
    let ok = false
    try {
      await navigator.clipboard.writeText(extraction.id)
      ok = true
    } catch {
      const ta = document.createElement('textarea')
      ta.value = extraction.id
      ta.style.position = 'fixed'
      ta.style.opacity = '0'
      document.body.appendChild(ta)
      ta.select()
      try { ok = document.execCommand('copy') } catch { ok = false }
      document.body.removeChild(ta)
    }
    if (ok) {
      setIdCopied(true)
      setTimeout(() => setIdCopied(false), 1500)
    }
  }

  function copyInquiryInfo() {
    const text = `抽出ID: ${extraction.id}\nサイト: ${extraction.source_site}\nURL: ${extraction.source_url}`
    navigator.clipboard.writeText(text)
    setMenuOpen(false)
  }

  async function handleDelete() {
    // 本番で発生した事故の再発防止: 出品済みの商品は削除されず抽出から
    // 切り離されるだけ(在庫管理は維持)。強制削除の確認は廃止。
    if (!confirm('この抽出を削除しますか？\n未出品の商品データは削除されます。出品済み(eBay出品中)の商品は削除されず、在庫管理に残ります。')) return
    setMenuOpen(false)
    const res = await fetch(`/api/extractions/${extraction.id}`, { method: 'DELETE' })
    if (res.ok) {
      onDelete?.(extraction.id)
    } else {
      const json = await res.json().catch(() => ({}))
      alert(`削除に失敗しました: ${json.error ?? res.status}`)
    }
  }

  // ユーザー要望(2026-11-07): 別セラー向けに変換した抽出を一覧で見分けたい。
  //
  // 変換(ListForSellerModal)で作る抽出は、元の名前に「（出品先セラー）」を
  // 付けている。それを手がかりに背景色を変える。名前を編集すると色は消えるが、
  // 抽出に印を持たせる列はまだ無い。
  const sellerLabel = extraction.seller_account
    ? (extraction.seller_account.display_name?.trim() || extraction.seller_account.seller_id)
    : null
  const isConvertedForSeller = Boolean(sellerLabel && name.endsWith(`（${sellerLabel}）`))

  return (
    <div className={`grid grid-cols-[160px_1fr_1fr_180px_140px_1fr] gap-4 items-center px-4 py-3 border-b last:border-0 text-sm ${
      isConvertedForSeller ? 'bg-violet-50 hover:bg-violet-100' : 'hover:bg-gray-50'
    }`}>
      {/* 種別 */}
      <div className="space-y-1">
        <Badge variant="default">
          {isManual ? '手動' : '自動'}/一括/通常
        </Badge>
        {/* 「出力済み」と同じく、いつ保存したかを hover で分かるようにする */}
        {extraction.edited_at && (
          <div title={`保存: ${new Date(extraction.edited_at).toLocaleString('ja-JP')}`}>
            <Badge variant="success">編集済み</Badge>
          </div>
        )}
        {/* ユーザー要望: 出品CSVを出力したら「出力済み」を編集済みの下に表示 */}
        {extraction.csv_exported_at && (
          <div title={`出力: ${new Date(extraction.csv_exported_at).toLocaleString('ja-JP')}`}>
            <Badge variant="default">出力済み</Badge>
          </div>
        )}
      </div>

      {/* 抽出ID・セラー・カテゴリ */}
      <div className="space-y-0.5 text-xs text-gray-600">
        <div className="flex items-center gap-1">
          <span className="text-gray-400">抽出ID:</span>
          <span className="font-mono cursor-pointer select-all" title={`${extraction.id}(クリックでコピー)`} onClick={copyId}>
            {extraction.id.slice(0, 10)}...
          </span>
          <button onClick={copyId} title="抽出IDをコピー" className="hover:text-gray-900 transition-colors">
            <Copy size={11} />
          </button>
          {idCopied && <span className="text-green-600">コピーしました</span>}
        </div>
        {/* ユーザー要望(2026-09-26): 出品アカウントを2つ使い分けるので、どの
            セラー・どのサイト向けの抽出かを一覧で見分けられるようにする */}
        <div className="flex items-center gap-1 py-0.5">
          {extraction.seller_account
            ? <SellerBadge seller={extraction.seller_account} />
            : <span className="text-gray-400">セラー未設定</span>}
        </div>
        <div><span className="text-gray-400">出品カテゴリNo.</span> {extraction.category?.ebay_category_id ?? '—'}</div>
      </div>

      {/* 抽出サイト・メモ */}
      <div className="space-y-0.5 text-xs text-gray-600">
        <div>
          <span className="text-gray-400">一括編集設定: </span>
          {extraction.bulk_edit_setting?.name ?? '1'}...
        </div>
        <div>
          <span className="text-gray-400">抽出サイト: </span>
          <a href={extraction.source_url} target="_blank" rel="noopener noreferrer"
            className="text-blue-500 hover:underline truncate max-w-[140px] inline-block align-bottom">
            {new URL(extraction.source_url).hostname}
          </a>
        </div>
        <div className="flex items-center gap-1">
          <span className="text-gray-400">抽出リスト名:</span>
          {editingName ? (
            <input
              ref={nameInputRef}
              value={nameDraft}
              onChange={(e) => setNameDraft(e.target.value)}
              onBlur={saveName}
              onKeyDown={(e) => {
                if (e.key === 'Enter') { e.preventDefault(); saveName() }
                if (e.key === 'Escape') { e.preventDefault(); setEditingName(false) }
              }}
              className="border rounded px-1 py-0.5 text-xs w-28 focus:outline-none focus:ring-1 focus:ring-blue-300"
            />
          ) : (
            <>
              {name && <span className="truncate max-w-[110px]" title={name}>{name}</span>}
              <button
                aria-label="抽出リスト名を編集"
                onClick={startEditingName}
                disabled={savingName}
                className="hover:text-gray-900 disabled:opacity-50"
              >
                <Pencil size={11} />
              </button>
            </>
          )}
        </div>
        <div className="flex items-center gap-1">
          <span className="text-gray-400">メモ:</span>
          {editingMemo ? (
            <input
              ref={memoInputRef}
              value={memoDraft}
              onChange={(e) => setMemoDraft(e.target.value)}
              onBlur={saveMemo}
              onKeyDown={(e) => {
                if (e.key === 'Enter') { e.preventDefault(); saveMemo() }
                if (e.key === 'Escape') { e.preventDefault(); setEditingMemo(false) }
              }}
              className="border rounded px-1 py-0.5 text-xs w-24 focus:outline-none focus:ring-1 focus:ring-blue-300"
            />
          ) : (
            <>
              {memo && <span className="line-clamp-2 max-w-[220px] break-words" title={memo}>{memo}</span>}
              <button
                aria-label="メモを編集"
                onClick={startEditingMemo}
                disabled={savingMemo}
                className="hover:text-gray-900 disabled:opacity-50"
              >
                <Pencil size={11} />
              </button>
            </>
          )}
        </div>
      </div>

      {/* 日時 */}
      <div className="space-y-0.5 text-xs text-gray-600">
        <div>
          <span className="text-gray-400">抽出: </span>
          {extraction.extracted_at
            ? new Date(extraction.extracted_at).toLocaleDateString('ja-JP')
            : new Date(extraction.created_at).toLocaleDateString('ja-JP')}
        </div>
        <div><span className="text-gray-400">編集: </span></div>
        <div><span className="text-gray-400">出品: </span></div>
      </div>

      {/* 進捗バー / エラーメッセージ */}
      <div className="space-y-1">
        <div className="flex items-center gap-2">
          {extraction.status === 'failed' && extraction.error_message ? (
            <span className="text-xs text-red-500 line-clamp-2" title={extraction.error_message}>
              {extraction.error_message}
            </span>
          ) : (
            <>
              <div className="flex-1 bg-gray-200 rounded-full h-2">
                <div
                  className="bg-blue-500 h-2 rounded-full transition-all"
                  style={{ width: `${extraction.progress}%` }}
                />
              </div>
              <span className="text-xs text-gray-500 w-8">{extraction.progress}%</span>
            </>
          )}
        </div>
        {/* 商品ページからの補完の進み具合。抽出結果を開かなくても分かるようにする
            (補完は抽出結果のページを開いているあいだに進む)。
            行を増やすと操作ボタンが次の行に押し出されて縦書きになるため、
            進捗セルの中に収める。 */}
        {enrichPending && enrichPending.total > 0 && extraction.status === 'completed' && (
          enrichPending.pending > 0 ? (
            <button
              onClick={() => onViewResult(extraction.id)}
              className="block text-left text-[11px] leading-tight text-amber-700 hover:underline"
              title={`説明文・画像の補完が ${enrichPending.pending.toLocaleString()} 件残っています（${(enrichPending.total - enrichPending.pending).toLocaleString()}/${enrichPending.total.toLocaleString()} 補完済み）。抽出結果のページを開くと続きから再開します。`}
            >
              補完待ち {enrichPending.pending.toLocaleString()}件
              <span className="text-amber-600/70">
                {' '}({(enrichPending.total - enrichPending.pending).toLocaleString()}/{enrichPending.total.toLocaleString()})
              </span>
            </button>
          ) : (
            <span
              className="block text-[11px] leading-tight text-gray-400"
              title={`説明文・画像の補完は完了しています（${enrichPending.total.toLocaleString()} 件）`}
            >
              補完済み {enrichPending.total.toLocaleString()}件
            </span>
          )
        )}
      </div>

      {/* アクション */}
      <div className="flex items-center gap-2 justify-end">
        <button
          onClick={() => onEdit?.(extraction.id)}
          disabled={extraction.status !== 'completed'}
          className={`border rounded px-2.5 py-1 text-xs transition-colors ${
            extraction.status === 'completed'
              ? 'border-gray-400 text-gray-700 hover:bg-gray-50'
              : 'text-gray-400 cursor-not-allowed'
          }`}
        >
          商品編集
        </button>
        <button
          onClick={() => onList?.(extraction.id)}
          disabled={extraction.status !== 'completed'}
          className={`border rounded px-2.5 py-1 text-xs transition-colors ${
            extraction.status === 'completed'
              ? 'border-gray-400 text-gray-700 hover:bg-gray-50'
              : 'text-gray-400 cursor-not-allowed'
          }`}
        >
          出品
        </button>
        <button
          onClick={() => onViewResult(extraction.id)}
          className="border border-blue-300 text-blue-600 rounded px-2.5 py-1 text-xs hover:bg-blue-50 transition-colors"
        >
          抽出結果確認
        </button>

        {/* ドロップダウンメニュー */}
        <div className="relative" ref={menuRef}>
          <button
            aria-label="その他の操作"
            onClick={() => setMenuOpen((v) => !v)}
            className="w-8 h-8 flex items-center justify-center rounded-full bg-gray-100 hover:bg-gray-200 transition-colors text-gray-500"
          >
            <MoreHorizontal size={16} />
          </button>

          {menuOpen && (
            <div className="absolute right-0 bottom-9 z-50 w-44 bg-white border border-gray-200 rounded-lg shadow-lg py-1">
              <button
                onClick={() => { onViewResult(extraction.id); setMenuOpen(false) }}
                className="w-full text-left px-4 py-2.5 text-sm hover:bg-gray-50 transition-colors"
              >
                抽出結果確認
              </button>
              <button
                onClick={() => { setExclusionSummaryOpen(true); setMenuOpen(false) }}
                disabled={!extraction.exclusion_summary}
                className={`w-full text-left px-4 py-2.5 text-sm transition-colors ${
                  extraction.exclusion_summary ? 'hover:bg-gray-50' : 'text-gray-400 cursor-not-allowed'
                }`}
              >
                除外詳細
              </button>
              <button
                onClick={() => { setListForSellerOpen(true); setMenuOpen(false) }}
                className="w-full text-left px-4 py-2.5 text-sm hover:bg-gray-50 transition-colors"
              >
                別セラーへ出品用に変換
              </button>
              <button
                disabled
                className="w-full text-left px-4 py-2.5 text-sm text-gray-400 cursor-not-allowed"
              >
                出品結果確認
              </button>
              <button
                disabled
                className="w-full text-left px-4 py-2.5 text-sm text-gray-400 cursor-not-allowed"
              >
                担当者解除
              </button>
              <hr className="my-1 border-gray-100" />
              <button
                onClick={handleDelete}
                className="w-full text-left px-4 py-2.5 text-sm text-red-600 hover:bg-red-50 transition-colors"
              >
                削除
              </button>
              <hr className="my-1 border-gray-100" />
              <button
                onClick={copyInquiryInfo}
                className="w-full text-left px-4 py-2.5 text-sm hover:bg-gray-50 transition-colors"
              >
                問い合わせ情報コピー
              </button>
            </div>
          )}
        </div>
      </div>

      {exclusionSummaryOpen && extraction.exclusion_summary && (
        <ExclusionSummaryModal
          summary={extraction.exclusion_summary}
          onClose={() => setExclusionSummaryOpen(false)}
        />
      )}

      {listForSellerOpen && (
        <ListForSellerModal
          extractionId={extraction.id}
          extractionName={extraction.name}
          currentSellerAccountId={extraction.seller_account_id ?? null}
          onClose={() => setListForSellerOpen(false)}
        />
      )}
    </div>
  )
}
