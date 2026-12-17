import type { BacklogCounter, BacklogData, BacklogOwnerPanel, BacklogRow } from './backlog.ts'
import { STATUS_LABEL } from './status-labels.ts'

/** Цвета строк и легенды: один источник, чтобы расшифровка не расходилась с таблицей. */
const ROW_COLORS: Array<{ status: string; color: string }> = [
  { status: 'new', color: '#7dd3fc' },
  { status: 'shaping', color: '#7dd3fc' },
  { status: 'approval', color: '#f472b6' },
  { status: 'waiting', color: '#94a3b8' },
  { status: 'ready', color: '#34d399' },
  { status: 'booked', color: '#34d399' },
  { status: 'in_progress', color: '#60a5fa' },
  { status: 'review', color: '#a78bfa' },
  { status: 'acceptance', color: '#fb923c' },
  { status: 'deferred', color: '#6b7280' },
  { status: 'frozen', color: '#64748b' },
  { status: 'done', color: '#16a34a' },
  { status: 'idea', color: '#2dd4bf' },
]

const ROW_STYLE = ROW_COLORS.map(
  (item) => `tr.status-${item.status} { --row: ${item.color}; }`,
).join('\n')

const COUNTER_STYLE = ROW_COLORS.map(
  (item) =>
    `.counter-card.status-${item.status}, .counter-group.status-${item.status}, .counter-pill.status-${item.status}, .status-badge.status-${item.status} { --row: ${item.color}; }`,
).join('\n')

/** Пять оттенков свежести: от самого давнего к самому свежему. */
const FRESH_COLORS = ['#64748b', '#7c8a99', '#94a3b8', '#7fd1b9', '#5eead4']
const FRESH_LABELS = ['самые давние', 'давние', 'средние', 'свежие', 'самые свежие']

