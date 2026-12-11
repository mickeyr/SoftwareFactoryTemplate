import { fetchJobDiff, safeExternalUrl } from './api.js';
import { appendToFeedback, setReviewedDiffSha } from './inspector.js';

export const DIFF_MODE_KEY = 'factory-dashboard-diff-mode';

const SHA_40_RE = /^[0-9a-f]{40}$/i;

const diffCache = new Map(); // jobId -> { versionKey, status, data, error, reqSeq }
const diffUiState = new Map(); // jobId -> { selectedPath, highlight, pendingScroll }
const activeMounts = new Map(); // jobId -> { container, job, state, announce }

let memoryDiffMode = 'unified';
let globalReqSeq = 0;

function readStoredDiffMode() {
  try {
    if (typeof localStorage !== 'undefined' && localStorage !== null) {
      const saved = localStorage.getItem(DIFF_MODE_KEY);
      if (saved === 'unified' || saved === 'split') return saved;
    }
  } catch {
    // Ignore storage access errors.
  }
  return memoryDiffMode;
}

function writeStoredDiffMode(mode) {
  memoryDiffMode = mode;
  try {
    if (typeof localStorage !== 'undefined' && localStorage !== null) {
      localStorage.setItem(DIFF_MODE_KEY, mode);
    }
  } catch {
    // Ignore storage quota / blocked storage errors.
  }
}

export function getDiffMode() {
  return readStoredDiffMode();
}

export function setDiffMode(mode) {
  if (mode !== 'unified' && mode !== 'split') return getDiffMode();
  writeStoredDiffMode(mode);
  return mode;
}

export function clearDiffCache(jobId = null) {
  if (jobId) {
    diffCache.delete(jobId);
    diffUiState.delete(jobId);
    activeMounts.delete(jobId);
  } else {
    diffCache.clear();
    diffUiState.clear();
    activeMounts.clear();
  }
}

