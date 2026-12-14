import { findHeading } from '../headingSlug';

interface TocEntry {
  level: number;
  text: string;
  slug: string;
  line: number;
}

interface PreviewSettings {
  fontFamily: string;
  fontSize: number;
  lineHeight: number;
  maxWidth: number;
  showToc: boolean;
  scrollSync: boolean;
}

/** 拡張機能側で本文に照合済みのメモ。line が null なら迷子。 */
interface ResolvedMemo {
  id: string;
  body: string;
  line: number | null;
  anchorText: string;
  updatedAt: string;
}

type OutboundMessage =
  | { type: 'ready' }
  | { type: 'scrolled'; line: number }
  | { type: 'openLink'; href: string }
  | { type: 'describeLink'; id: number; href: string }
  | { type: 'addMemo'; line: number; body: string }
  | { type: 'updateMemo'; id: string; body: string }
  | { type: 'removeMemo'; id: string }
  | { type: 'moveMemo'; ids: string[]; line: number };

interface VsCodeApi {
  postMessage(message: OutboundMessage): void;
  setState(state: unknown): void;
  getState(): unknown;
}

declare function acquireVsCodeApi(): VsCodeApi;

interface PanelState {
  uri?: string;
  /** 右クリックで新しいタブとして開いたプレビューか。VS Code 再起動後の復元で使う */
  keepAlive?: boolean;
  orphansCollapsed?: boolean;
  tocCollapsed?: boolean;
}

const vscode = acquireVsCodeApi();
let panelState: PanelState = (vscode.getState() as PanelState | null) ?? {};

function patchState(patch: Partial<PanelState>): void {
  panelState = { ...panelState, ...patch };
  vscode.setState(panelState);
}
const content = document.getElementById('content') as HTMLElement;
const tocElement = document.getElementById('toc') as HTMLElement;
const orphansElement = document.getElementById('orphans') as HTMLElement;
const popover = document.getElementById('memo-popover') as HTMLElement;
const moveHint = document.getElementById('move-hint') as HTMLElement;
const linkTip = document.getElementById('link-tip') as HTMLElement;

let scrollSyncEnabled = true;
/** 拡張機能側から動かした直後は、その反射を送り返さない */
let suppressScrollReportUntil = 0;
/** [ソース行, ページ上の Y 座標] の昇順テーブル */
let lineOffsets: Array<[number, number]> = [];
let currentToc: TocEntry[] = [];
let memos: ResolvedMemo[] = [];
/** ソース行 → その行を代表するブロック要素 */
let anchorElements = new Map<number, HTMLElement>();
/** ドラッグ中のメモ。行のマーカーを掴んだときはその行の全件が入る。 */
let draggingMemoIds: string[] = [];
/** 「移動」ボタンで選んだ 1 件。移動先の行をクリックするまで保持する。 */
let pendingMoveId: string | null = null;
let dropTarget: HTMLElement | null = null;
let openPopoverLine: number | null = null;

/** テーマから受け取った配色で CSS 変数を上書きする。null なら VS Code のテーマに戻す。 */
const THEME_VARIABLES = [
  '--bg',
  '--fg',
  '--link',
  '--link-active',
  '--border-soft',
  '--code-bg',
  '--muted',
  '--hover-bg',
  '--row-alt-bg',
  '--widget-bg',
  '--input-bg',
  '--input-fg',
  '--input-border',
  '--button-bg',
  '--button-fg',
  '--button-secondary-bg',
  '--button-secondary-fg',
  '--scrollbar',
  '--scrollbar-hover',
  '--accent',
  '--accent-soft',
  '--accent-strong',
  '--accent-border',
];

/**
 * コールアウトとメモの色。背景が明るいか暗いかで入れ替える。
 * 明るい背景に明度の高い色（黄色など）を置くと本文として読めなくなるため、
 * 明るい側は彩度を保ったまま暗い色に振っている。
 */
const ACCENT_LIGHT: Record<string, string> = {
  '--alert-note': '#0550ae',
  '--alert-tip': '#116329',
  '--alert-important': '#6639ba',
  '--alert-warning': '#7a4e00',
  '--alert-caution': '#a40e26',
  '--memo-accent': '#8a6100',
  '--memo-highlight': 'rgba(154, 103, 0, 0.1)',
};

const ACCENT_DARK: Record<string, string> = {
  '--alert-note': '#6cb6ff',
  '--alert-tip': '#4ac26b',
  '--alert-important': '#b083f0',
  '--alert-warning': '#e3b341',
  '--alert-caution': '#ff7b72',
  '--memo-accent': '#e3b341',
  '--memo-highlight': 'rgba(227, 179, 65, 0.12)',
};

function applyAccents(dark: boolean): void {
  const style = document.documentElement.style;
  for (const [name, value] of Object.entries(dark ? ACCENT_DARK : ACCENT_LIGHT)) {
    style.setProperty(name, value);
  }
}