/** Тёмная тема в духе панели OpenCode: Inter рядом с HTML, моноширинные ID, спокойные таблицы. */
const STYLE = `
@font-face {
  font-family: "Inter";
  src: url("Inter.ttf") format("truetype");
  font-weight: 100 900;
  font-style: normal;
  font-display: swap;
}
:root {
  --bg: #0f0f10;
  --panel: #171718;
  --line: #26262a;
  --text: #e7e7e8;
  --muted: #8b8b90;
  --accent: #7aa2f7;
}
* { box-sizing: border-box; }
html { zoom: 0.8; }
body {
  margin: 0;
  background: var(--bg);
  color: var(--text);
  font: 16px/1.6 "Inter", -apple-system, "Segoe UI", Roboto, "Helvetica Neue", sans-serif;
}
.wrap { max-width: 1440px; margin: 0 auto; padding: 32px 28px 72px; }
header { display: flex; align-items: flex-start; justify-content: space-between; gap: 20px; }
h1 { font-size: 30px; font-weight: 650; margin: 0 0 6px; letter-spacing: -0.01em; }
.meta { display: flex; align-items: center; gap: 14px; }
.updated { color: var(--muted); font-size: 13px; font-variant-numeric: tabular-nums; }
.refresh {
  font: inherit;
  font-size: 13px;
  color: var(--text);
  background: var(--panel);
  border: 1px solid var(--line);
  border-radius: 8px;
  padding: 7px 14px;
  cursor: pointer;
}
.refresh:hover { border-color: var(--accent); color: var(--accent); }
.refresh:active { transform: translateY(1px); }
.hint { color: var(--muted); font-size: 13px; margin: 6px 0 24px; }
.hint code { font-family: "IBM Plex Mono", "SF Mono", Consolas, monospace; font-size: 13px; }
section { margin-top: 28px; }
h2 { font-size: 20px; font-weight: 600; margin: 0 0 10px; color: var(--text); }
table { width: 100%; border-collapse: collapse; background: var(--panel); border: 1px solid var(--line); border-radius: 10px; overflow: hidden; font-size: 16px; }
th { text-align: left; font-size: 12px; letter-spacing: 0.06em; text-transform: uppercase; color: var(--muted); font-weight: 600; padding: 10px 16px; border-bottom: 1px solid var(--line); }
td { padding: 12px 16px; border-bottom: 1px solid var(--line); vertical-align: top; }
tr:last-child td { border-bottom: none; }
td.id { font-family: "IBM Plex Mono", "SF Mono", Consolas, monospace; font-size: 20px; color: var(--text); white-space: nowrap; }
td.status { white-space: nowrap; }
.status-badge { display: inline-block; color: var(--row, var(--muted)); border: 1px solid color-mix(in srgb, var(--row, var(--line)) 45%, var(--line)); background: color-mix(in srgb, var(--row, var(--line)) 10%, transparent); border-radius: 4px; padding: 1px 8px; font-size: 13px; line-height: 1.45; white-space: nowrap; }
tr.status-approval td.status,
tr.status-acceptance td.status {
  font-size: 17px;
  font-weight: 700;
}
tr.status-approval td:not(.status),
tr.status-acceptance td:not(.status) {
  opacity: 0.75;
}
td.note { color: var(--muted); }
tr.group td {
  padding-top: 18px;
  padding-bottom: 6px;
  border-bottom: 1px solid var(--line);
  color: var(--muted);
  font-size: 12px;
  font-weight: 700;
  letter-spacing: 0.06em;
  text-transform: uppercase;
}
tr.group:first-child td { padding-top: 10px; }
td.reason { color: var(--muted); width: 28ch; }
td.reason .clamp2 { max-width: 28ch; }
.clamp2 {
  display: -webkit-box;
  -webkit-line-clamp: 2;
  -webkit-box-orient: vertical;
  overflow: hidden;
}
.empty { color: var(--muted); }
.deferred details > summary {
  cursor: pointer;
  list-style: none;
  font-size: 20px;
  font-weight: 600;
  margin: 0 0 10px;
  color: var(--text);
}
.deferred details > summary::-webkit-details-marker { display: none; }
.deferred details > summary::before {
  content: "▸";
  display: inline-block;
  width: 1.2em;
  color: var(--muted);
}
.deferred details[open] > summary::before { content: "▾"; }
.deferred details > summary:hover { color: var(--accent); }
.deferred details:not([open]) > table { display: none; }
${ROW_STYLE}
.legend { margin-top: 28px; }
.legend ul {
  list-style: none;
  margin: 0;
  padding: 0;
  display: flex;
  flex-direction: column;
  align-items: flex-start;
  gap: 8px;
}
.legend li { display: flex; align-items: center; gap: 7px; color: var(--muted); font-size: 14px; }
.legend .swatch {
  width: 10px;
  height: 10px;
  border-radius: 3px;
  background: var(--row);
  box-shadow: 0 0 0 1px var(--line);
}
.owner-mark {
  display: inline-block;
  width: 8px;
  height: 8px;
  margin-right: 6px;
  border-radius: 50%;
  vertical-align: middle;
}
.owner-confirmation { background: #f472b6; }
.owner-acceptance { background: #fb923c; }
.legend .owner-mark { margin-right: 0; }
td.num {
  color: var(--muted);
  font-variant-numeric: tabular-nums;
  width: 44px;
}
td.age {
  color: var(--muted);
  white-space: nowrap;
  font-variant-numeric: tabular-nums;
}
.fresh {
  display: inline-block;
  width: 8px;
  height: 8px;
  margin-right: 6px;
  border-radius: 50%;
  vertical-align: middle;
  background: var(--fresh);
  box-shadow: 0 0 0 1px var(--line);
}
.legend .fresh { margin-right: 0; }
.legend .freshness-scale { flex-direction: row; flex-wrap: wrap; gap: 10px; }
.owner-panel { margin-top: 22px; background: var(--panel); border: 1px solid var(--line); border-radius: 10px; padding: 14px 16px; }
.owner-panel h2 { margin-bottom: 10px; }
.owner-body { display: flex; flex-direction: column; gap: 12px; }
.owner-block h3 { margin: 0 0 6px; font-size: 13px; text-transform: uppercase; letter-spacing: 0.04em; color: var(--muted); font-weight: 700; }
.owner-list { list-style: none; margin: 0; padding: 0; display: flex; flex-direction: column; gap: 5px; font-size: 14px; }
.owner-list li { display: flex; flex-wrap: wrap; align-items: baseline; gap: 8px; }
.owner-list .owner-id { font-family: "IBM Plex Mono", "SF Mono", Consolas, monospace; color: var(--muted); font-size: 12px; }
.owner-list .owner-question-text { overflow-wrap: anywhere; }
.owner-list .owner-question-meta { color: var(--muted); font-size: 12px; }
.owner-counts { display: flex; flex-wrap: wrap; gap: 8px; }
.owner-count { color: var(--muted); border: 1px solid var(--line); border-radius: 4px; padding: 1px 8px; font-size: 12px; }
.counters-section { margin-top: 22px; }
.counters { display: grid; grid-template-columns: repeat(auto-fill, minmax(260px, 1fr)); gap: 12px; }
.counter { background: var(--panel); border: 1px solid var(--line); border-radius: 10px; padding: 10px 14px; }
.counter summary { cursor: pointer; list-style: none; display: flex; flex-wrap: wrap; align-items: center; gap: 8px; }
.counter summary::-webkit-details-marker { display: none; }
.counter summary::before { content: "▸"; color: var(--muted); width: 1em; }
.counter[open] summary::before { content: "▾"; }
.counter summary:hover .counter-name { color: var(--accent); }
.counter-name { font-weight: 600; }
.counter-counts { display: flex; flex-wrap: wrap; gap: 6px; }
.counter-pill { padding: 1px 8px; font-size: 12px; }
.counter-empty { color: var(--muted); font-size: 12px; }
.counter-groups { margin-top: 10px; display: flex; flex-direction: column; gap: 10px; }
.counter-group-head { display: flex; align-items: baseline; gap: 6px; font-size: 12px; font-weight: 700; letter-spacing: 0.04em; text-transform: uppercase; color: var(--muted); margin-bottom: 5px; }
.counter-group-head::before { content: ""; width: 8px; height: 8px; border-radius: 50%; background: var(--row, var(--muted)); box-shadow: 0 0 0 1px var(--line); display: inline-block; }
.counter-group-count { color: var(--muted); font-weight: 600; }
.counter-cards { list-style: none; margin: 0; padding: 0; display: flex; flex-direction: column; gap: 5px; }
.counter-card { display: grid; grid-template-columns: auto 1fr auto; gap: 8px; align-items: baseline; font-size: 13px; padding: 4px 0; }
.counter-card-id { font-family: "IBM Plex Mono", "SF Mono", Consolas, monospace; font-size: 12px; color: var(--muted); }
.counter-card-title { overflow-wrap: anywhere; }
.counter-card-status { font-size: 12px; }
.counter-none { color: var(--muted); font-size: 13px; margin: 8px 0 0; }
${COUNTER_STYLE}
`

