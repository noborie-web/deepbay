// ユーザー要望(2026-12-09): 抽出リストの「メモ」に、メルカリの検索条件を
// 自動で入れたい。リスト名はカテゴリ名(例: ソフト)になることがあり、
// 「メガドライブ ソフト・5,000〜50,000円・送料込み」のような絞り込みが
// 後から分からなくなるため。
//
// 条件は検索URLにそのまま入っているので、URLから読み取る。
// メモが空のときだけ入れる(手で書いたメモは上書きしない)。
// URLのUUIDパラメータ(出品形式・出品者の種類など)は、カテゴリごとに
// 意味が変わり名前を引けないので入れない。

const MAX_MEMO_LENGTH = 120

// メルカリの検索URLの item_condition_id と、画面の「商品の状態」
const CONDITION_LABELS: Record<number, string> = {
  1: '新品、未使用',
  2: '未使用に近い',
  3: '目立った傷や汚れなし',
  4: 'やや傷や汚れあり',
  5: '傷や汚れあり',
  6: '全体的に状態が悪い',
}

const SHIPPING_PAYER_LABELS: Record<number, string> = {
  1: '送料込み(出品者負担)',
  2: '着払い(購入者負担)',
}

const STATUS_LABELS: Record<string, string> = {
  on_sale: '販売中',
  sold_out: '売り切れ',
  trading: '取引中',
}