function applyThemeColors(colors: Record<string, string> | null): void {
  const style = document.documentElement.style;
  for (const name of THEME_VARIABLES) {
    style.removeProperty(name);
  }
  if (!colors) {
    return;
  }
  for (const [name, value] of Object.entries(colors)) {
    if (THEME_VARIABLES.includes(name)) {
      style.setProperty(name, value);
    }
  }
}

function applySettings(settings: PreviewSettings, dark: boolean): void {
  applyAccents(dark);
  const style = document.documentElement.style;
  style.setProperty('--preview-font-family', settings.fontFamily);
  style.setProperty('--preview-font-size', `${settings.fontSize}px`);
  style.setProperty('--preview-line-height', String(settings.lineHeight));
  style.setProperty('--preview-max-width', `${settings.maxWidth}px`);

  scrollSyncEnabled = settings.scrollSync;
  document.body.classList.toggle('toc-hidden', !settings.showToc);

  const light = document.getElementById('hljs-light') as HTMLLinkElement | null;
  const darkSheet = document.getElementById('hljs-dark') as HTMLLinkElement | null;
  if (light && darkSheet) {
    light.disabled = dark;
    darkSheet.disabled = !dark;
  }
}

/** data-line を持つ要素を走査して行→座標のテーブルを作り直す。 */
function rebuildLineOffsets(): void {
  const elements = Array.from(content.querySelectorAll<HTMLElement>('[data-line]'));
  const base = content.getBoundingClientRect().top - content.scrollTop;
  const offsets: Array<[number, number]> = [];
  for (const element of elements) {
    const line = Number(element.getAttribute('data-line'));
    if (Number.isNaN(line)) {
      continue;
    }
    offsets.push([line, element.getBoundingClientRect().top - base]);
  }
  offsets.sort((a, b) => a[0] - b[0] || a[1] - b[1]);
  lineOffsets = offsets;
}

/** ソース行に対応するスクロール位置を、前後の要素から線形補間して求める。 */
function offsetForLine(line: number): number {
  if (lineOffsets.length === 0) {
    return 0;
  }
  if (line <= lineOffsets[0][0]) {
    return lineOffsets[0][1];
  }
  const last = lineOffsets[lineOffsets.length - 1];
  if (line >= last[0]) {
    return last[1];
  }
  let low = 0;
  let high = lineOffsets.length - 1;
  while (low + 1 < high) {
    const mid = (low + high) >> 1;
    if (lineOffsets[mid][0] <= line) {
      low = mid;
    } else {
      high = mid;
    }
  }
  const [startLine, startTop] = lineOffsets[low];
  const [endLine, endTop] = lineOffsets[high];
  if (endLine === startLine) {
    return startTop;
  }
  return startTop + ((endTop - startTop) * (line - startLine)) / (endLine - startLine);
}

/** 現在のスクロール位置に対応するソース行を求める。 */
function lineForOffset(top: number): number {
  if (lineOffsets.length === 0) {
    return 0;
  }
  let low = 0;
  let high = lineOffsets.length - 1;
  while (low + 1 < high) {
    const mid = (low + high) >> 1;
    if (lineOffsets[mid][1] <= top) {
      low = mid;
    } else {
      high = mid;
    }
  }
  const [startLine, startTop] = lineOffsets[low];
  const [endLine, endTop] = lineOffsets[high];
  if (endTop === startTop) {
    return startLine;
  }
  const ratio = Math.max(0, Math.min(1, (top - startTop) / (endTop - startTop)));
  return Math.round(startLine + (endLine - startLine) * ratio);
}

function buildToc(toc: TocEntry[]): void {
  currentToc = toc;
  tocElement.textContent = '';

  // 見出しが 1 つも無ければ目次の領域ごと畳んでおく
  if (toc.length === 0) {
    tocElement.hidden = true;
    return;
  }
  tocElement.hidden = false;

  const collapsed = panelState.tocCollapsed === true;
  tocElement.classList.toggle('collapsed', collapsed);

  const header = document.createElement('div');
  header.className = 'toc-header';

  const title = document.createElement('span');
  title.className = 'toc-title';
  title.textContent = '目次';

  const toggle = document.createElement('button');
  toggle.type = 'button';
  toggle.className = 'toc-toggle';
  toggle.textContent = collapsed ? '▶' : '◀';
  toggle.title = collapsed ? '目次を開く' : '目次を閉じる';
  toggle.setAttribute('aria-expanded', String(!collapsed));
  toggle.addEventListener('click', () => {
    patchState({ tocCollapsed: !collapsed });
    buildToc(currentToc);
    // 幅が変わるので、行の座標とメモの位置を取り直す
    rebuildLineOffsets();
    anchorElements = collectAnchorElements();
    renderMemoMarkers();
    highlightActiveToc();
  });

  header.append(title, toggle);
  tocElement.appendChild(header);

  if (collapsed) {
    return;
  }

  const list = document.createElement('ul');
  const minLevel = Math.min(...toc.map((entry) => entry.level));
  for (const entry of toc) {
    const item = document.createElement('li');
    item.className = `toc-item toc-level-${entry.level - minLevel}`;
    const link = document.createElement('a');
    link.textContent = entry.text;
    link.href = `#${entry.slug}`;
    link.dataset.slug = entry.slug;
    link.dataset.line = String(entry.line);
    item.appendChild(link);
    list.appendChild(item);
  }
  tocElement.appendChild(list);
}