function esc(value: string): string {
  return value.replace(/[&<>"]/g, (ch) => {
    const map: Record<string, string> = {
      '&': '&amp;',
      '<': '&lt;',
      '>': '&gt;',
      '"': '&quot;',
    }
    return map[ch]
  })
}

function fmt(iso: string): string {
  const date = new Date(iso)
  const pad = (value: number) => String(value).padStart(2, '0')
  return `${pad(date.getDate())}.${pad(date.getMonth() + 1)} ${pad(date.getHours())}:${pad(date.getMinutes())}`
}

function table(
  headers: string[],
  rows: string[][],
  classes: string[] = [],
  groupLabels: Array<string | null> = [],
): string {
  if (rows.length === 0) return '<p class="empty">пусто</p>'
  const head = headers.map((header) => `<th>${esc(header)}</th>`).join('')
  const body = rows
    .map((cells, index) => {
      const cls = classes[index] ? ` class="${classes[index]}"` : ''
      const group = groupLabels[index]
      const groupRow = group
        ? `<tr class="group"><td colspan="${headers.length}">${esc(group)}</td></tr>`
        : ''
      return `${groupRow}<tr${cls}>${cells.join('')}</tr>`
    })
    .join('')
  return `<table><thead><tr>${head}</tr></thead><tbody>${body}</tbody></table>`
}

function idLabel(item: BacklogRow): string {
  return item.demons > 0 ? `${item.id} 👿 ${item.demons}` : item.id
}