export function normalizeDiffPath(path) {
  if (typeof path !== 'string') return '';
  return path.trim().replace(/^\.\//, '');
}

export function buildPrFilesUrl(prUrl) {
  const safe = safeExternalUrl(prUrl);
  if (!safe) return null;
  try {
    const parsed = new URL(safe);
    const cleanedPath = parsed.pathname.replace(/\/+$/, '');
    parsed.pathname = cleanedPath.endsWith('/files') ? cleanedPath : `${cleanedPath}/files`;
    parsed.hash = '';
    return parsed.href;
  } catch {
    return safe;
  }
}

export function statusMeta(status) {
  switch (status) {
    case 'added':
      return { code: 'A', label: 'Added', cls: 'is-added' };
    case 'deleted':
      return { code: 'D', label: 'Deleted', cls: 'is-deleted' };
    case 'renamed':
      return { code: 'R', label: 'Renamed', cls: 'is-renamed' };
    default:
      return { code: 'M', label: 'Modified', cls: 'is-modified' };
  }
}

export function diffVersionKey(job) {
  if (!job || typeof job !== 'object') return '';
  return [
    job.id || '',
    job.stage || '',
    job.round ?? 0,
    job.pr ?? '',
    job.ended || '',
  ].join('|');
}

export function buildSplitRows(lines) {
  const list = Array.isArray(lines) ? lines : [];
  const rows = [];
  let i = 0;

  while (i < list.length) {
    const line = list[i];
    if (!line || line.type === 'ctx') {
      if (line) rows.push({ left: line, right: line });
      i += 1;
      continue;
    }

    const dels = [];
    const adds = [];

    if (line.type === 'del') {
      while (i < list.length && list[i]?.type === 'del') {
        dels.push(list[i]);
        i += 1;
      }
      while (i < list.length && list[i]?.type === 'add') {
        adds.push(list[i]);
        i += 1;
      }
    } else if (line.type === 'add') {
      while (i < list.length && list[i]?.type === 'add') {
        adds.push(list[i]);
        i += 1;
      }
    } else {
      i += 1;
      continue;
    }

    const len = Math.max(dels.length, adds.length);
    for (let k = 0; k < len; k += 1) {
      rows.push({
        left: k < dels.length ? dels[k] : null,
        right: k < adds.length ? adds[k] : null,
      });
    }
  }

  return rows;
}

export function findMatchingFile(files, targetPath) {
  const list = Array.isArray(files) ? files : [];
  const norm = normalizeDiffPath(targetPath);
  if (!norm) return null;
  const exact = list.find((f) => normalizeDiffPath(f?.path) === norm);
  if (exact) return exact;
  return list.find((f) => f?.old_path && normalizeDiffPath(f.old_path) === norm) || null;
}

function fileMatchesHighlight(file, highlight) {
  if (!file || !highlight) return false;
  const target = normalizeDiffPath(highlight.path);
  if (!target) return false;
  if (normalizeDiffPath(file.path) === target) return true;
  if (file.old_path && normalizeDiffPath(file.old_path) === target) return true;
  return false;
}

export function resolveHighlightSide(file, highlight) {
  if (!fileMatchesHighlight(file, highlight)) return null;
  const start = Number(highlight.start);
  const end = Number(highlight.end);
  if (!Number.isInteger(start) || !Number.isInteger(end) || start <= 0 || end < start) {
    return null;
  }
  if (file.status === 'deleted') return 'old';

  const hunks = Array.isArray(file.hunks) ? file.hunks : [];
  let hasNewMatch = false;
  let hasOldMatch = false;

  for (const hunk of hunks) {
    for (const line of hunk?.lines || []) {
      if (typeof line?.new_no === 'number' && line.new_no >= start && line.new_no <= end) {
        hasNewMatch = true;
        break;
      }
      if (typeof line?.old_no === 'number' && line.old_no >= start && line.old_no <= end) {
        hasOldMatch = true;
      }
    }
    if (hasNewMatch) break;
  }

  if (hasNewMatch) return 'new';
  if (hasOldMatch) return 'old';
  return 'new';
}

export function isLineHighlighted(line, side, highlight) {
  if (!line || !side || !highlight) return false;
  const start = Number(highlight.start);
  const end = Number(highlight.end);
  if (!Number.isInteger(start) || !Number.isInteger(end) || start <= 0 || end < start) {
    return false;
  }
  const num = side === 'old' ? line.old_no : line.new_no;
  return typeof num === 'number' && num >= start && num <= end;
}

export function formatLineQuote(filePath, line) {
  if (typeof filePath !== 'string' || !filePath.trim() || !line || typeof line !== 'object') {
    return null;
  }
  const lineNo = line.new_no ?? line.old_no;
  if (typeof lineNo !== 'number' || !Number.isInteger(lineNo) || lineNo <= 0) {
    return null;
  }
  return `\`${filePath}:${lineNo}\`: `;
}

function prefersReducedMotion() {
  if (typeof window === 'undefined' || typeof window.matchMedia !== 'function') return false;
  return window.matchMedia('(prefers-reduced-motion: reduce)').matches;
}

function hasActiveTextSelection() {
  if (typeof window === 'undefined' || typeof window.getSelection !== 'function') return false;
  const sel = window.getSelection();
  return Boolean(sel && sel.toString().length > 0);
}

function getUiState(jobId) {
  let ui = diffUiState.get(jobId);
  if (!ui) {
    ui = { selectedPath: null, highlight: null, pendingScroll: false, scrollSeq: 0 };
    diffUiState.set(jobId, ui);
  }
  return ui;
}

function syncReviewedSha(jobId, data) {
  const rawSha = typeof data?.head_sha === 'string' ? data.head_sha.trim() : '';
  if (rawSha && SHA_40_RE.test(rawSha)) {
    setReviewedDiffSha(jobId, rawSha);
  } else {
    setReviewedDiffSha(jobId, null);
  }
}

function rerenderIfMounted(jobId) {
  const mount = activeMounts.get(jobId);
  if (!mount || !mount.container) return;
  if (typeof document !== 'undefined' && !document.contains(mount.container)) {
    activeMounts.delete(jobId);
    return;
  }
  renderDiffInternal(mount.container, mount.job, mount.state, mount.announce, { skipFetch: true });
}

async function loadDiff(
  job,
  versionKey,
  { force = false, notifyLoading = true, fetcher = fetchJobDiff } = {}
) {
  const jobId = job.id;
  const existing = diffCache.get(jobId);
  if (!force && existing && existing.versionKey === versionKey) {
    if (existing.status === 'loading' || existing.status === 'loaded') {
      return existing;
    }
  }

  const reqSeq = ++globalReqSeq;
  const entry = {
    versionKey,
    status: 'loading',
    data: existing?.data || null,
    error: null,
    reqSeq,
  };
  diffCache.set(jobId, entry);
  if (notifyLoading) {
    rerenderIfMounted(jobId);
  }

  try {
    const data = await fetcher(jobId);
    const current = diffCache.get(jobId);
    if (!current || current.reqSeq !== reqSeq) return current;

    current.status = 'loaded';
    current.data = data;
    current.error = null;

    syncReviewedSha(jobId, data);

    const ui = getUiState(jobId);
    const files = Array.isArray(data?.files) ? data.files : [];
    if (!ui.selectedPath || !files.some((f) => f.path === ui.selectedPath)) {
      ui.selectedPath = files[0]?.path || null;
    }

    rerenderIfMounted(jobId);
    return current;
  } catch (err) {
    const current = diffCache.get(jobId);
    if (!current || current.reqSeq !== reqSeq) return current;

    current.status = 'error';
    current.error = err instanceof Error ? err.message : String(err);
    rerenderIfMounted(jobId);
    return current;
  }
}

function splitPathParts(filePath) {
  const idx = filePath.lastIndexOf('/');
  if (idx === -1) return { dir: '', base: filePath };
  return { dir: filePath.slice(0, idx + 1), base: filePath.slice(idx + 1) };
}

function createPrFilesLink(job, label) {
  const url = buildPrFilesUrl(job?.pr_url);
  if (!url) return null;
  const a = document.createElement('a');
  a.href = url;
  a.target = '_blank';
  a.rel = 'noopener noreferrer';
  a.textContent = label;
  return a;
}

function buildReadOnlyDiffView(job) {
  const wrap = document.createElement('div');
  wrap.className = 'diff-readonly-wrap';

  const callout = document.createElement('section');
  callout.className = 'callout callout-notice';

  const title = document.createElement('h3');
  title.className = 'callout-title';
  title.textContent = 'Diff (Read-only mode)';
  callout.appendChild(title);

  const p = document.createElement('p');
  p.className = 'diff-readonly-text';
  p.appendChild(
    document.createTextNode(
      'The integrated diff viewer runs in local mode (factory/bin/store local). '
    )
  );

  const link = createPrFilesLink(job, job?.pr ? `View PR #${job.pr} Files ↗` : 'View PR Files ↗');
  if (link) {
    p.appendChild(link);
  } else {
    p.appendChild(document.createTextNode('Open the pull request on your forge to inspect file changes.'));
  }

  callout.appendChild(p);
  wrap.appendChild(callout);
  return wrap;
}

function createLineQuoteHandler(filePath, line, announce) {
  return () => {
    const snippet = formatLineQuote(filePath, line);
    if (!snippet) return;
    const ok = appendToFeedback(snippet);
    if (ok && typeof announce === 'function') {
      const lineNo = line.new_no ?? line.old_no;
      announce(`Quoted ${filePath}:${lineNo} in feedback`, 'polite');
    }
  };
}

function renderUnifiedTable(file, highlight, canQuote, announce) {
  const table = document.createElement('table');
  table.className = 'diff-table diff-table-unified';
  table.setAttribute('aria-label', `Unified diff for ${file.path}`);

  const tbody = document.createElement('tbody');
  const hlSide = resolveHighlightSide(file, highlight);

  for (const hunk of file.hunks || []) {
    const hunkTr = document.createElement('tr');
    hunkTr.className = 'diff-hunk-row';
    const hunkTd = document.createElement('td');
    hunkTd.colSpan = 4;
    hunkTd.className = 'diff-hunk-cell';
    hunkTd.textContent = hunk.header || '@@';
    hunkTr.appendChild(hunkTd);
    tbody.appendChild(hunkTr);

    for (const line of hunk.lines || []) {
      const tr = document.createElement('tr');
      const highlighted = isLineHighlighted(line, hlSide, highlight);
      tr.className = `diff-line diff-line-${line.type || 'ctx'}${highlighted ? ' is-highlighted' : ''}${canQuote ? ' is-quotable' : ''}`;
      if (typeof line.old_no === 'number') tr.dataset.oldNo = String(line.old_no);
      if (typeof line.new_no === 'number') tr.dataset.newNo = String(line.new_no);

      const quoteLine = canQuote ? createLineQuoteHandler(file.path, line, announce) : null;
      const quoteNo = line.new_no ?? line.old_no;

      const oldTd = document.createElement('td');
      oldTd.className = 'diff-num diff-num-old';

      const newTd = document.createElement('td');
      newTd.className = 'diff-num diff-num-new';

      const makeQuoteBtn = (displayNum) => {
        const btn = document.createElement('button');
        btn.type = 'button';
        btn.className = 'diff-quote-btn';
        btn.setAttribute('aria-label', `Quote ${file.path}:${quoteNo} in feedback`);
        btn.title = `Quote ${file.path}:${quoteNo} in feedback`;
        btn.textContent = String(displayNum);
        btn.addEventListener('click', (event) => {
          event.stopPropagation();
          quoteLine();
        });
        return btn;
      };

      if (canQuote && typeof quoteNo === 'number') {
        if (typeof line.new_no === 'number') {
          oldTd.textContent = typeof line.old_no === 'number' ? String(line.old_no) : '';
          newTd.appendChild(makeQuoteBtn(line.new_no));
        } else if (typeof line.old_no === 'number') {
          oldTd.appendChild(makeQuoteBtn(line.old_no));
        }
      } else {
        oldTd.textContent = typeof line.old_no === 'number' ? String(line.old_no) : '';
        newTd.textContent = typeof line.new_no === 'number' ? String(line.new_no) : '';
      }

      const signTd = document.createElement('td');
      signTd.className = 'diff-sign';
      signTd.setAttribute('aria-hidden', 'true');
      signTd.textContent = line.type === 'add' ? '+' : line.type === 'del' ? '−' : ' ';

      const codeTd = document.createElement('td');
      codeTd.className = 'diff-code';
      const codeSpan = document.createElement('span');
      codeSpan.className = 'diff-code-text';
      codeSpan.textContent = typeof line.text === 'string' ? line.text : '';
      codeTd.appendChild(codeSpan);

      if (quoteLine) {
        tr.addEventListener('click', (event) => {
          if (event.target?.closest?.('button, a')) return;
          if (hasActiveTextSelection()) return;
          quoteLine();
        });
      }

      tr.appendChild(oldTd);
      tr.appendChild(newTd);
      tr.appendChild(signTd);
      tr.appendChild(codeTd);
      tbody.appendChild(tr);
    }
  }

  table.appendChild(tbody);
  return table;
}

function appendSplitSideCells(tr, file, line, sideKey, highlighted, canQuote, announce) {
  if (!line) {
    const emptyNum = document.createElement('td');
    emptyNum.className = `diff-num diff-cell-empty diff-side-${sideKey}`;
    const emptySign = document.createElement('td');
    emptySign.className = `diff-sign diff-cell-empty diff-side-${sideKey}`;
    const emptyCode = document.createElement('td');
    emptyCode.className = `diff-code diff-cell-empty diff-side-${sideKey}`;
    tr.appendChild(emptyNum);
    tr.appendChild(emptySign);
    tr.appendChild(emptyCode);
    return;
  }

  const lineType = line.type || 'ctx';
  const displayNo = sideKey === 'left' ? line.old_no : line.new_no;
  const quoteNo = line.new_no ?? line.old_no;
  const quoteLine = canQuote ? createLineQuoteHandler(file.path, line, announce) : null;
  const stateCls = `diff-side-${sideKey} diff-cell-${lineType}${highlighted ? ' is-highlighted' : ''}${canQuote ? ' is-quotable' : ''}`;

  const numTd = document.createElement('td');
  numTd.className = `diff-num ${stateCls}`;
  if (typeof displayNo === 'number') {
    numTd.dataset[sideKey === 'left' ? 'oldNo' : 'newNo'] = String(displayNo);
  }

  if (canQuote && typeof quoteNo === 'number') {
    const btn = document.createElement('button');
    btn.type = 'button';
    btn.className = 'diff-quote-btn';
    btn.setAttribute('aria-label', `Quote ${file.path}:${quoteNo} in feedback`);
    btn.title = `Quote ${file.path}:${quoteNo} in feedback`;
    btn.textContent = typeof displayNo === 'number' ? String(displayNo) : '';
    btn.addEventListener('click', (event) => {
      event.stopPropagation();
      quoteLine();
    });
    numTd.appendChild(btn);
  } else {
    numTd.textContent = typeof displayNo === 'number' ? String(displayNo) : '';
  }

  const signTd = document.createElement('td');
  signTd.className = `diff-sign ${stateCls}`;
  signTd.setAttribute('aria-hidden', 'true');
  signTd.textContent = lineType === 'add' ? '+' : lineType === 'del' ? '−' : ' ';

  const codeTd = document.createElement('td');
  codeTd.className = `diff-code ${stateCls}`;
  const codeSpan = document.createElement('span');
  codeSpan.className = 'diff-code-text';
  codeSpan.textContent = typeof line.text === 'string' ? line.text : '';
  codeTd.appendChild(codeSpan);

  if (quoteLine) {
    const onSideClick = (event) => {
      if (event.target?.closest?.('button, a')) return;
      if (hasActiveTextSelection()) return;
      quoteLine();
    };
    numTd.addEventListener('click', onSideClick);
    signTd.addEventListener('click', onSideClick);
    codeTd.addEventListener('click', onSideClick);
  }

  tr.appendChild(numTd);
  tr.appendChild(signTd);
  tr.appendChild(codeTd);
}

function renderSplitTable(file, highlight, canQuote, announce) {
  const table = document.createElement('table');
  table.className = 'diff-table diff-table-split';
  table.setAttribute('aria-label', `Split diff for ${file.path}`);

  const colgroup = document.createElement('colgroup');
  for (const cls of [
    'diff-col-num',
    'diff-col-sign',
    'diff-col-code',
    'diff-col-num',
    'diff-col-sign',
    'diff-col-code',
  ]) {
    const col = document.createElement('col');
    col.className = cls;
    colgroup.appendChild(col);
  }
  table.appendChild(colgroup);

  const tbody = document.createElement('tbody');
  const hlSide = resolveHighlightSide(file, highlight);

  for (const hunk of file.hunks || []) {
    const hunkTr = document.createElement('tr');
    hunkTr.className = 'diff-hunk-row';
    const hunkTd = document.createElement('td');
    hunkTd.colSpan = 6;
    hunkTd.className = 'diff-hunk-cell';
    hunkTd.textContent = hunk.header || '@@';
    hunkTr.appendChild(hunkTd);
    tbody.appendChild(hunkTr);

    const splitRows = buildSplitRows(hunk.lines || []);
    for (const row of splitRows) {
      const tr = document.createElement('tr');
      tr.className = 'diff-split-row';

      const rightHl = row.right && isLineHighlighted(row.right, hlSide, highlight);
      const leftHl =
        row.left &&
        (hlSide === 'old'
          ? isLineHighlighted(row.left, 'old', highlight)
          : row.left.type === 'ctx' && isLineHighlighted(row.left, 'new', highlight));

      appendSplitSideCells(tr, file, row.left, 'left', Boolean(leftHl), canQuote, announce);
      appendSplitSideCells(tr, file, row.right, 'right', Boolean(rightHl), canQuote, announce);
      tbody.appendChild(tr);
    }
  }

  table.appendChild(tbody);
  return table;
}

function computeDiffRenderSig(job, state, entry, ui, mode) {
  return JSON.stringify({
    writable: Boolean(state?.capabilities?.writable),
    jobId: job.id,
    stage: job.stage,
    pr: job.pr ?? null,
    prUrl: job.pr_url || '',
    status: entry?.status || 'idle',
    reqSeq: entry?.reqSeq || 0,
    error: entry?.error || '',
    mode,
    selectedPath: ui.selectedPath || '',
    highlight: ui.highlight || null,
    scrollSeq: ui.scrollSeq || 0,
  });
}

function renderDiffInternal(container, job, state, announce, { skipFetch = false } = {}) {
  const writable = Boolean(state?.capabilities?.writable);
  const mode = getDiffMode();
  const ui = getUiState(job.id);

  activeMounts.set(job.id, { container, job, state, announce });

  if (!writable) {
    const roSig = JSON.stringify({ ro: true, id: job.id, pr: job.pr ?? null, prUrl: job.pr_url || '' });
    if (container._diffRenderSig === roSig && container.childNodes.length > 0) return;
    container._diffRenderSig = roSig;
    container.replaceChildren(buildReadOnlyDiffView(job));
    return;
  }

  const vKey = diffVersionKey(job);
  let entry = diffCache.get(job.id);
  if (!skipFetch && (!entry || entry.versionKey !== vKey)) {
    loadDiff(job, vKey, { force: false, notifyLoading: false });
    entry = diffCache.get(job.id);
  } else if (entry?.status === 'loaded' && entry.data) {
    syncReviewedSha(job.id, entry.data);
  }

  const renderSig = computeDiffRenderSig(job, state, entry, ui, mode);
  if (container._diffRenderSig === renderSig && container.childNodes.length > 0) {
    return;
  }
  container._diffRenderSig = renderSig;

  const existingTree = container.querySelector('.diff-file-tree');
  const prevTreeScrollTop = existingTree ? existingTree.scrollTop : 0;

  const root = document.createElement('div');
  root.className = 'diff-root';

  const data = entry?.data || null;
  const isLoading = !entry || entry.status === 'loading';
  const files = Array.isArray(data?.files) ? data.files : [];
  const whereEntries = Array.isArray(data?.where_to_look) ? data.where_to_look : [];
  const canQuote = Boolean(writable && job.stage === 'needs-human');

  // 1. Toolbar
  const toolbar = document.createElement('div');
  toolbar.className = 'diff-toolbar';

  const summary = document.createElement('div');
  summary.className = 'diff-toolbar-summary';

  if (data) {
    const fileCount = document.createElement('span');
    fileCount.className = 'diff-stat-files';
    fileCount.textContent = `${files.length} ${files.length === 1 ? 'file' : 'files'}`;
    summary.appendChild(fileCount);

    const addStat = document.createElement('span');
    addStat.className = 'diff-stat-add mono';
    addStat.textContent = `+${data.total_additions ?? 0}`;
    summary.appendChild(addStat);

    const delStat = document.createElement('span');
    delStat.className = 'diff-stat-del mono';
    delStat.textContent = `−${data.total_deletions ?? 0}`;
    summary.appendChild(delStat);

    if (data.source && data.source !== 'none') {
      const srcPill = document.createElement('span');
      srcPill.className = 'pill';
      srcPill.textContent =
        data.source === 'pr' && job.pr ? `PR #${job.pr} diff` : data.source;
      summary.appendChild(srcPill);
    }

    if (data.base_branch) {
      const baseSpan = document.createElement('span');
      baseSpan.className = 'diff-meta-chip mono';
      baseSpan.textContent = `vs ${data.base_branch}`;
      summary.appendChild(baseSpan);
    }

    if (typeof data.head_sha === 'string' && SHA_40_RE.test(data.head_sha.trim())) {
      const fullSha = data.head_sha.trim().toLowerCase();
      const shaChip = document.createElement('span');
      shaChip.className = 'diff-sha-chip mono';
      shaChip.title = `Reviewed commit ${fullSha} (pinned for Approve & Merge)`;
      shaChip.textContent = fullSha.slice(0, 7);
      summary.appendChild(shaChip);
    }
  } else {
    const titleSpan = document.createElement('span');
    titleSpan.className = 'diff-stat-files';
    titleSpan.textContent = isLoading ? 'Loading diff…' : 'Diff';
    summary.appendChild(titleSpan);
  }
  toolbar.appendChild(summary);

  const controls = document.createElement('div');
  controls.className = 'diff-toolbar-controls';

  const modeSeg = document.createElement('div');
  modeSeg.className = 'segmented';
  modeSeg.setAttribute('role', 'group');
  modeSeg.setAttribute('aria-label', 'Diff display mode');

  for (const [mVal, mLabel] of [
    ['unified', 'Unified'],
    ['split', 'Split'],
  ]) {
    const btn = document.createElement('button');
    btn.type = 'button';
    btn.textContent = mLabel;
    btn.setAttribute('aria-pressed', String(mode === mVal));
    btn.addEventListener('click', () => {
      if (getDiffMode() === mVal) return;
      setDiffMode(mVal);
      if (typeof announce === 'function') {
        announce(`Switched diff view to ${mVal} mode`, 'polite');
      }
      rerenderIfMounted(job.id);
    });
    modeSeg.appendChild(btn);
  }
  controls.appendChild(modeSeg);

  const refreshBtn = document.createElement('button');
  refreshBtn.type = 'button';
  refreshBtn.className = 'btn btn-sm';
  refreshBtn.disabled = isLoading;
  refreshBtn.textContent = isLoading ? 'Refreshing…' : 'Refresh Diff';
  refreshBtn.addEventListener('click', () => {
    loadDiff(job, diffVersionKey(job), { force: true });
  });
  controls.appendChild(refreshBtn);

  toolbar.appendChild(controls);
  root.appendChild(toolbar);

  // 2. Error banner (non-blocking if stale data exists, or primary if none)
  if (entry?.status === 'error' && entry.error) {
    const errBanner = document.createElement('div');
    errBanner.className = 'diff-banner is-error';
    errBanner.setAttribute('role', 'alert');

    const errMsg = document.createElement('span');
    errMsg.textContent = entry.error;
    errBanner.appendChild(errMsg);

    const retryBtn = document.createElement('button');
    retryBtn.type = 'button';
    retryBtn.className = 'btn btn-sm';
    retryBtn.textContent = 'Retry';
    retryBtn.addEventListener('click', () => {
      loadDiff(job, diffVersionKey(job), { force: true });
    });
    errBanner.appendChild(retryBtn);

    root.appendChild(errBanner);
  }

  // Initial loading state (no data yet)
  if (!data && isLoading) {
    const box = document.createElement('div');
    box.className = 'diff-state-box';
    box.textContent = `Loading diff for ${job.id}…`;
    root.appendChild(box);
    container.replaceChildren(root);
    return;
  }

  // Error with no data
  if (!data) {
    container.replaceChildren(root);
    return;
  }

  // 3. Truncation banner
  if (data.truncated) {
    const truncBanner = document.createElement('div');
    truncBanner.className = 'diff-banner is-warn';
    truncBanner.setAttribute('role', 'status');

    const txt = document.createElement('span');
    txt.textContent =
      'Diff output exceeded 1 MiB and was truncated. File list and line counts are complete, but some hunk lines were omitted.';
    truncBanner.appendChild(txt);

    const prLink = createPrFilesLink(
      job,
      job.pr ? `View full PR #${job.pr} diff ↗` : 'View full PR diff ↗'
    );
    if (prLink) {
      prLink.className = 'diff-banner-link';
      truncBanner.appendChild(prLink);
    }
    root.appendChild(truncBanner);
  }

  // 4. Empty state
  if (data.source === 'none' || files.length === 0) {
    const emptyBox = document.createElement('div');
    emptyBox.className = 'diff-state-box';
    emptyBox.textContent =
      data.source === 'none'
        ? 'No diff available yet. This job has no local git worktree or pull request.'
        : `No file changes compared to ${data.base_branch || 'base'}.`;
    root.appendChild(emptyBox);
    container.replaceChildren(root);
    return;
  }

  // 5. Where to look chips
  if (whereEntries.length > 0) {
    const whereStrip = document.createElement('section');
    whereStrip.className = 'diff-where-strip';
    whereStrip.setAttribute('aria-label', 'Where to look anchors from pr.md');

    const whereHead = document.createElement('div');
    whereHead.className = 'diff-where-head';
    const whereTitle = document.createElement('span');
    whereTitle.className = 'diff-where-title';
    whereTitle.textContent = 'Where to look';
    whereHead.appendChild(whereTitle);

    if (ui.highlight) {
      const clearBtn = document.createElement('button');
      clearBtn.type = 'button';
      clearBtn.className = 'btn btn-ghost btn-sm';
      clearBtn.textContent = 'Clear highlight';
      clearBtn.addEventListener('click', () => {
        ui.highlight = null;
        ui.pendingScroll = false;
        rerenderIfMounted(job.id);
      });
      whereHead.appendChild(clearBtn);
    }
    whereStrip.appendChild(whereHead);

    const chipsRow = document.createElement('div');
    chipsRow.className = 'diff-where-chips';

    for (const item of whereEntries) {
      const chip = document.createElement('button');
      chip.type = 'button';
      chip.className = 'diff-where-chip';
      const isActive =
        ui.highlight &&
        normalizeDiffPath(ui.highlight.path) === normalizeDiffPath(item.path) &&
        ui.highlight.start === item.start &&
        ui.highlight.end === item.end;
      if (isActive) chip.classList.add('is-active');
      chip.setAttribute('aria-pressed', String(Boolean(isActive)));

      const loc = document.createElement('span');
      loc.className = 'diff-where-loc mono';
      const rangeLabel = item.start === item.end ? String(item.start) : `${item.start}-${item.end}`;
      loc.textContent = `${item.path}:${rangeLabel}`;
      chip.appendChild(loc);

      if (item.what) {
        const what = document.createElement('span');
        what.className = 'diff-where-what';
        what.textContent = item.what;
        chip.appendChild(what);
      }

      chip.addEventListener('click', () => {
        const matched = findMatchingFile(files, item.path);
        if (!matched) {
          if (typeof announce === 'function') {
            announce(`${item.path} is not in the current diff.`, 'polite');
          }
          return;
        }
        ui.selectedPath = matched.path;
        ui.highlight = {
          path: matched.path,
          start: item.start,
          end: item.end,
          what: item.what || '',
        };
        ui.pendingScroll = true;
        ui.scrollSeq += 1;
        rerenderIfMounted(job.id);
      });

      chipsRow.appendChild(chip);
    }

    whereStrip.appendChild(chipsRow);
    root.appendChild(whereStrip);
  }

  // 6. Main two-column workbench: file tree + active file diff
  const activeFile = files.find((f) => f.path === ui.selectedPath) || files[0];
  if (activeFile && ui.selectedPath !== activeFile.path) {
    ui.selectedPath = activeFile.path;
  }

  const wherePaths = new Set(
    whereEntries
      .map((w) => findMatchingFile(files, w.path)?.path)
      .filter(Boolean)
  );

  const workbench = document.createElement('div');
  workbench.className = 'diff-workbench';

  // Left sidebar: File tree
  const tree = document.createElement('nav');
  tree.className = 'diff-file-tree';
  tree.setAttribute('aria-label', 'Changed files');

  for (const f of files) {
    const meta = statusMeta(f.status);
    const btn = document.createElement('button');
    btn.type = 'button';
    btn.className = 'diff-file-item';
    if (f.path === activeFile.path) {
      btn.setAttribute('aria-current', 'true');
    }
    btn.title = f.old_path ? `${f.old_path} → ${f.path}` : f.path;

    const statusBadge = document.createElement('span');
    statusBadge.className = `diff-status-badge ${meta.cls}`;
    statusBadge.textContent = meta.code;
    statusBadge.title = meta.label;
    statusBadge.setAttribute('aria-label', meta.label);
    btn.appendChild(statusBadge);

    const pathWrap = document.createElement('span');
    pathWrap.className = 'diff-file-path-wrap';
    const { dir, base } = splitPathParts(f.path);
    const baseSpan = document.createElement('span');
    baseSpan.className = 'diff-file-base';
    baseSpan.textContent = base;
    pathWrap.appendChild(baseSpan);
    if (dir) {
      const dirSpan = document.createElement('span');
      dirSpan.className = 'diff-file-dir';
      dirSpan.textContent = dir;
      pathWrap.appendChild(dirSpan);
    }
    if (f.old_path && f.old_path !== f.path) {
      const renSpan = document.createElement('span');
      renSpan.className = 'diff-file-rename';
      renSpan.textContent = `from ${f.old_path}`;
      pathWrap.appendChild(renSpan);
    }
    btn.appendChild(pathWrap);

    if (wherePaths.has(f.path)) {
      const anchorDot = document.createElement('span');
      anchorDot.className = 'diff-where-dot';
      anchorDot.title = 'Referenced in Where to look';
      anchorDot.setAttribute('aria-hidden', 'true');
      btn.appendChild(anchorDot);
    }

    const stats = document.createElement('span');
    stats.className = 'diff-file-stats mono';
    if (f.binary) {
      const binTag = document.createElement('span');
      binTag.className = 'diff-bin-tag';
      binTag.textContent = 'BIN';
      stats.appendChild(binTag);
    } else {
      if (f.additions > 0) {
        const aEl = document.createElement('span');
        aEl.className = 'diff-stat-add';
        aEl.textContent = `+${f.additions}`;
        stats.appendChild(aEl);
      }
      if (f.deletions > 0) {
        const dEl = document.createElement('span');
        dEl.className = 'diff-stat-del';
        dEl.textContent = `−${f.deletions}`;
        stats.appendChild(dEl);
      }
      if (f.additions === 0 && f.deletions === 0) {
        const zEl = document.createElement('span');
        zEl.className = 'diff-stat-zero';
        zEl.textContent = '0';
        stats.appendChild(zEl);
      }
    }
    btn.appendChild(stats);

    btn.addEventListener('click', () => {
      if (ui.selectedPath === f.path && !ui.highlight) return;
      ui.selectedPath = f.path;
      if (ui.highlight && normalizeDiffPath(ui.highlight.path) !== normalizeDiffPath(f.path)) {
        ui.highlight = null;
      }
      ui.pendingScroll = false;
      rerenderIfMounted(job.id);
    });

    tree.appendChild(btn);
  }
  workbench.appendChild(tree);

  // Right panel: Active file diff
  const panel = document.createElement('section');
  panel.className = 'diff-file-panel';
  panel.setAttribute('aria-label', `Diff for ${activeFile.path}`);

  const fileHeader = document.createElement('div');
  fileHeader.className = 'diff-file-header';

  const fhLeft = document.createElement('div');
  fhLeft.className = 'diff-file-header-main';

  const fhMeta = statusMeta(activeFile.status);
  const fhBadge = document.createElement('span');
  fhBadge.className = `diff-status-badge ${fhMeta.cls}`;
  fhBadge.textContent = fhMeta.code;
  fhBadge.title = fhMeta.label;
  fhLeft.appendChild(fhBadge);

  const fhPath = document.createElement('span');
  fhPath.className = 'diff-file-header-path mono';
  fhPath.textContent =
    activeFile.old_path && activeFile.old_path !== activeFile.path
      ? `${activeFile.old_path} → ${activeFile.path}`
      : activeFile.path;
  fhLeft.appendChild(fhPath);

  if (!activeFile.binary) {
    const fhAdd = document.createElement('span');
    fhAdd.className = 'diff-stat-add mono';
    fhAdd.textContent = `+${activeFile.additions ?? 0}`;
    const fhDel = document.createElement('span');
    fhDel.className = 'diff-stat-del mono';
    fhDel.textContent = `−${activeFile.deletions ?? 0}`;
    fhLeft.appendChild(fhAdd);
    fhLeft.appendChild(fhDel);
  }
  fileHeader.appendChild(fhLeft);

  if (canQuote && !activeFile.binary && Array.isArray(activeFile.hunks) && activeFile.hunks.length > 0) {
    const quoteHint = document.createElement('span');
    quoteHint.className = 'diff-quote-hint';
    quoteHint.textContent = 'Click any line to quote in Feedback';
    fileHeader.appendChild(quoteHint);
  }

  panel.appendChild(fileHeader);

  if (activeFile.binary) {
    const binBanner = document.createElement('div');
    binBanner.className = 'diff-banner is-info diff-file-banner';
    const binText = document.createElement('span');
    binText.textContent = 'Binary file changed — line-by-line diff is not displayed.';
    binBanner.appendChild(binText);
    const prLink = createPrFilesLink(
      job,
      job.pr ? `Inspect on PR #${job.pr} ↗` : 'Inspect on PR ↗'
    );
    if (prLink) {
      prLink.className = 'diff-banner-link';
      binBanner.appendChild(prLink);
    }
    panel.appendChild(binBanner);
  } else if (!Array.isArray(activeFile.hunks) || activeFile.hunks.length === 0) {
    const noHunks = document.createElement('div');
    noHunks.className = 'diff-state-box diff-file-empty';
    if (data.truncated) {
      noHunks.textContent =
        'Hunk lines for this file were omitted because the diff exceeded 1 MiB.';
    } else if (activeFile.status === 'renamed') {
      noHunks.textContent = 'File renamed with no content changes.';
    } else {
      noHunks.textContent = 'No line changes in this file (mode change or empty file).';
    }
    panel.appendChild(noHunks);
  } else {
    const scrollWrap = document.createElement('div');
    scrollWrap.className = 'diff-code-scroll';
    const table =
      mode === 'split'
        ? renderSplitTable(activeFile, ui.highlight, canQuote, announce)
        : renderUnifiedTable(activeFile, ui.highlight, canQuote, announce);
    scrollWrap.appendChild(table);
    panel.appendChild(scrollWrap);
  }

  workbench.appendChild(panel);
  root.appendChild(workbench);
  container.replaceChildren(root);

  if (prevTreeScrollTop > 0) {
    tree.scrollTop = prevTreeScrollTop;
  }

  if (ui.pendingScroll && ui.highlight) {
    ui.pendingScroll = false;
    const firstHighlighted = panel.querySelector('.is-highlighted');
    const rangeLabel =
      ui.highlight.start === ui.highlight.end
        ? `line ${ui.highlight.start}`
        : `lines ${ui.highlight.start} to ${ui.highlight.end}`;
    if (firstHighlighted && typeof firstHighlighted.scrollIntoView === 'function') {
      firstHighlighted.scrollIntoView({
        block: 'center',
        behavior: prefersReducedMotion() ? 'auto' : 'smooth',
      });
      if (typeof announce === 'function') {
        const suffix = ui.highlight.what ? `: ${ui.highlight.what}` : '';
        announce(`Jumped to ${activeFile.path} ${rangeLabel}${suffix}`, 'polite');
      }
    } else if (typeof announce === 'function') {
      announce(
        `Selected ${activeFile.path}; ${rangeLabel} is outside the displayed diff hunks.`,
        'polite'
      );
    }
  }
}

export function renderDiffPanel(container, jobOrCtx, maybeState = null, maybeOptions = {}) {
  if (!container) return;
  let job;
  let state;
  let announce;

  if (jobOrCtx && typeof jobOrCtx === 'object' && 'job' in jobOrCtx && jobOrCtx.job) {
    job = jobOrCtx.job;
    state = jobOrCtx.state || maybeState || {};
    announce = jobOrCtx.announce || maybeOptions.announce;
  } else {
    job = jobOrCtx;
    state = maybeState || {};
    announce = maybeOptions.announce;
  }

  if (!job || !job.id) return;
  renderDiffInternal(container, job, state, announce);
}