function highlightActiveToc(): void {
  if (currentToc.length === 0) {
    return;
  }
  const line = lineForOffset(content.scrollTop + 8);
  let activeSlug = currentToc[0].slug;
  for (const entry of currentToc) {
    if (entry.line <= line) {
      activeSlug = entry.slug;
    } else {
      break;
    }
  }
  for (const link of tocElement.querySelectorAll<HTMLElement>('a')) {
    link.classList.toggle('active', link.dataset.slug === activeSlug);
  }
}

/** コードブロックにコピーボタンを付ける。 */
function decorateCodeBlocks(): void {
  for (const pre of content.querySelectorAll<HTMLElement>('pre.code-block')) {
    const button = document.createElement('button');
    button.className = 'copy-button';
    button.type = 'button';
    button.textContent = 'コピー';
    button.addEventListener('click', () => {
      const code = pre.querySelector('code')?.textContent ?? '';
      void navigator.clipboard.writeText(code).then(
        () => {
          button.textContent = 'コピーしました';
          setTimeout(() => (button.textContent = 'コピー'), 1200);
        },
        () => {
          button.textContent = 'コピーできません';
          setTimeout(() => (button.textContent = 'コピー'), 1200);
        }
      );
    });
    pre.appendChild(button);
  }
}

/**
 * ソース行ごとの代表ブロックを決める。
 * 同じ行から始まる要素が複数ある場合（ul と最初の li など）は、
 * その行の内容に最も近い「最も深い要素」を代表にする。
 */
function collectAnchorElements(): Map<number, HTMLElement> {
  const best = new Map<number, { element: HTMLElement; depth: number }>();
  for (const element of content.querySelectorAll<HTMLElement>('.doc [data-line]')) {
    const line = Number(element.getAttribute('data-line'));
    if (Number.isNaN(line)) {
      continue;
    }
    let depth = 0;
    for (let parent = element.parentElement; parent && parent !== content; parent = parent.parentElement) {
      depth++;
    }
    const previous = best.get(line);
    if (!previous || depth > previous.depth) {
      best.set(line, { element, depth });
    }
  }
  const result = new Map<number, HTMLElement>();
  for (const [line, entry] of best) {
    result.set(line, entry.element);
  }
  return result;
}

/** 指定行に代表ブロックが無いとき、その行を含む直前のブロックを返す。 */
function nearestAnchorLine(line: number): number | null {
  if (anchorElements.has(line)) {
    return line;
  }
  let candidate: number | null = null;
  for (const key of anchorElements.keys()) {
    if (key <= line && (candidate === null || key > candidate)) {
      candidate = key;
    }
  }
  return candidate;
}

function memosByLine(): Map<number, ResolvedMemo[]> {
  const grouped = new Map<number, ResolvedMemo[]>();
  for (const memo of memos) {
    if (memo.line === null) {
      continue;
    }
    const line = nearestAnchorLine(memo.line);
    if (line === null) {
      continue;
    }
    grouped.set(line, [...(grouped.get(line) ?? []), memo]);
  }
  return grouped;
}

/** マーカーは表やコードブロックの内側に入れられないため、content 上に絶対配置する。 */
function markerPosition(element: HTMLElement): { top: number; left: number } {
  const contentRect = content.getBoundingClientRect();
  const elementRect = element.getBoundingClientRect();
  const doc = content.querySelector('.doc');
  const docLeft = doc ? doc.getBoundingClientRect().left : elementRect.left;
  return {
    top: elementRect.top - contentRect.top + content.scrollTop,
    left: Math.max(2, docLeft - contentRect.left - 30),
  };
}