function ownerMark(item: BacklogRow): string {
  const titles: Record<string, string> = {
    confirmation: 'Понадобится подтверждение владельца',
    acceptance: 'Понадобится приёмка владельцем',
  }
  return item.ownerActions
    .map(
      (action) =>
        `<span class="owner-mark owner-${action}" title="${titles[action]}"></span>`,
    )
    .join('')
}

function ageCell(item: BacklogRow): string {
  const band = item.freshnessBand
  const dot =
    band === null
      ? ''
      : `<span class="fresh" style="--fresh: ${FRESH_COLORS[band]}" title="${esc(item.freshnessTitle)}"></span>`
  const title = item.freshnessTitle === '' ? item.ageTitle : `${item.ageTitle}, ${item.freshnessTitle}`
  return (
    `<td class="age">${dot}<span class="age-label" data-created="${esc(item.createdAt)}" ` +
    `data-fresh="${esc(item.freshnessTitle)}" title="${esc(title)}">${esc(item.ageLabel)}</span></td>`
  )
}

function ownerPanelBlock(panel: BacklogOwnerPanel): string | null {
  const hasAny =
    panel.questions.length > 0 ||
    panel.approvals.length > 0 ||
    panel.acceptances.length > 0 ||
    panel.ownerCards.length > 0 ||
    panel.counts.review > 0 ||
    panel.counts.acceptance > 0 ||
    panel.counts.deferred > 0
  if (!hasAny) return null

  const blocks: string[] = []
  const cardLine = (card: BacklogOwnerPanel['approvals'][number]): string =>
    `<li><span class="owner-id">${esc(card.id)}</span><span>${esc(card.title)}</span>` +
    `<span class="status-badge status-${esc(card.statusKey)}">${esc(card.status)}</span>` +
    (card.importance !== null || card.urgency !== null
      ? `<span class="owner-question-meta">важность ${card.importance ?? 0}, срочность ${card.urgency ?? 0}</span>`
      : '') +
    '</li>'

  if (panel.questions.length > 0) {
    blocks.push(
      `<div class="owner-block owner-questions"><h3>Вопросы (${panel.questions.length})</h3><ul class="owner-list">` +
        panel.questions
          .map(
            (question) =>
              `<li><span class="owner-id">${esc(question.cardId)}</span>` +
              (question.cardTitle ? `<span>${esc(question.cardTitle)}</span>` : '') +
              `<span class="owner-question-text">${esc(question.text)}</span>` +
              `<span class="owner-question-meta">спрашивает ${esc(question.author)} · ` +
              `<span class="age-label" data-created="${esc(question.createdAt)}" ` +
              `title="${esc(question.ageTitle)}">${esc(question.ageLabel)}</span></span></li>`,
          )
          .join('') +
        '</ul></div>',
    )
  }
  if (panel.approvals.length > 0) {
    blocks.push(
      `<div class="owner-block owner-approvals"><h3>Подтверждения (${panel.approvals.length})</h3>` +
        `<ul class="owner-list">${panel.approvals.map(cardLine).join('')}</ul></div>`,
    )
  }
  if (panel.acceptances.length > 0) {
    blocks.push(
      `<div class="owner-block owner-acceptances"><h3>Приёмка (${panel.acceptances.length})</h3>` +
        `<ul class="owner-list">${panel.acceptances.map(cardLine).join('')}</ul></div>`,
    )
  }
  if (panel.ownerCards.length > 0) {
    blocks.push(
      `<div class="owner-block owner-cards"><h3>Задачи владельца (${panel.ownerCards.length})</h3>` +
        `<ul class="owner-list">${panel.ownerCards.map(cardLine).join('')}</ul></div>`,
    )
  }
  blocks.push(
    `<div class="owner-counts">` +
      `<span class="owner-count">На ревью: ${panel.counts.review}</span>` +
      `<span class="owner-count">Ждут приёмки: ${panel.counts.acceptance}</span>` +
      `<span class="owner-count">Отложено: ${panel.counts.deferred}</span>` +
      `</div>`,
  )
  return `<section class="owner-panel"><h2>Владельцу</h2><div class="owner-body">${blocks.join('')}</div></section>`
}