export function buildExtractionMemo(url: string, categoryLabel?: string | null): string | null {
  if (!/^https?:\/\//i.test(url)) return null
  let parsed: URL
  try {
    parsed = new URL(url)
  } catch {
    return null
  }
  if (/(^|\.)mercari\.com$/i.test(parsed.hostname)) return buildMercariMemo(parsed.searchParams, categoryLabel)
  if (/(^|\.)auctions\.yahoo\.co\.jp$/i.test(parsed.hostname)) return buildYahooAuctionMemo(parsed.searchParams, categoryLabel)
  if (/(^|\.)paypayfleamarket\.yahoo\.co\.jp$/i.test(parsed.hostname)) return buildYahooFleaMemo(parsed, categoryLabel)
  return null
}

// ヤフオク: p/va=キーワード、ve=除外、min/max=価格、istatus=1:未使用 2:中古
function buildYahooAuctionMemo(params: URLSearchParams, categoryLabel?: string | null): string | null {
  const parts: string[] = []
  if (categoryLabel) parts.push(categoryLabel)
  const keyword = clean(params.get('p') ?? params.get('va'))
  if (keyword) parts.push(keyword)
  const exclude = clean(params.get('ve'))
  if (exclude) parts.push(`-${exclude}`)
  const price = priceLabel(params.get('min'), params.get('max'))
  if (price) parts.push(price)
  const states = params
    .getAll('istatus')
    .flatMap((value) => value.split(','))
    .map((value) => ({ '1': '未使用', '2': '中古' })[value.trim()])
    .filter((name): name is string => Boolean(name))
  if (states.length > 0) parts.push(Array.from(new Set(states)).join('・'))
  return finish(parts)
}

// Yahoo!フリマ: キーワードはパス(/search/キーワード)、minPrice/maxPrice、
// conditions=NEW,USED10,... 、sold=1 で売り切れ
const FLEA_CONDITION_LABELS: Record<string, string> = {
  NEW: '新品、未使用',
  USED10: '未使用に近い',
  USED20: '目立った傷や汚れなし',
  USED40: 'やや傷や汚れあり',
  USED60: '傷や汚れあり',
  USED80: '全体的に状態が悪い',
}

function buildYahooFleaMemo(parsed: URL, categoryLabel?: string | null): string | null {
  const params = parsed.searchParams
  const parts: string[] = []
  if (categoryLabel) parts.push(categoryLabel)
  let keyword = ''
  const match = parsed.pathname.match(/^\/search\/([^/]+)/)
  if (match) {
    try {
      keyword = clean(decodeURIComponent(match[1]))
    } catch {
      keyword = ''
    }
  }
  if (keyword) parts.push(keyword)
  const price = priceLabel(params.get('minPrice'), params.get('maxPrice'))
  if (price) parts.push(price)
  const conditions = (params.get('conditions') ?? '')
    .split(',')
    .map((value) => FLEA_CONDITION_LABELS[value.trim()])
    .filter((name): name is string => Boolean(name))
  if (conditions.length > 0) parts.push(Array.from(new Set(conditions)).join('・'))
  if (params.get('sold') === '1') parts.push('売り切れ')
  return finish(parts)
}

function finish(parts: string[]): string | null {
  if (parts.length === 0) return null
  const memo = parts.join(' / ')
  return memo.length > MAX_MEMO_LENGTH ? `${memo.slice(0, MAX_MEMO_LENGTH - 1)}…` : memo
}

function buildMercariMemo(params: URLSearchParams, categoryLabel?: string | null): string | null {
  const parts: string[] = []
  // 同じ条件でカテゴリだけ違うリストを見分けられるよう、先頭に置く
  if (categoryLabel) parts.push(categoryLabel)

  const keyword = clean(params.get('keyword'))
  if (keyword) parts.push(keyword)

  const exclude = clean(params.get('exclude_keyword'))
  if (exclude) {
    // 「まとめ売り セット」→「-まとめ売り -セット」ではなく、画面の表記どおり
    // 「-まとめ売り セット」にする(メルカリの除外キーワード欄は空白区切り)。
    parts.push(`-${exclude}`)
  }

  const price = priceLabel(params.get('price_min'), params.get('price_max'))
  if (price) parts.push(price)

  const conditions = labelsFor(params, 'item_condition_id', CONDITION_LABELS)
  if (conditions) parts.push(conditions)

  const payers = labelsFor(params, 'shipping_payer_id', SHIPPING_PAYER_LABELS)
  if (payers) parts.push(payers)

  // 販売状況は既定(販売中のみ)のときは入れない。
  const statuses = params
    .getAll('status')
    .flatMap((value) => value.split(','))
    .map((value) => value.trim())
    .filter((value) => value in STATUS_LABELS && value !== 'on_sale')
  if (statuses.length > 0) {
    parts.push(Array.from(new Set(statuses)).map((value) => STATUS_LABELS[value]).join('・'))
  }

  return finish(parts)
}

function clean(value: string | null): string {
  return (value ?? '').replace(/\+/g, ' ').replace(/\s+/g, ' ').trim()
}

function priceLabel(min: string | null, max: string | null): string | null {
  const low = toYen(min)
  const high = toYen(max)
  if (low === null && high === null) return null
  if (low !== null && high !== null) return `¥${low}〜${high}`
  if (low !== null) return `¥${low}〜`
  return `〜¥${high}`
}

function toYen(value: string | null): string | null {
  if (!value) return null
  const number = Number.parseInt(value, 10)
  return Number.isFinite(number) ? number.toLocaleString('en-US') : null
}

function labelsFor(
  params: URLSearchParams,
  key: string,
  labels: Record<number, string>,
): string | null {
  const names = params
    .getAll(key)
    .flatMap((value) => value.split(','))
    .map((value) => Number(value))
    .map((id) => labels[id])
    .filter((name): name is string => Boolean(name))
  if (names.length === 0) return null
  return Array.from(new Set(names)).join('・')
}

// ヤフオク・Yahoo!フリマは取得した商品がカテゴリの階層を持つので、そこから
// 名前を作る。カテゴリで絞った検索のときだけ付ける。階層は全商品に共通する
// 部分を使う(上の階層で検索すると、下の階層は商品ごとに違うため)。
export function yahooCategoryLabel(
  url: string,
  products: Array<{ sourceUrl?: string; categoryPath?: string[]; rawData?: unknown }>,
): string | null {
  let parsed: URL
  try {
    parsed = new URL(url)
  } catch {
    return null
  }
  const params = parsed.searchParams
  const isAuction = /(^|\.)auctions\.yahoo\.co\.jp$/i.test(parsed.hostname)
  const isFlea = /(^|\.)paypayfleamarket\.yahoo\.co\.jp$/i.test(parsed.hostname)
  const filtered = isAuction
    ? Boolean(params.get('auccat')) || parsed.pathname.startsWith('/category/list/')
    : isFlea && (Boolean(params.get('categoryIds')) || parsed.pathname.startsWith('/category/'))
  if (!filtered) return null

  // ヤフオクの取り込みに混ざるフリマの商品は階層が別なので見ない。
  // フリマの検索結果にあるヤフオク出品はフリマの階層を持つのでそのまま使う
  const paths = products
    .filter((p) => isFlea || (p.sourceUrl ?? '').includes(parsed.hostname))
    .map((p) => p.categoryPath ?? (p.rawData as { categoryPath?: string[] } | null | undefined)?.categoryPath ?? [])
    .filter((path) => path.length > 0)
  if (paths.length === 0) return null
  const common = paths.reduce((prefix, path) => {
    let i = 0
    while (i < prefix.length && prefix[i] === path[i]) i += 1
    return prefix.slice(0, i)
  })
  return pathLabel(common)
}

// ゲームソフトは「機種 > タイトル(またはソフト) > ジャンル…」と分かれるので、
// 末尾2つだと「スポーツ、その他 その他」のように機種が分からなくなる。
function pathLabel(path: string[]): string | null {
  const at = path.findIndex((name) => name === 'タイトル' || name === 'ソフト')
  if (at <= 0) return path.slice(-2).join(' ') || null
  const rest = Array.from(new Set(path.slice(at + 1)))
  const genre = rest.length > 0 ? `(${rest.join('・')})` : ''
  return `${path[at - 1]} ソフト${genre}`
}