function renderMemoMarkers(): void {
  for (const marker of content.querySelectorAll('.memo-marker')) {
    marker.remove();
  }
  for (const highlighted of content.querySelectorAll('.has-memo')) {
    highlighted.classList.remove('has-memo');
  }

  const grouped = memosByLine();
  for (const [line, list] of grouped) {
    const element = anchorElements.get(line);
    if (!element) {
      continue;
    }
    element.classList.add('has-memo');

    const marker = document.createElement('button');
    marker.type = 'button';
    marker.className = 'memo-marker';
    marker.draggable = true;
    marker.dataset.line = String(line);
    marker.dataset.memoIds = list.map((memo) => memo.id).join(' ');
    marker.title =
      list.length > 1
        ? `メモ ${list.length} 件（ドラッグでまとめて移動）`
        : list[0].body.split('\n')[0];
    marker.textContent = list.length > 1 ? String(list.length) : '💬';

    const position = markerPosition(element);
    marker.style.top = `${position.top}px`;
    marker.style.left = `${position.left}px`;

    marker.addEventListener('click', (event) => {
      event.stopPropagation();
      openPopover(line);
    });
    marker.addEventListener('dragstart', (event) => {
      // マーカーは「この行のメモ」を表すので、掴んだら全件が一緒に動く
      draggingMemoIds = list.map((memo) => memo.id);
      document.body.classList.add('memo-dragging');
      event.dataTransfer?.setData('text/plain', draggingMemoIds.join(' '));
      if (event.dataTransfer) {
        event.dataTransfer.effectAllowed = 'move';
      }
    });
    content.appendChild(marker);
  }

  renderOrphans();
}

/** 本文の書き換えで対象を見失ったメモ。消さずにここへ退避し、ドラッグで付け直せる。 */
function renderOrphans(): void {
  const orphans = memos.filter((memo) => memo.line === null);
  orphansElement.textContent = '';
  if (orphans.length === 0) {
    orphansElement.hidden = true;
    return;
  }
  orphansElement.hidden = false;

  const collapsed = panelState.orphansCollapsed === true;
  orphansElement.classList.toggle('collapsed', collapsed);

  const title = document.createElement('button');
  title.type = 'button';
  title.className = 'orphans-title';
  title.setAttribute('aria-expanded', String(!collapsed));

  const caret = document.createElement('span');
  caret.className = 'orphans-caret';
  caret.textContent = collapsed ? '▶' : '▼';

  const label = document.createElement('span');
  label.textContent = collapsed
    ? `対象が見つからないメモ ${orphans.length} 件`
    : `対象が見つからないメモ ${orphans.length} 件（本文へドラッグすると付け直せます）`;

  title.append(caret, label);
  title.addEventListener('click', () => {
    patchState({ orphansCollapsed: !collapsed });
    renderOrphans();
  });
  orphansElement.appendChild(title);

  if (collapsed) {
    return;
  }

  const list = document.createElement('div');
  list.className = 'orphans-list';
  for (const memo of orphans) {
    const card = document.createElement('div');
    card.className = 'orphan-card';
    card.draggable = true;

    const body = document.createElement('div');
    body.className = 'orphan-body';
    body.textContent = memo.body;

    const source = document.createElement('div');
    source.className = 'orphan-source';
    source.textContent = `元の対象: ${memo.anchorText || '(空行)'}`;

    const remove = document.createElement('button');
    remove.type = 'button';
    remove.className = 'orphan-delete';
    remove.textContent = '削除';
    remove.addEventListener('click', () => {
      vscode.postMessage({ type: 'removeMemo', id: memo.id });
    });

    card.append(body, source, remove);
    card.addEventListener('dragstart', (event) => {
      draggingMemoIds = [memo.id];
      document.body.classList.add('memo-dragging');
      event.dataTransfer?.setData('text/plain', memo.id);
      if (event.dataTransfer) {
        event.dataTransfer.effectAllowed = 'move';
      }
    });
    list.appendChild(card);
  }
  orphansElement.appendChild(list);
}

function closePopover(): void {
  popover.hidden = true;
  popover.textContent = '';
  openPopoverLine = null;
}

function openPopover(line: number): void {
  const element = anchorElements.get(line);
  if (!element) {
    return;
  }
  openPopoverLine = line;
  popover.textContent = '';

  const heading = document.createElement('div');
  heading.className = 'memo-popover-heading';
  heading.textContent = (element.textContent ?? '').trim().slice(0, 40) || `${line + 1} 行目`;
  popover.appendChild(heading);

  for (const memo of memosByLine().get(line) ?? []) {
    popover.appendChild(buildMemoCard(memo));
  }

  popover.appendChild(buildNewMemoForm(line));

  popover.hidden = false;
  positionPopover(element);
  popover.querySelector('textarea')?.focus();
}

function buildMemoCard(memo: ResolvedMemo): HTMLElement {
  const card = document.createElement('div');
  card.className = 'memo-card';

  const textarea = document.createElement('textarea');
  textarea.value = memo.body;
  textarea.rows = Math.min(8, Math.max(2, memo.body.split('\n').length));

  const actions = document.createElement('div');
  actions.className = 'memo-actions';

  const save = document.createElement('button');
  save.type = 'button';
  save.className = 'memo-primary';
  save.textContent = '保存';
  save.addEventListener('click', () => {
    vscode.postMessage({ type: 'updateMemo', id: memo.id, body: textarea.value });
    closePopover();
  });

  const move = document.createElement('button');
  move.type = 'button';
  move.textContent = '移動';
  move.title = 'このメモだけを別の行へ移す';
  move.addEventListener('click', () => startMoveMode(memo.id));

  const remove = document.createElement('button');
  remove.type = 'button';
  remove.textContent = '削除';
  remove.addEventListener('click', () => {
    vscode.postMessage({ type: 'removeMemo', id: memo.id });
    closePopover();
  });

  actions.append(save, move, remove);
  card.append(textarea, actions);
  return card;
}