function counterBlock(item: BacklogCounter): string {
  const counts =
    item.counts.length === 0
      ? '<span class="counter-empty">пусто</span>'
      : item.counts
          .map(
            (entry) =>
              `<span class="counter-pill status-badge status-${esc(entry.status)}">${esc(entry.label)}: ${entry.count}</span>`,
          )
          .join('')
  const cards =
    item.cards.length === 0
      ? '<p class="counter-none">Карточек нет</p>'
      : `<div class="counter-groups">${item.counts
          .map((entry) => {
            const groupCards = item.cards.filter((card) => card.statusKey === entry.status)
            return (
              `<div class="counter-group status-${esc(entry.status)}" data-counter-group="${esc(entry.status)}">` +
              `<div class="counter-group-head"><span class="counter-group-label">${esc(entry.label)}</span>` +
              `<span class="counter-group-count">${entry.count}</span></div>` +
              `<ul class="counter-cards">${groupCards
                .map(
                  (card) =>
                    `<li class="counter-card status-${esc(card.statusKey)}">` +
                    `<span class="counter-card-id">${esc(card.id)}</span>` +
                    `<span class="counter-card-title">${esc(card.title)}</span>` +
                    `<span class="counter-card-status status-badge status-${esc(card.statusKey)}">${esc(card.statusLabel)}</span></li>`,
                )
                .join('')}</ul></div>`
            )
          })
          .join('')}</div>`
  return (
    `<details class="counter" data-counter="${esc(item.name)}">` +
    `<summary><span class="counter-name">${esc(item.name)}</span>` +
    `<span class="counter-counts">${counts}</span></summary>${cards}</details>`
  )
}

function doneAgeCell(item: { createdAt: string; ageLabel: string; ageTitle: string }): string {
  return (
    `<td class="age"><span class="age-label" data-created="${esc(item.createdAt)}" ` +
    `title="${esc(item.ageTitle)}">${esc(item.ageLabel)}</span></td>`
  )
}

function rowsFor(rows: BacklogRow[]): string[][] {
  return rows.map((item) => [
    `<td class="num">${item.queueNumber ?? '—'}</td>`,
    `<td class="id">${ownerMark(item)}${esc(idLabel(item))}</td>`,
    `<td>${esc(item.title)}</td>`,
    `<td class="status"><span class="status-badge status-${esc(item.statusKey)}">${esc(item.status)}</span></td>`,
    ageCell(item),
    `<td class="note">${esc(item.note)}</td>`,
  ])
}

function legendLabel(status: string): string {
  if (status === 'idea') return 'Идея'
  return STATUS_LABEL[status as keyof typeof STATUS_LABEL] ?? status
}

function renderLegend(): string {
  const items = ROW_COLORS.map(
    (item) =>
      `<li style="--row: ${item.color}"><span class="swatch"></span>${esc(legendLabel(item.status))}</li>`,
  ).join('\n')
  return `<section class="legend"><h2>Цвета</h2><ul>${items}</ul></section>`
}

function renderFreshness(): string {
  const items = [...FRESH_COLORS]
    .map((color, index) => ({ color, label: FRESH_LABELS[index] }))
    .reverse()
    .map(
      (item) =>
        `<li style="--row: ${item.color}"><span class="fresh" style="--fresh: ${item.color}"></span>${esc(item.label)}</li>`,
    )
    .join('')
  return (
    `<section class="legend freshness"><h2>Свежесть</h2>` +
    `<ul class="freshness-scale">${items}</ul>` +
    `<p class="hint">свежие → давние</p></section>`
  )
}

function renderMarkers(): string {
  return `<section class="legend markers"><h2>Маркеры</h2><ul>` +
    '<li><span class="owner-mark owner-confirmation"></span>Понадобится подтверждение</li>' +
    '<li><span class="owner-mark owner-acceptance"></span>Понадобится приёмка</li>' +
    '</ul></section>'
}

/** Самодостаточный HTML-снимок бэклога. refreshSeconds > 0 — страница сама подтягивает изменения. */
export function renderBacklogPage(data: BacklogData, refreshSeconds = 5): string {
  const auto = refreshSeconds > 0
  const scripts =
    `<script>
(function () {
  var scrollKey = 'board-backlog-scroll'
  var deferredKey = 'board-deferred-open'
  var countersKey = 'board-counters-open'
  var revisionMeta = document.querySelector('meta[name="board-revision"]')
  var revision = revisionMeta ? revisionMeta.content : ''
  var busy = false
  var autoTimer = null

  function saveScroll() {
    try { sessionStorage.setItem(scrollKey, String(window.scrollY)) } catch (e) {}
  }
  function restoreScroll() {
    try {
      var y = sessionStorage.getItem(scrollKey)
      if (y !== null) window.scrollTo(0, Number(y))
    } catch (e) {}
  }
  function plural(value, forms) {
    var mod100 = value % 100
    var mod10 = value % 10
    if (mod100 >= 11 && mod100 <= 14) return forms[2]
    if (mod10 === 1) return forms[0]
    if (mod10 >= 2 && mod10 <= 4) return forms[1]
    return forms[2]
  }
  function ago(value, forms) {
    return value + ' ' + plural(value, forms) + ' назад'
  }
  function ageLabel(minutes) {
    if (minutes < 1) return 'только что'
    if (minutes < 5) return '1 мин'
    if (minutes < 15) return '5 мин'
    if (minutes < 30) return '15 мин'
    if (minutes < 60) return '30 мин'
    if (minutes < 120) return '1 ч'
    if (minutes < 240) return '2 ч'
    if (minutes < 480) return '4 ч'
    if (minutes < 720) return '8 ч'
    if (minutes < 1440) return '12 ч'
    return Math.floor(minutes / 1440) + ' дн.'
  }
  function ageTitle(minutes) {
    if (minutes < 1) return 'добавлена только что'
    if (minutes < 60) return 'добавлена ' + ago(minutes, ['минуту', 'минуты', 'минут'])
    var hours = Math.floor(minutes / 60)
    if (hours < 24) return 'добавлена ' + ago(hours, ['час', 'часа', 'часов'])
    var days = Math.floor(hours / 24)
    return 'добавлена ' + ago(days, ['день', 'дня', 'дней'])
  }
  function recalcAges() {
    var now = Date.now()
    var nodes = document.querySelectorAll('.age-label[data-created]')
    for (var i = 0; i < nodes.length; i++) {
      var node = nodes[i]
      var created = Date.parse(node.getAttribute('data-created'))
      if (!isFinite(created)) continue
      var minutes = Math.max(0, Math.floor((now - created) / 60000))
      node.textContent = ageLabel(minutes)
      var fresh = node.getAttribute('data-fresh') || ''
      node.title = ageTitle(minutes) + (fresh ? ', ' + fresh : '')
    }
  }
  function manualMode() {
    var updated = document.querySelector('.updated')
    if (updated) updated.textContent = updated.textContent.replace(/·.*$/, '· F5')
    var hint = document.querySelector('.hint')
    if (hint) {
      hint.textContent = 'Собрано из .board/board.db. Доска пересобирает файл после каждой команды. Обновить вручную — кнопка «Обновить» или F5.'
    }
  }
  function stopAuto() {
    if (autoTimer) {
      clearInterval(autoTimer)
      autoTimer = null
    }
    manualMode()
  }
  function bindDeferred() {
    var details = document.getElementById('deferred')
    if (!details) return
    try { if (sessionStorage.getItem(deferredKey) === '1') details.open = true } catch (e) {}
    details.addEventListener('toggle', function () {
      try { sessionStorage.setItem(deferredKey, details.open ? '1' : '0') } catch (e) {}
    })
  }
  function saveCountersOpen() {
    try {
      var open = []
      var nodes = document.querySelectorAll('details.counter[data-counter]')
      for (var i = 0; i < nodes.length; i++) {
        if (nodes[i].open) open.push(nodes[i].getAttribute('data-counter'))
      }
      sessionStorage.setItem(countersKey, JSON.stringify(open))
    } catch (e) {}
  }
  function bindCounters() {
    var nodes = document.querySelectorAll('details.counter[data-counter]')
    for (var i = 0; i < nodes.length; i++) nodes[i].addEventListener('toggle', saveCountersOpen)
  }
  function restoreCountersOpen() {
    try {
      var raw = sessionStorage.getItem(countersKey)
      var open = raw ? JSON.parse(raw) : []
      if (!Array.isArray(open)) return
      var nodes = document.querySelectorAll('details.counter[data-counter]')
      for (var i = 0; i < nodes.length; i++) {
        var name = nodes[i].getAttribute('data-counter')
        if (open.indexOf(name) !== -1) nodes[i].open = true
      }
    } catch (e) {}
  }
  function apply(html, force) {
    var doc = new DOMParser().parseFromString(html, 'text/html')
    var nextMeta = doc.querySelector('meta[name="board-revision"]')
    var nextRevision = nextMeta ? nextMeta.content : ''
    if (!force && nextRevision === revision) return false

    var nextWrap = doc.querySelector('.wrap')
    var currentWrap = document.querySelector('.wrap')
    if (!nextWrap || !currentWrap) return false

    saveScroll()
    saveCountersOpen()
    var wasOpen = false
    var currentDetails = document.getElementById('deferred')
    if (currentDetails) wasOpen = currentDetails.open

    var nextStyle = doc.querySelector('style')
    var currentStyle = document.querySelector('style')
    if (nextStyle && currentStyle && nextStyle.textContent !== currentStyle.textContent) {
      currentStyle.textContent = nextStyle.textContent
    }
    var nextTitle = doc.querySelector('title')
    if (nextTitle) document.title = nextTitle.textContent

    currentWrap.replaceWith(document.importNode(nextWrap, true))
    revision = nextRevision
    if (revisionMeta) revisionMeta.content = nextRevision
    bindDeferred()
    bindCounters()
    restoreCountersOpen()
    var nextDetails = document.getElementById('deferred')
    if (nextDetails && wasOpen) nextDetails.open = true
    recalcAges()
    restoreScroll()
    return true
  }
  function refresh(force) {
    if (busy) return
    busy = true
    var controller = typeof AbortController !== 'undefined' ? new AbortController() : null
    var abortTimer = controller ? setTimeout(function () { controller.abort() }, 4000) : null
    var options = { cache: 'no-store' }
    if (controller) options.signal = controller.signal
    fetch(location.href, options)
      .then(function (response) { return response.text() })
      .then(function (html) { apply(html, force === true) })
      .catch(function () {
        if (force === true) location.reload()
        else stopAuto()
      })
      .then(function () {
        if (abortTimer) clearTimeout(abortTimer)
        busy = false
      })
  }

  window.boardReload = function () { saveScroll(); refresh(true) }
  window.boardRefresh = refresh
  window.addEventListener('scroll', saveScroll, { passive: true })
  window.addEventListener('pagehide', saveScroll)
  restoreScroll()
  bindDeferred()
  bindCounters()
  restoreCountersOpen()
  recalcAges()
  ${auto ? `autoTimer = setInterval(function () {
    if (document.visibilityState !== 'visible') return
    refresh(false)
  }, ${Math.round(refreshSeconds) * 1000})
  refresh(false)` : ''}
})()
</script>`
  const parts: string[] = []
  const ownerPanel = ownerPanelBlock(data.ownerPanel)
  if (ownerPanel) parts.push(ownerPanel)
  if (data.counters.length > 0) {
    parts.push(
      `<section class="counters-section"><h2>Счётчики</h2>` +
        `<div class="counters">${data.counters.map(counterBlock).join('')}</div></section>`,
    )
  }
  for (const section of data.skills) {
    const groups = section.rows.map((item, index) =>
      index === 0 || section.rows[index - 1].groupLabel !== item.groupLabel
        ? item.groupLabel
        : null,
    )
    parts.push(
      `<section><h2>Задачи для ${esc(section.label)}</h2>` +
        table(
          ['№', 'ID', 'Заголовок', 'Статус', 'Добавлена', 'Заметка'],
          rowsFor(section.rows),
          section.rows.map((item) => `status-${item.statusKey}`),
          groups,
        ) +
        '</section>',
    )
  }
  if (data.skills.length === 0) parts.push('<p class="empty">Открытых карточек нет.</p>')

  if (data.deferred.length > 0) {
    const rows = data.deferred.map((item) => [
      `<td class="id">${esc(idLabel(item))}</td>`,
      `<td>${esc(item.title)}</td>`,
      `<td class="status"><span class="status-badge status-deferred">${esc(STATUS_LABEL.deferred)}</span></td>`,
      ageCell(item),
      `<td class="note reason"><div class="clamp2">${esc(item.reason ?? item.note)}</div></td>`,
    ])
    parts.push(
      `<section class="deferred"><details id="deferred"><summary>Отложенные (${data.deferred.length})</summary>${table(
        ['ID', 'Заголовок', 'Статус', 'Добавлена', 'Причина'],
        rows,
        data.deferred.map(() => 'status-deferred'),
      )}</details></section>`,
    )
  }

  if (data.frozen.length > 0) {
    const rows = data.frozen.map((item) => [
      `<td class="id">${esc(idLabel(item))}</td>`,
      `<td>${esc(item.title)}</td>`,
      `<td class="status"><span class="status-badge status-frozen">${esc(STATUS_LABEL.frozen)}</span></td>`,
      ageCell(item),
      `<td class="note reason"><div class="clamp2">${esc(item.reason ?? item.note)}</div></td>`,
    ])
    parts.push(
      `<section><h2>Замороженные (${data.frozen.length})</h2>${table(
        ['ID', 'Заголовок', 'Статус', 'Добавлена', 'Причина'],
        rows,
        data.frozen.map(() => 'status-frozen'),
      )}</section>`,
    )
  }

  if (data.done.length > 0) {
    const rows = data.done.map((item) => [
      `<td class="id">${esc(item.id)}</td>`,
      `<td>${esc(item.title)}</td>`,
      `<td class="status"><span class="status-badge status-done">${esc(STATUS_LABEL.done)}</span></td>`,
      doneAgeCell(item),
      `<td class="note">${fmt(item.doneAt)}</td>`,
    ])
    parts.push(
      `<section><h2>Готово за последние 12 часов</h2>${table(
        ['ID', 'Заголовок', 'Статус', 'Добавлена', 'Завершено'],
        rows,
        data.done.map(() => 'status-done'),
      )}</section>`,
    )
  }

  if (data.ideas.length > 0) {
    const rows = data.ideas.map((item) => [
      `<td class="id">${esc(item.id)}</td>`,
      `<td class="status"><span class="status-badge status-idea">${esc(legendLabel('idea'))}</span></td>`,
      `<td class="idea-text"><div class="clamp2">${esc(item.title)}</div></td>`,
      `<td class="note">${fmt(item.updatedAt)}</td>`,
    ])
    parts.push(
      `<section><h2>Идеи</h2>${table(
        ['ID', 'Статус', 'Идея', 'Изменено'],
        rows,
        data.ideas.map(() => 'status-idea'),
      )}</section>`,
    )
  }

  parts.push(renderLegend())
  parts.push(renderFreshness())
  parts.push(renderMarkers())

  return `<!doctype html>
<html lang="ru">
<head>
<meta charset="utf-8">
<meta name="viewport" content="width=device-width, initial-scale=1">
<meta name="board-revision" content="${esc(data.generatedAt)}">
<title>Бэклог</title>
<style>${STYLE}</style>
</head>
<body>
<div class="wrap">
<header>
  <h1>Бэклог</h1>
  <div class="meta">
    <span class="updated">обновлено ${fmt(data.generatedAt)} · ${
      auto ? `авто ${Math.round(refreshSeconds)} с` : 'F5'
    }</span>
    <button class="refresh" type="button" onclick="boardReload()">Обновить</button>
  </div>
</header>
<p class="hint">Собрано из <code>.board/board.db</code>. Доска пересобирает файл после каждой команды. ${
    auto ? 'Страница обновляется сама' : 'Обновить вручную'
  } — кнопка «Обновить»${auto ? '' : ' или F5'}.</p>
${parts.join('\n')}
</div>
${scripts}
</body>
</html>
`
}