function buildNewMemoForm(line: number): HTMLElement {
  const form = document.createElement('div');
  form.className = 'memo-card memo-new';

  const textarea = document.createElement('textarea');
  textarea.rows = 3;
  textarea.placeholder = 'メモを入力（Cmd/Ctrl+Enter で追加）';

  const submit = () => {
    const body = textarea.value.trim();
    if (body.length === 0) {
      return;
    }
    vscode.postMessage({ type: 'addMemo', line, body });
    closePopover();
  };

  textarea.addEventListener('keydown', (event) => {
    if ((event.metaKey || event.ctrlKey) && event.key === 'Enter') {
      event.preventDefault();
      submit();
    }
  });

  const actions = document.createElement('div');
  actions.className = 'memo-actions';

  const add = document.createElement('button');
  add.type = 'button';
  add.className = 'memo-primary';
  add.textContent = '追加';
  add.addEventListener('click', submit);

  const cancel = document.createElement('button');
  cancel.type = 'button';
  cancel.textContent = '閉じる';
  cancel.addEventListener('click', closePopover);

  actions.append(add, cancel);
  form.append(textarea, actions);
  return form;
}

/**
 * 対象ブロックの直下に開く。左右に出すと目次や画面端に当たるため、
 * 本文の幅に沿って縦に開き、下が足りないときだけ上へ返す。
 */
function positionPopover(element: HTMLElement): void {
  const rect = element.getBoundingClientRect();
  const width = popover.offsetWidth;
  const height = popover.offsetHeight;
  const gap = 6;

  const left = Math.min(Math.max(8, rect.left), Math.max(8, window.innerWidth - width - 8));
  let top = rect.bottom + gap;
  if (top + height > window.innerHeight - 8) {
    top = rect.top - height - gap;
  }
  if (top < 8) {
    top = Math.max(8, window.innerHeight - height - 8);
  }

  popover.style.left = `${left}px`;
  popover.style.top = `${top}px`;
}

/** 中身を包むだけの要素。ここにポインタが乗っても、中の項目に出した＋を保つ。 */
const CONTAINER_TAGS = new Set(['UL', 'OL', 'BLOCKQUOTE', 'TABLE', 'THEAD', 'TBODY']);

/** ホバー中のブロックにだけ「＋」を出す。要素ごとにボタンを作らず 1 個を移動させる。 */
const addButton = document.createElement('button');
addButton.type = 'button';
addButton.className = 'memo-add';
addButton.textContent = '＋';
addButton.title = 'この行にメモを追加';
addButton.hidden = true;
addButton.addEventListener('click', (event) => {
  event.stopPropagation();
  const line = Number(addButton.dataset.line);
  if (!Number.isNaN(line)) {
    openPopover(line);
  }
});

function showAddButtonFor(element: HTMLElement, line: number, pointerY: number): void {
  if (memosByLine().has(line)) {
    addButton.hidden = true;
    return;
  }
  const position = markerPosition(element);
  const contentRect = content.getBoundingClientRect();
  const height = element.getBoundingClientRect().height;

  // ポインタと同じ高さに出す。ブロックが縦に長いとき、真横に無いと
  // ＋へ向かう途中で別のブロックに入ってしまうため。
  const pointerTop = pointerY - contentRect.top + content.scrollTop - 12;
  const top = Math.min(Math.max(pointerTop, position.top), position.top + Math.max(0, height - 24));

  addButton.dataset.line = String(line);
  addButton.style.top = `${top}px`;
  addButton.style.left = `${position.left}px`;
  addButton.hidden = false;
  if (addButton.parentElement !== content) {
    content.appendChild(addButton);
  }
}

/** 表を横スクロールできる入れ物で包む。列数が多い表でも本文の幅を崩さない。 */
function wrapTables(): void {
  for (const table of content.querySelectorAll<HTMLElement>('.doc table')) {
    if (table.parentElement?.classList.contains('table-scroll')) {
      continue;
    }
    const wrapper = document.createElement('div');
    wrapper.className = 'table-scroll';
    table.parentElement?.insertBefore(wrapper, table);
    wrapper.appendChild(table);
  }
}

/**
 * ファイルへのリンクに、右クリックメニュー（リンク先を新しいタブで開く）用の値を付ける。
 * VS Code は、右クリックした要素と親要素の data-vscode-context をまとめてコマンドに渡す。
 * 外部サイトへのリンクには付けない。
 */
function decorateLinks(): void {
  for (const anchor of content.querySelectorAll<HTMLAnchorElement>('.doc a[href]')) {
    const href = anchor.getAttribute('href') ?? '';
    if (href.length === 0 || /^(https?|mailto):/i.test(href)) {
      continue;
    }
    anchor.dataset.vscodeContext = JSON.stringify({ webviewSection: 'link', href });
  }
}

function updateContent(html: string, toc: TocEntry[]): void {
  const previousLine = lineOffsets.length > 0 ? lineForOffset(content.scrollTop) : 0;
  closePopover();
  hideLinkTip();
  content.innerHTML = `<div class="doc">${html}</div>`;
  content.appendChild(addButton);
  addButton.hidden = true;
  decorateCodeBlocks();
  decorateLinks();
  wrapTables();
  buildToc(toc);
  rebuildLineOffsets();
  anchorElements = collectAnchorElements();
  renderMemoMarkers();
  if (previousLine > 0) {
    suppressScrollReportUntil = Date.now() + 200;
    content.scrollTop = offsetForLine(previousLine);
  }
  highlightActiveToc();
}

/** 「#見出し」のリンク先へスクロールする。GitHub 流に書かれたアンカーも探す。 */
function scrollToFragment(encoded: string): void {
  let fragment = encoded;
  try {
    fragment = decodeURIComponent(encoded);
  } catch {
    // 壊れたエンコードはそのまま id として探す
  }
  revealFragment(fragment);
}

/** デコード済みの見出し名（または HTML の id）の位置へスクロールする。 */
function revealFragment(fragment: string): void {
  // 見出しを先に探し、無ければ本文に直接書かれた HTML の id / name を探す。
  // 本文の中に限るのは、プレビューの枠（id="content" など）に飛ばないようにするため
  const heading = findHeading(currentToc, fragment);
  const id = CSS.escape(heading ? heading.slug : fragment);
  const target = content.querySelector(`.doc [id="${id}"], .doc a[name="${id}"]`);
  target?.scrollIntoView({ block: 'start' });
}

/**
 * リンクにポインタを乗せたら、行き先のパスをリンクの直下に出す。
 * 文章の上をポインタが通り過ぎるたびに出ないよう、少し止まってから出す。
 * パスの解決とファイルの有無は拡張機能側で調べる（WebView からはファイルを見られないため）。
 */
const LINK_TIP_DELAY_MS = 300;
let hoveredLink: HTMLAnchorElement | null = null;
let hoveredLinkPointerY = 0;
let linkTipTimer: number | undefined;
/** 古い問い合わせの返事で上書きしないよう、問い合わせごとに番号を振る */
let linkTipRequestId = 0;

function hideLinkTip(): void {
  if (linkTipTimer !== undefined) {
    clearTimeout(linkTipTimer);
    linkTipTimer = undefined;
  }
  hoveredLink = null;
  linkTipRequestId++;
  linkTip.hidden = true;
}

function showLinkTip(id: number, label: string, problem: string | null): void {
  if (id !== linkTipRequestId || !hoveredLink) {
    return;
  }
  linkTip.textContent = '';
  const pathLine = document.createElement('div');
  pathLine.className = 'link-tip-path';
  pathLine.textContent = label;
  linkTip.appendChild(pathLine);
  if (problem) {
    const problemLine = document.createElement('div');
    problemLine.className = 'link-tip-problem';
    problemLine.textContent = `⚠ ${problem}`;
    linkTip.appendChild(problemLine);
  }
  linkTip.hidden = false;
  positionLinkTip(hoveredLink, hoveredLinkPointerY);
}

/**
 * リンクの行の直下に出し、下が足りないときだけ上へ返す。
 * 折り返したリンクは、ポインタが乗っている行を基準にする。
 */
function positionLinkTip(anchor: HTMLElement, pointerY: number): void {
  const rects = Array.from(anchor.getClientRects());
  const rect =
    rects.find((candidate) => pointerY >= candidate.top && pointerY <= candidate.bottom) ??
    rects[0] ??
    anchor.getBoundingClientRect();
  const width = linkTip.offsetWidth;
  const height = linkTip.offsetHeight;
  const gap = 4;

  const left = Math.min(Math.max(8, rect.left), Math.max(8, window.innerWidth - width - 8));
  let top = rect.bottom + gap;
  if (top + height > window.innerHeight - 8) {
    top = Math.max(8, rect.top - height - gap);
  }
  linkTip.style.left = `${left}px`;
  linkTip.style.top = `${top}px`;
}

content.addEventListener('mouseover', (event) => {
  const anchor = (event.target as Element | null)?.closest?.('.doc a[href]') ?? null;
  if (anchor === hoveredLink) {
    return;
  }
  hideLinkTip();
  if (!(anchor instanceof HTMLAnchorElement) || pendingMoveId !== null || draggingMemoIds.length > 0) {
    return;
  }
  const href = anchor.getAttribute('href') ?? '';
  hoveredLink = anchor;
  hoveredLinkPointerY = event.clientY;
  const id = linkTipRequestId;
  linkTipTimer = window.setTimeout(() => {
    linkTipTimer = undefined;
    vscode.postMessage({ type: 'describeLink', id, href });
  }, LINK_TIP_DELAY_MS);
});

// 右クリックメニューと重ならないよう、行き先の表示を消す。
// preventDefault すると VS Code のメニューが出なくなるので、消すだけにする
content.addEventListener('contextmenu', hideLinkTip);

content.addEventListener('mouseout', (event) => {
  if (!hoveredLink) {
    return;
  }
  // リンクの中の <code> などへ移っただけなら出したままにする
  const next = event.relatedTarget as Node | null;
  if (next && hoveredLink.contains(next)) {
    return;
  }
  hideLinkTip();
});

function clearDrag(): void {
  draggingMemoIds = [];
  dropTarget?.classList.remove('memo-drop-target');
  dropTarget = null;
  document.body.classList.remove('memo-dragging');
}

/** 1 件だけを移す操作。ポップアップを閉じ、次にクリックされた行へ移す。 */
function startMoveMode(id: string): void {
  pendingMoveId = id;
  closePopover();
  document.body.classList.add('memo-moving');
  moveHint.textContent = 'メモの移動先の行をクリックしてください（Esc で中止）';
  moveHint.hidden = false;
}

function endMoveMode(): void {
  pendingMoveId = null;
  document.body.classList.remove('memo-moving');
  moveHint.hidden = true;
  dropTarget?.classList.remove('memo-drop-target');
  dropTarget = null;
}

function highlightBlock(block: HTMLElement | null): void {
  if (dropTarget === block) {
    return;
  }
  dropTarget?.classList.remove('memo-drop-target');
  dropTarget = block;
  block?.classList.add('memo-drop-target');
}

content.addEventListener('scroll', () => {
  highlightActiveToc();
  hideLinkTip();
  if (openPopoverLine !== null) {
    closePopover();
  }
  addButton.hidden = true;
  if (!scrollSyncEnabled || Date.now() < suppressScrollReportUntil) {
    return;
  }
  vscode.postMessage({ type: 'scrolled', line: lineForOffset(content.scrollTop) });
});

// 移動モード中のクリックは、リンク処理より先に横取りする
content.addEventListener(
  'click',
  (event) => {
    if (pendingMoveId === null) {
      return;
    }
    event.preventDefault();
    event.stopPropagation();
    const block = (event.target as HTMLElement | null)?.closest<HTMLElement>('.doc [data-line]');
    if (block) {
      const anchorLine = nearestAnchorLine(Number(block.getAttribute('data-line')));
      if (anchorLine !== null) {
        vscode.postMessage({ type: 'moveMemo', ids: [pendingMoveId], line: anchorLine });
      }
    }
    endMoveMode();
  },
  true
);

/** ポインタの高さにあるブロックを探す。本文の外（左余白）にいるときに使う。 */
function anchorAtPointer(clientY: number): { line: number; element: HTMLElement } | null {
  let best: { line: number; element: HTMLElement; height: number } | null = null;
  for (const [line, element] of anchorElements) {
    const rect = element.getBoundingClientRect();
    if (clientY < rect.top || clientY > rect.bottom) {
      continue;
    }
    // 入れ子のリストでは親子の範囲が重なるので、内側（背の低いほう）を採る
    if (!best || rect.height < best.height) {
      best = { line, element, height: rect.height };
    }
  }
  return best ? { line: best.line, element: best.element } : null;
}

function updateAddButton(event: MouseEvent): void {
  if (pendingMoveId !== null) {
    highlightBlock((event.target as HTMLElement | null)?.closest<HTMLElement>('.doc [data-line]') ?? null);
    return;
  }
  if (draggingMemoIds.length > 0) {
    return;
  }
  const target = event.target as HTMLElement | null;
  if (!target || target.closest('.memo-marker, .memo-add')) {
    return;
  }

  const block = target.closest<HTMLElement>('.doc [data-line]');
  // ul や blockquote のような入れ物は、最初の項目と同じ行番号を持ちながら
  // 項目の左右にはみ出している。そこを本文として扱うと、2 番目以降の項目から
  // ＋へ向かう途中で対象が 1 番目に戻ってしまう。
  // （子を持つかどうかで判定すると、入れ子のあるリスト項目まで対象外になる）
  if (block && !CONTAINER_TAGS.has(block.tagName)) {
    const line = Number(block.getAttribute('data-line'));
    const anchorLine = nearestAnchorLine(line);
    const anchor = anchorLine === null ? null : anchorElements.get(anchorLine);
    if (anchor && anchorLine !== null) {
      showAddButtonFor(anchor, anchorLine, event.clientY);
    }
    return;
  }

  // 本文の外。＋が置いてある左余白なら、その高さの行を対象にする。
  // 一度テキストの上を通らないと＋が出ない、という手間をなくすため。
  const doc = content.querySelector('.doc');
  if (!doc || event.clientX > doc.getBoundingClientRect().left) {
    return;
  }
  const found = anchorAtPointer(event.clientY);
  if (found) {
    showAddButtonFor(found.element, found.line, event.clientY);
  }
}

// mouseover だと要素をまたいだ時しか発火せず、余白の中を上下に動いても追従しない。
// mousemove を 1 フレームに 1 回だけ処理する。
let pendingPointerEvent: MouseEvent | null = null;
let pointerFrameScheduled = false;
content.addEventListener('mousemove', (event) => {
  pendingPointerEvent = event;
  if (pointerFrameScheduled) {
    return;
  }
  pointerFrameScheduled = true;
  requestAnimationFrame(() => {
    pointerFrameScheduled = false;
    const latest = pendingPointerEvent;
    pendingPointerEvent = null;
    if (latest) {
      updateAddButton(latest);
    }
  });
});

// プレビュー領域の外へ出たときだけ引っ込める
content.addEventListener('mouseleave', () => {
  addButton.hidden = true;
  hideLinkTip();
});

content.addEventListener('click', (event) => {
  const anchor = (event.target as HTMLElement | null)?.closest('a');
  if (!(anchor instanceof HTMLAnchorElement)) {
    return;
  }
  const href = anchor.getAttribute('href');
  if (!href) {
    return;
  }
  event.preventDefault();
  hideLinkTip();
  if (href.startsWith('#')) {
    scrollToFragment(href.slice(1));
    return;
  }
  vscode.postMessage({ type: 'openLink', href });
});

tocElement.addEventListener('click', (event) => {
  const anchor = (event.target as HTMLElement | null)?.closest('a');
  if (!(anchor instanceof HTMLAnchorElement)) {
    return;
  }
  event.preventDefault();
  const slug = anchor.dataset.slug;
  if (slug) {
    document.getElementById(slug)?.scrollIntoView({ block: 'start' });
  }
});

document.addEventListener('dragover', (event) => {
  if (draggingMemoIds.length === 0) {
    return;
  }
  const block = (event.target as HTMLElement | null)?.closest?.<HTMLElement>('.doc [data-line]');
  if (!block) {
    return;
  }
  event.preventDefault();
  if (event.dataTransfer) {
    event.dataTransfer.dropEffect = 'move';
  }
  highlightBlock(block);
});

document.addEventListener('drop', (event) => {
  if (draggingMemoIds.length === 0 || !dropTarget) {
    clearDrag();
    return;
  }
  event.preventDefault();
  const line = Number(dropTarget.getAttribute('data-line'));
  const anchorLine = nearestAnchorLine(line);
  if (!Number.isNaN(line) && anchorLine !== null) {
    vscode.postMessage({ type: 'moveMemo', ids: draggingMemoIds, line: anchorLine });
  }
  clearDrag();
});

document.addEventListener('dragend', clearDrag);

document.addEventListener('click', (event) => {
  const target = event.target as HTMLElement | null;
  if (openPopoverLine !== null && target && !popover.contains(target) && !target.closest('.memo-marker')) {
    closePopover();
  }
});

document.addEventListener('keydown', (event) => {
  if (event.key !== 'Escape') {
    return;
  }
  if (pendingMoveId !== null) {
    endMoveMode();
    return;
  }
  if (openPopoverLine !== null) {
    closePopover();
  }
});

window.addEventListener('resize', () => {
  rebuildLineOffsets();
  anchorElements = collectAnchorElements();
  renderMemoMarkers();
  closePopover();
});

window.addEventListener('message', (event: MessageEvent) => {
  const message = event.data;
  switch (message?.type) {
    case 'settings':
      applyThemeColors(message.colors ?? null);
      applySettings(message.settings, message.dark);
      rebuildLineOffsets();
      anchorElements = collectAnchorElements();
      renderMemoMarkers();
      break;
    case 'update':
      updateContent(message.html, message.toc);
      break;
    case 'memos':
      memos = message.memos as ResolvedMemo[];
      renderMemoMarkers();
      break;
    case 'scrollToLine':
      if (!scrollSyncEnabled) {
        break;
      }
      suppressScrollReportUntil = Date.now() + 200;
      content.scrollTop = offsetForLine(message.line);
      break;
    case 'documentUri':
      patchState({ uri: message.uri, keepAlive: message.keepAlive === true });
      // どのプレビューで右クリックされたかを、メニューのコマンドに伝える
      document.body.dataset.vscodeContext = JSON.stringify({ previewId: message.previewId });
      break;
    case 'revealFragment':
      revealFragment(message.fragment);
      break;
    case 'linkInfo':
      showLinkTip(message.id, message.label, message.problem ?? null);
      break;
  }
});

vscode.postMessage({ type: 'ready' });
