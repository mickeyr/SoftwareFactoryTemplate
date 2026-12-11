import { createExternalOrPlainLink } from './pipeline.js';

const ISO_DATE_RE = /^(\d{4})-(\d{2})-(\d{2})$/;

// Ephemeral view-local UI state (not persisted across reloads)
const busyBoardIssues = new Set(); // issue numbers with an in-flight board PATCH
const pendingBoardEdits = new Map(); // issue -> { priority?, sprint? } for optimistic display while saving
const busyEnqueueIssues = new Set(); // issue numbers with an in-flight enqueue POST
let rollingInFlight = false;
let localActionError = null;
let lastResultsSignature = '';
let localStateVersion = 0;

function bumpLocalVersion() {
  localStateVersion += 1;
}

export function formatSprintLastDay(endIso) {
  if (typeof endIso !== 'string') return null;
  const match = endIso.trim().match(ISO_DATE_RE);
  if (!match) return null;
  const year = Number(match[1]);
  const month = Number(match[2]);
  const day = Number(match[3]);
  const dt = new Date(Date.UTC(year, month - 1, day - 1));
  if (!Number.isFinite(dt.getTime())) return null;
  const y = String(dt.getUTCFullYear()).padStart(4, '0');
  const m = String(dt.getUTCMonth() + 1).padStart(2, '0');
  const d = String(dt.getUTCDate()).padStart(2, '0');
  return `${y}-${m}-${d}`;
}

export function formatCurrentSprintSummary(currentSprint) {
  if (!currentSprint || typeof currentSprint !== 'object' || !currentSprint.title) {
    return 'No active sprint';
  }
  const lastDay = formatSprintLastDay(currentSprint.end);
  if (lastDay) {
    return `Current sprint: ${currentSprint.title} (last day ${lastDay})`;
  }
  return `Current sprint: ${currentSprint.title}`;
}

export function findFirstStartableIssue(items) {
  if (!Array.isArray(items)) return null;
  for (const item of items) {
    if (!item) continue;
    if (item.action === 'new' || (item.action === 'resume' && item.stage === 'needs-info')) {
      return item.issue;
    }
  }
  return null;
}

export function describeQueueStatus(item, { isNextUp = false } = {}) {
  if (!item || typeof item !== 'object') {
    return { label: 'queued', tone: 'queued', detail: '' };
  }
  const action = item.action || '';
  const stage = item.stage || '';
  const note = typeof item.note === 'string' ? item.note.trim() : '';

  if (item.deferred && action === 'wait') {
    return { label: 'deferred', tone: 'muted', detail: note };
  }
  if (stage === 'needs-human') {
    return { label: 'needs-human', tone: 'human', detail: note };
  }
  if (stage === 'needs-info') {
    if (action === 'resume') {
      return {
        label: isNextUp ? 'next up' : 'queued',
        tone: isNextUp ? 'next' : 'queued',
        detail: note || 'author replied',
      };
    }
    if (action === 'hold') {
      return {
        label: note && note.length <= 42 ? `hold · ${note}` : 'hold',
        tone: 'warn',
        detail: note && note.length > 42 ? note : 'author replied',
      };
    }
    return { label: 'needs-info', tone: 'info', detail: note };
  }
  if (action === 'resume') {
    return {
      label: 'running',
      tone: 'live',
      detail: [stage, note].filter(Boolean).join(' · '),
    };
  }
  if (action === 'new') {
    return {
      label: isNextUp ? 'next up' : 'queued',
      tone: isNextUp ? 'next' : 'queued',
      detail: note,
    };
  }
  if (action === 'hold') {
    if (note && note.length <= 42) {
      return { label: `hold · ${note}`, tone: 'warn', detail: '' };
    }
    return { label: 'hold', tone: 'warn', detail: note };
  }
  if (action === 'skip') {
    return { label: 'skip', tone: 'muted', detail: note };
  }
  if (action === 'wait') {
    return { label: 'wait', tone: 'warn', detail: note };
  }
  return { label: action || 'queued', tone: 'muted', detail: note };
}

export function filterOtherIssues(issues, query) {
  const list = Array.isArray(issues) ? issues : [];
  const q = String(query || '').trim().toLowerCase();
  if (!q) return list;
  return list.filter((issue) => {
    if (!issue || typeof issue !== 'object') return false;
    const labels = Array.isArray(issue.labels) ? issue.labels.join(' ') : '';
    const haystack = [`#${issue.number}`, String(issue.number), issue.title, issue.author, labels]
      .filter(Boolean)
      .join(' ')
      .toLowerCase();
    return haystack.includes(q);
  });
}

export async function applySelectBoardChange({
  select,
  prevValue,
  nextValue,
  patch,
  updateBoardItem,
  refreshBacklog,
  onBusyChange,
  onError,
  onAnnounce,
  successMessage,
}) {
  if (nextValue === prevValue) return { ok: true, unchanged: true };
  if (typeof onBusyChange === 'function') onBusyChange(true);
  if (typeof onError === 'function') onError(null);
  try {
    await updateBoardItem(patch);
    if (typeof onAnnounce === 'function' && successMessage) {
      onAnnounce(successMessage, 'polite');
    }
    if (typeof refreshBacklog === 'function') {
      await refreshBacklog(true);
    }
    return { ok: true };
  } catch (err) {
    if (select) {
      select.value = prevValue;
    }
    const msg = err instanceof Error ? err.message : String(err);
    if (typeof onError === 'function') onError(msg);
    if (typeof onAnnounce === 'function') onAnnounce(msg, 'alert');
    return { ok: false, error: msg };
  } finally {
    if (typeof onBusyChange === 'function') onBusyChange(false);
  }
}

function getModalRoot() {
  return document.getElementById('modal-root') || document.body;
}

function createQueueStatusPill(status) {
  const span = document.createElement('span');
  let cls = 'pill';
  if (status.tone === 'live') cls += ' pill-stage-live';
  else if (status.tone === 'next') cls += ' pill-queue-next';
  else if (status.tone === 'queued') cls += ' pill-queue-queued';
  else if (status.tone === 'human') cls += ' pill-stage-human';
  else if (status.tone === 'info') cls += ' pill-stage-info';
  else if (status.tone === 'warn') cls += ' pill-queue-hold';
  else cls += ' pill-queue-muted';
  span.className = cls;

  if (status.tone === 'live') {
    const dot = document.createElement('span');
    dot.className = 'live-dot';
    dot.setAttribute('aria-hidden', 'true');
    span.appendChild(dot);
  }
  span.appendChild(document.createTextNode(status.label));
  return span;
}

function openNewIssueDialog(state, handlers) {
  const queueLabel = state.capabilities?.labels?.queue || 'factory';

  const dialog = document.createElement('dialog');
  dialog.className = 'confirm-dialog new-issue-dialog';
  dialog.setAttribute('aria-labelledby', 'new-issue-dialog-title');

  const header = document.createElement('div');
  header.className = 'dialog-header';
  const h1 = document.createElement('h1');
  h1.id = 'new-issue-dialog-title';
  h1.className = 'dialog-title';
  h1.textContent = 'New Factory Issue';
  header.appendChild(h1);
  dialog.appendChild(header);

  const form = document.createElement('form');
  form.className = 'dialog-form';
  form.noValidate = true;

  const body = document.createElement('div');
  body.className = 'dialog-body';

  const titleField = document.createElement('div');
  titleField.className = 'dialog-field';

  const titleLabel = document.createElement('label');
  titleLabel.htmlFor = 'new-issue-title';
  titleLabel.appendChild(document.createTextNode('Title '));
  const reqMark = document.createElement('span');
  reqMark.setAttribute('aria-hidden', 'true');
  reqMark.textContent = '*';
  titleLabel.appendChild(reqMark);

  const titleInput = document.createElement('input');
  titleInput.id = 'new-issue-title';
  titleInput.name = 'title';
  titleInput.type = 'text';
  titleInput.className = 'dialog-input';
  titleInput.required = true;
  titleInput.autofocus = true;
  titleInput.setAttribute('autofocus', '');
  titleInput.placeholder = 'Short, actionable issue title…';
  titleInput.setAttribute('aria-describedby', 'new-issue-title-hint new-issue-error');

  const titleHint = document.createElement('span');
  titleHint.id = 'new-issue-title-hint';
  titleHint.className = 'dialog-hint';
  titleHint.textContent = `Filed directly into the repository with the "${queueLabel}" label.`;

  titleField.appendChild(titleLabel);
  titleField.appendChild(titleInput);
  titleField.appendChild(titleHint);
  body.appendChild(titleField);

  const descField = document.createElement('div');
  descField.className = 'dialog-field';

  const descLabel = document.createElement('label');
  descLabel.htmlFor = 'new-issue-body';
  descLabel.textContent = 'Description';

  const descInput = document.createElement('textarea');
  descInput.id = 'new-issue-body';
  descInput.name = 'body';
  descInput.className = 'dialog-textarea';
  descInput.rows = 6;
  descInput.placeholder = 'Acceptance criteria, context, or "Depends on #42"…';
  descInput.setAttribute('aria-describedby', 'new-issue-body-hint');

  const descHint = document.createElement('span');
  descHint.id = 'new-issue-body-hint';
  descHint.className = 'dialog-hint';
  descHint.textContent = 'Optional Markdown body. Press Ctrl/Cmd+Enter to submit.';

  descField.appendChild(descLabel);
  descField.appendChild(descInput);
  descField.appendChild(descHint);
  body.appendChild(descField);

  const errEl = document.createElement('div');
  errEl.id = 'new-issue-error';
  errEl.className = 'dialog-error';
  errEl.setAttribute('role', 'alert');
  errEl.hidden = true;
  body.appendChild(errEl);

  form.appendChild(body);

  const actions = document.createElement('div');
  actions.className = 'dialog-actions';

  const cancelBtn = document.createElement('button');
  cancelBtn.type = 'button';
  cancelBtn.className = 'btn';
  cancelBtn.textContent = 'Cancel';
  cancelBtn.addEventListener('click', () => {
    if (!busy) dialog.close('cancel');
  });

  const submitBtn = document.createElement('button');
  submitBtn.type = 'submit';
  submitBtn.className = 'btn btn-primary';
  submitBtn.textContent = 'Create Issue';

  actions.appendChild(cancelBtn);
  actions.appendChild(submitBtn);
  form.appendChild(actions);
  dialog.appendChild(form);

  let busy = false;
  let createdNumber = null;

  const setError = (msg) => {
    if (msg) {
      errEl.textContent = msg;
      errEl.hidden = false;
    } else {
      errEl.textContent = '';
      errEl.hidden = true;
    }
  };

  titleInput.addEventListener('input', () => {
    titleInput.removeAttribute('aria-invalid');
    if (!errEl.hidden) setError('');
  });

  descInput.addEventListener('keydown', (event) => {
    if (event.isComposing) return;
    if ((event.metaKey || event.ctrlKey) && event.key === 'Enter') {
      event.preventDefault();
      form.requestSubmit();
    }
  });

  dialog.addEventListener('cancel', (event) => {
    if (busy) event.preventDefault();
  });

  form.addEventListener('submit', async (event) => {
    event.preventDefault();
    if (busy) return;
    const rawTitle = titleInput.value.trim();
    if (!rawTitle) {
      titleInput.setAttribute('aria-invalid', 'true');
      const msg = 'Enter a title before creating the issue.';
      setError(msg);
      handlers.onAnnounce(msg, 'alert');
      titleInput.focus();
      return;
    }
    if (/[\r\n]/.test(rawTitle)) {
      titleInput.setAttribute('aria-invalid', 'true');
      const msg = 'Title must be a single line.';
      setError(msg);
      handlers.onAnnounce(msg, 'alert');
      titleInput.focus();
      return;
    }

    busy = true;
    setError('');
    titleInput.disabled = true;
    descInput.disabled = true;
    cancelBtn.disabled = true;
    submitBtn.disabled = true;
    submitBtn.textContent = 'Creating…';

    try {
      const res = await handlers.onCreateIssue(rawTitle, descInput.value);
      createdNumber = res?.number ?? null;
      busy = false;
      dialog.close('created');
    } catch (err) {
      busy = false;
      titleInput.disabled = false;
      descInput.disabled = false;
      cancelBtn.disabled = false;
      submitBtn.disabled = false;
      submitBtn.textContent = 'Create Issue';
      const msg = err instanceof Error ? err.message : String(err);
      setError(msg);
      handlers.onAnnounce(msg, 'alert');
      titleInput.focus();
    }
  });

  dialog.addEventListener('close', () => {
    const result = dialog.returnValue;
    dialog.returnValue = '';
    dialog.remove();
    if (result === 'created') {
      const msg = createdNumber
        ? `Created issue #${createdNumber} and added it to the factory queue.`
        : 'Created issue and added it to the factory queue.';
      handlers.onAnnounce(msg, 'polite');
      handlers.onSetBacklogSubTab('queue');
      handlers.onLoadBacklog(true);
    }
  });

  getModalRoot().appendChild(dialog);
  dialog.showModal();
}

function buildPrioritySelect(item, backlog, isBusy, handlers, onRowMutate) {
  const wrap = document.createElement('div');
  wrap.className = 'backlog-select-wrap';

  const selectId = `backlog-priority-${item.issue}`;
  const label = document.createElement('label');
  label.className = 'visually-hidden';
  label.htmlFor = selectId;
  label.textContent = `Priority for issue #${item.issue}`;

  const select = document.createElement('select');
  select.id = selectId;
  select.className = 'backlog-select';
  select.disabled = isBusy;
  if (isBusy) select.setAttribute('aria-busy', 'true');

  const priorities = Array.isArray(backlog.priorities) ? backlog.priorities : [];
  const deferredSet = new Set(Array.isArray(backlog.deferred) ? backlog.deferred : []);
  const serverVal = item.priority || 'none';
  const pendingVal = pendingBoardEdits.get(item.issue)?.priority;
  const displayVal = pendingVal !== undefined ? pendingVal : serverVal;

  const noneOpt = document.createElement('option');
  noneOpt.value = 'none';
  noneOpt.textContent = 'None';
  select.appendChild(noneOpt);

  for (const p of priorities) {
    const opt = document.createElement('option');
    opt.value = p;
    opt.textContent = deferredSet.has(p) ? `${p} (deferred)` : p;
    select.appendChild(opt);
  }

  if (item.priority && !priorities.includes(item.priority)) {
    const extraOpt = document.createElement('option');
    extraOpt.value = item.priority;
    extraOpt.textContent = item.priority;
    extraOpt.disabled = true;
    select.appendChild(extraOpt);
  }

  select.value = displayVal;

  select.addEventListener('change', async () => {
    const nextVal = select.value;
    const successMessage =
      nextVal === 'none'
        ? `Cleared priority for issue #${item.issue}.`
        : `Set issue #${item.issue} priority to ${nextVal}.`;
    await applySelectBoardChange({
      select,
      prevValue: serverVal,
      nextValue: nextVal,
      patch: { priority: nextVal },
      updateBoardItem: (patch) => handlers.onUpdateBoardItem(item.issue, patch),
      refreshBacklog: (refresh) => handlers.onLoadBacklog(refresh),
      onBusyChange: (busy) => onRowMutate(item.issue, busy, busy ? { priority: nextVal } : null),
      onError: (msg) => {
        localActionError = msg;
        bumpLocalVersion();
      },
      onAnnounce: handlers.onAnnounce,
      successMessage,
    });
  });

  wrap.appendChild(label);
  wrap.appendChild(select);
  return wrap;
}

function buildSprintSelect(item, backlog, isBusy, handlers, onRowMutate) {
  const wrap = document.createElement('div');
  wrap.className = 'backlog-select-wrap';

  const selectId = `backlog-sprint-${item.issue}`;
  const label = document.createElement('label');
  label.className = 'visually-hidden';
  label.htmlFor = selectId;
  label.textContent = `Sprint for issue #${item.issue}`;

  const select = document.createElement('select');
  select.id = selectId;
  select.className = 'backlog-select';
  select.disabled = isBusy;
  if (isBusy) select.setAttribute('aria-busy', 'true');

  const sprints = Array.isArray(backlog.sprints) ? backlog.sprints : [];
  const currentSprintId = backlog.current_sprint?.id ?? null;

  const noneOpt = document.createElement('option');
  noneOpt.value = 'none';
  noneOpt.textContent = 'None';
  select.appendChild(noneOpt);

  let matchedValue = 'none';
  for (const sp of sprints) {
    if (!sp || !sp.title) continue;
    const opt = document.createElement('option');
    opt.value = sp.title;
    const isCurrent = currentSprintId !== null && sp.id === currentSprintId;
    opt.textContent = isCurrent ? `${sp.title} (current)` : sp.title;
    if (item.sprint_id !== null && item.sprint_id !== undefined && sp.id === item.sprint_id) {
      matchedValue = sp.title;
    }
    select.appendChild(opt);
  }

  if (item.sprint_id !== null && item.sprint_id !== undefined && matchedValue === 'none') {
    const unknownVal = item.sprint_title || `__sprint_${item.sprint_id}`;
    const extraOpt = document.createElement('option');
    extraOpt.value = unknownVal;
    extraOpt.textContent = item.sprint_title || `Sprint ${item.sprint_id}`;
    extraOpt.disabled = true;
    select.appendChild(extraOpt);
    matchedValue = unknownVal;
  }

  const pendingVal = pendingBoardEdits.get(item.issue)?.sprint;
  select.value = pendingVal !== undefined ? pendingVal : matchedValue;

  select.addEventListener('change', async () => {
    const nextVal = select.value;
    const successMessage =
      nextVal === 'none'
        ? `Cleared sprint for issue #${item.issue}.`
        : `Moved issue #${item.issue} to ${nextVal}.`;
    await applySelectBoardChange({
      select,
      prevValue: matchedValue,
      nextValue: nextVal,
      patch: { sprint: nextVal },
      updateBoardItem: (patch) => handlers.onUpdateBoardItem(item.issue, patch),
      refreshBacklog: (refresh) => handlers.onLoadBacklog(refresh),
      onBusyChange: (busy) => onRowMutate(item.issue, busy, busy ? { sprint: nextVal } : null),
      onError: (msg) => {
        localActionError = msg;
        bumpLocalVersion();
      },
      onAnnounce: handlers.onAnnounce,
      successMessage,
    });
  });

  wrap.appendChild(label);
  wrap.appendChild(select);
  return wrap;
}

function buildQueueTable(backlog, state, handlers, triggerRender) {
  const items = Array.isArray(backlog.items) ? backlog.items : [];
  if (items.length === 0) {
    const empty = document.createElement('div');
    empty.className = 'empty-state';
    const h2 = document.createElement('h2');
    h2.textContent = 'Factory queue is empty';
    const p = document.createElement('p');
    const queueLabel = state.capabilities?.labels?.queue || 'factory';
    p.textContent = `No open issues are labeled "${queueLabel}". Create a new issue or pull one in from Other Repo Issues.`;
    empty.appendChild(h2);
    empty.appendChild(p);
    return empty;
  }

  const boardEnabled = Boolean(backlog.board_enabled);
  const queueLabel = state.capabilities?.labels?.queue || 'factory';
  const firstStartable = findFirstStartableIssue(items);

  const onRowMutate = (issueNum, busy, pendingPatch = null) => {
    if (busy) {
      busyBoardIssues.add(issueNum);
      if (pendingPatch) {
        pendingBoardEdits.set(issueNum, { ...(pendingBoardEdits.get(issueNum) || {}), ...pendingPatch });
      }
    } else {
      busyBoardIssues.delete(issueNum);
      pendingBoardEdits.delete(issueNum);
    }
    bumpLocalVersion();
    triggerRender();
  };

  const wrapper = document.createElement('div');
  wrapper.className = 'table-wrapper';
  wrapper.tabIndex = 0;
  wrapper.setAttribute('role', 'region');
  wrapper.setAttribute('aria-labelledby', 'backlog-queue-caption');

  const table = document.createElement('table');
  table.className = 'data-table backlog-table';

  const caption = document.createElement('caption');
  caption.id = 'backlog-queue-caption';
  caption.className = 'visually-hidden';
  caption.textContent = 'Factory queue issues in pickup order';
  table.appendChild(caption);

  const thead = document.createElement('thead');
  const headRow = document.createElement('tr');
  const columns = boardEnabled
    ? ['Order', 'Issue', 'Priority', 'Sprint', 'Status']
    : ['Order', 'Issue', 'Status'];
  for (const colTitle of columns) {
    const th = document.createElement('th');
    th.scope = 'col';
    th.textContent = colTitle;
    headRow.appendChild(th);
  }
  thead.appendChild(headRow);
  table.appendChild(thead);

  const tbody = document.createElement('tbody');
  for (const item of items) {
    const isBusy = busyBoardIssues.has(item.issue);
    const tr = document.createElement('tr');
    if (isBusy) tr.classList.add('is-saving');
    if (item.deferred) tr.classList.add('is-deferred');
    if (item.stage === 'needs-human') tr.classList.add('is-human');
    else if (item.stage === 'needs-info') tr.classList.add('is-info');

    // Col 1: Order
    const tdOrder = document.createElement('td');
    tdOrder.className = 'backlog-order-cell mono';
    tdOrder.textContent = Number.isInteger(item.order) ? `#${item.order}` : '—';
    tr.appendChild(tdOrder);

    // Col 2: Issue + title + linked job
    const tdIssue = document.createElement('td');
    const issueCell = document.createElement('div');
    issueCell.className = 'backlog-issue-cell';

    const top = document.createElement('div');
    top.className = 'backlog-issue-top';

    const issueLink = createExternalOrPlainLink(item.url, `#${item.issue}`);
    issueLink.className = 'backlog-issue-num mono';
    top.appendChild(issueLink);

    if (item.job_id) {
      const jobBtn = document.createElement('button');
      jobBtn.type = 'button';
      jobBtn.className = 'backlog-job-link';
      jobBtn.textContent = item.stage ? `${item.job_id} · ${item.stage} →` : `${item.job_id} →`;
      jobBtn.title = `Open job ${item.job_id} in inspector`;
      jobBtn.addEventListener('click', () => handlers.onOpenJob(item.job_id, 'overview'));
      top.appendChild(jobBtn);
    }

    if (isBusy) {
      const saving = document.createElement('span');
      saving.className = 'backlog-saving-tag';
      saving.textContent = 'Saving…';
      top.appendChild(saving);
    }

    issueCell.appendChild(top);

    const titleEl = document.createElement('div');
    titleEl.className = 'backlog-issue-title';
    titleEl.textContent = item.title || `Issue #${item.issue}`;
    issueCell.appendChild(titleEl);

    const extraLabels = (Array.isArray(item.labels) ? item.labels : []).filter(
      (lb) => lb && lb !== queueLabel
    );
    if (extraLabels.length > 0) {
      const labelsRow = document.createElement('div');
      labelsRow.className = 'chip-row';
      for (const lb of extraLabels) {
        const chip = document.createElement('span');
        chip.className = 'issue-label-chip';
        chip.textContent = lb;
        labelsRow.appendChild(chip);
      }
      issueCell.appendChild(labelsRow);
    }

    tdIssue.appendChild(issueCell);
    tr.appendChild(tdIssue);

    // Col 3 & 4: Priority & Sprint (when board_enabled)
    if (boardEnabled) {
      const tdPrio = document.createElement('td');
      tdPrio.className = 'backlog-control-cell';
      tdPrio.appendChild(buildPrioritySelect(item, backlog, isBusy, handlers, onRowMutate));
      tr.appendChild(tdPrio);

      const tdSprint = document.createElement('td');
      tdSprint.className = 'backlog-control-cell';
      tdSprint.appendChild(buildSprintSelect(item, backlog, isBusy, handlers, onRowMutate));
      tr.appendChild(tdSprint);
    }

    // Status column
    const tdStatus = document.createElement('td');
    const statusStack = document.createElement('div');
    statusStack.className = 'cell-stack';
    const status = describeQueueStatus(item, { isNextUp: item.issue === firstStartable });
    statusStack.appendChild(createQueueStatusPill(status));
    if (status.detail) {
      const detail = document.createElement('span');
      detail.className = 'cell-sub backlog-status-detail';
      detail.textContent = status.detail;
      statusStack.appendChild(detail);
    }
    tdStatus.appendChild(statusStack);
    tr.appendChild(tdStatus);

    tbody.appendChild(tr);
  }

  table.appendChild(tbody);
  wrapper.appendChild(table);
  return wrapper;
}

function buildOtherIssuesTable(issues, state, handlers, triggerRender) {
  const allIssues = Array.isArray(issues) ? issues : [];
  const filtered = filterOtherIssues(allIssues, state.otherIssuesQuery);

  if (filtered.length === 0) {
    const empty = document.createElement('div');
    empty.className = 'empty-state';
    const h2 = document.createElement('h2');
    h2.textContent =
      allIssues.length === 0 ? 'No other open repository issues' : 'No repository issues match your search';
    const p = document.createElement('p');
    const queueLabel = state.capabilities?.labels?.queue || 'factory';
    p.textContent =
      allIssues.length === 0
        ? `Every open issue already has the "${queueLabel}" label, or there are no open issues.`
        : 'Try clearing or shortening your search query.';
    empty.appendChild(h2);
    empty.appendChild(p);
    return empty;
  }

  const wrapper = document.createElement('div');
  wrapper.className = 'table-wrapper';
  wrapper.tabIndex = 0;
  wrapper.setAttribute('role', 'region');
  wrapper.setAttribute('aria-labelledby', 'other-issues-caption');

  const table = document.createElement('table');
  table.className = 'data-table backlog-table';

  const caption = document.createElement('caption');
  caption.id = 'other-issues-caption';
  caption.className = 'visually-hidden';
  caption.textContent = 'Open repository issues not in the factory queue';
  table.appendChild(caption);

  const thead = document.createElement('thead');
  const headRow = document.createElement('tr');
  for (const colTitle of ['Issue', 'Labels', 'Author', 'Intake']) {
    const th = document.createElement('th');
    th.scope = 'col';
    th.textContent = colTitle;
    headRow.appendChild(th);
  }
  thead.appendChild(headRow);
  table.appendChild(thead);

  const tbody = document.createElement('tbody');
  for (const issue of filtered) {
    const isBusy = busyEnqueueIssues.has(issue.number);
    const tr = document.createElement('tr');
    if (isBusy) tr.classList.add('is-saving');

    // Col 1: Issue
    const tdIssue = document.createElement('td');
    const cell = document.createElement('div');
    cell.className = 'backlog-issue-cell';

    const top = document.createElement('div');
    top.className = 'backlog-issue-top';
    const link = createExternalOrPlainLink(issue.url, `#${issue.number}`);
    link.className = 'backlog-issue-num mono';
    top.appendChild(link);
    cell.appendChild(top);

    const titleEl = document.createElement('div');
    titleEl.className = 'backlog-issue-title';
    titleEl.textContent = issue.title || `Issue #${issue.number}`;
    cell.appendChild(titleEl);

    tdIssue.appendChild(cell);
    tr.appendChild(tdIssue);

    // Col 2: Labels
    const tdLabels = document.createElement('td');
    const labels = Array.isArray(issue.labels) ? issue.labels.filter(Boolean) : [];
    if (labels.length > 0) {
      const row = document.createElement('div');
      row.className = 'chip-row';
      for (const lb of labels) {
        const chip = document.createElement('span');
        chip.className = 'issue-label-chip';
        chip.textContent = lb;
        row.appendChild(chip);
      }
      tdLabels.appendChild(row);
    } else {
      const dash = document.createElement('span');
      dash.className = 'cell-sub';
      dash.textContent = '—';
      tdLabels.appendChild(dash);
    }
    tr.appendChild(tdLabels);

    // Col 3: Author
    const tdAuthor = document.createElement('td');
    tdAuthor.className = 'mono backlog-author-cell';
    tdAuthor.textContent = issue.author ? `@${issue.author}` : '—';
    tr.appendChild(tdAuthor);

    // Col 4: Add to Factory Queue
    const tdAction = document.createElement('td');
    tdAction.className = 'backlog-action-cell';
    const btn = document.createElement('button');
    btn.type = 'button';
    btn.className = 'btn btn-primary btn-sm';
    btn.disabled = isBusy;
    btn.textContent = isBusy ? 'Adding…' : 'Add to Factory Queue';
    btn.addEventListener('click', async () => {
      if (busyEnqueueIssues.has(issue.number)) return;
      busyEnqueueIssues.add(issue.number);
      localActionError = null;
      bumpLocalVersion();
      triggerRender();
      try {
        const res = await handlers.onEnqueueIssue(issue.number);
        const msg = res?.already_queued
          ? `Issue #${issue.number} is already in the factory queue.`
          : `Added issue #${issue.number} to the factory queue.`;
        handlers.onAnnounce(msg, 'polite');
        await Promise.all([handlers.onLoadOtherIssues(true), handlers.onLoadBacklog(true)]);
      } catch (err) {
        const msg = err instanceof Error ? err.message : String(err);
        localActionError = msg;
        handlers.onAnnounce(msg, 'alert');
      } finally {
        busyEnqueueIssues.delete(issue.number);
        bumpLocalVersion();
        triggerRender();
      }
    });
    tdAction.appendChild(btn);
    tr.appendChild(tdAction);

    tbody.appendChild(tr);
  }

  table.appendChild(tbody);
  wrapper.appendChild(table);
  return wrapper;
}

function ensureBacklogShell(container, handlers, triggerRender) {
  let shell = container.querySelector('[data-view="backlog"]');
  if (shell) return shell;

  lastResultsSignature = '';

  shell = document.createElement('div');
  shell.dataset.view = 'backlog';
  shell.style.display = 'contents';

  // Header
  const header = document.createElement('div');
  header.className = 'view-header';

  const titleGroup = document.createElement('div');
  titleGroup.className = 'view-title-group';
  const h1 = document.createElement('h1');
  h1.className = 'view-title';
  h1.textContent = 'Backlog & Intake';
  const sub = document.createElement('p');
  sub.className = 'view-subtitle';
  sub.dataset.slot = 'subtitle';
  titleGroup.appendChild(h1);
  titleGroup.appendChild(sub);
  header.appendChild(titleGroup);

  const actions = document.createElement('div');
  actions.className = 'view-actions';

  // Sub-tab segmented switcher
  const seg = document.createElement('div');
  seg.className = 'segmented';
  seg.setAttribute('role', 'tablist');
  seg.setAttribute('aria-label', 'Backlog views');

  const queueTab = document.createElement('button');
  queueTab.type = 'button';
  queueTab.id = 'backlog-tab-queue';
  queueTab.dataset.subtab = 'queue';
  queueTab.setAttribute('role', 'tab');
  queueTab.setAttribute('aria-controls', 'backlog-panel');
  queueTab.textContent = 'Factory Queue';
  queueTab.addEventListener('click', () => {
    localActionError = null;
    handlers.onSetBacklogSubTab('queue');
  });

  const otherTab = document.createElement('button');
  otherTab.type = 'button';
  otherTab.id = 'backlog-tab-other';
  otherTab.dataset.subtab = 'other';
  otherTab.setAttribute('role', 'tab');
  otherTab.setAttribute('aria-controls', 'backlog-panel');
  otherTab.textContent = 'Other Repo Issues';
  otherTab.addEventListener('click', () => {
    localActionError = null;
    handlers.onSetBacklogSubTab('other');
  });

  seg.addEventListener('keydown', (event) => {
    if (event.key !== 'ArrowLeft' && event.key !== 'ArrowRight') return;
    event.preventDefault();
    const cur = handlers.getState().backlogSubTab === 'other' ? 'other' : 'queue';
    const next = cur === 'queue' ? 'other' : 'queue';
    localActionError = null;
    handlers.onSetBacklogSubTab(next);
    const targetBtn = next === 'queue' ? queueTab : otherTab;
    targetBtn.focus();
  });

  seg.appendChild(queueTab);
  seg.appendChild(otherTab);
  actions.appendChild(seg);

  const rollBtn = document.createElement('button');
  rollBtn.type = 'button';
  rollBtn.className = 'btn';
  rollBtn.dataset.slot = 'roll-btn';
  rollBtn.textContent = 'Roll Ended Sprints';
  rollBtn.hidden = true;
  rollBtn.addEventListener('click', async () => {
    if (rollingInFlight) return;
    rollingInFlight = true;
    localActionError = null;
    bumpLocalVersion();
    triggerRender();
    try {
      const res = await handlers.onRollSprints();
      const lines = String(res?.output || '')
        .split('\n')
        .map((l) => l.trim())
        .filter(Boolean);
      const sprintTitle = handlers.getState().backlog?.current_sprint?.title || 'the current sprint';
      const msg =
        lines.length > 0
          ? `Rolled ${lines.length} ${lines.length === 1 ? 'issue' : 'issues'} into ${sprintTitle}.`
          : `No queued issues in ended sprints to roll into ${sprintTitle}.`;
      handlers.onAnnounce(msg, 'polite');
      await handlers.onLoadBacklog(true);
    } catch (err) {
      const msg = err instanceof Error ? err.message : String(err);
      localActionError = msg;
      handlers.onAnnounce(msg, 'alert');
    } finally {
      rollingInFlight = false;
      bumpLocalVersion();
      triggerRender();
    }
  });
  actions.appendChild(rollBtn);

  const refreshBtn = document.createElement('button');
  refreshBtn.type = 'button';
  refreshBtn.className = 'btn';
  refreshBtn.dataset.slot = 'refresh-btn';
  refreshBtn.textContent = 'Refresh';
  refreshBtn.addEventListener('click', () => {
    localActionError = null;
    bumpLocalVersion();
    const curTab = handlers.getState().backlogSubTab;
    if (curTab === 'other') {
      handlers.onLoadOtherIssues(true);
    } else {
      handlers.onLoadBacklog(true);
    }
  });
  actions.appendChild(refreshBtn);

  const newIssueBtn = document.createElement('button');
  newIssueBtn.type = 'button';
  newIssueBtn.className = 'btn btn-primary';
  newIssueBtn.dataset.slot = 'new-issue-btn';
  newIssueBtn.textContent = '+ New Issue';
  newIssueBtn.addEventListener('click', () => {
    openNewIssueDialog(handlers.getState(), handlers);
  });
  actions.appendChild(newIssueBtn);

  header.appendChild(actions);
  shell.appendChild(header);

  // Error banner
  const errorBanner = document.createElement('div');
  errorBanner.className = 'backlog-error-banner';
  errorBanner.dataset.slot = 'error-banner';
  errorBanner.setAttribute('role', 'alert');
  errorBanner.hidden = true;
  shell.appendChild(errorBanner);

  // Board-off notice
  const boardNotice = document.createElement('div');
  boardNotice.className = 'callout callout-notice backlog-board-notice';
  boardNotice.dataset.slot = 'board-notice';
  boardNotice.hidden = true;
  const noticeP = document.createElement('p');
  noticeP.className = 'backlog-notice-text';
  noticeP.appendChild(
    document.createTextNode(
      'Priority & Sprint board controls are disabled. Set '
    )
  );
  const cfgCode = document.createElement('code');
  cfgCode.textContent = '"board": { "enabled": true }';
  noticeP.appendChild(cfgCode);
  noticeP.appendChild(document.createTextNode(' in '));
  const pathCode = document.createElement('code');
  pathCode.textContent = 'factory/config.json';
  noticeP.appendChild(pathCode);
  noticeP.appendChild(
    document.createTextNode(' to triage priorities and sprints inline.')
  );
  boardNotice.appendChild(noticeP);
  shell.appendChild(boardNotice);

  // Other Repo Issues filter toolbar (mounted once so search input keeps focus)
  const otherToolbar = document.createElement('div');
  otherToolbar.className = 'filter-toolbar';
  otherToolbar.dataset.slot = 'other-toolbar';
  otherToolbar.hidden = true;

  const searchField = document.createElement('div');
  searchField.className = 'field field-search';
  const searchLabel = document.createElement('label');
  searchLabel.htmlFor = 'other-issues-search';
  searchLabel.textContent = 'Search';
  const searchInput = document.createElement('input');
  searchInput.id = 'other-issues-search';
  searchInput.type = 'search';
  searchInput.placeholder = 'Issue #, title, label, or author…';
  searchInput.addEventListener('input', (event) => {
    handlers.onOtherIssuesQueryChange(event.target.value);
  });
  searchField.appendChild(searchLabel);
  searchField.appendChild(searchInput);
  otherToolbar.appendChild(searchField);

  const otherMeta = document.createElement('div');
  otherMeta.className = 'filter-meta';
  otherMeta.dataset.slot = 'other-meta';
  otherToolbar.appendChild(otherMeta);

  shell.appendChild(otherToolbar);

  // Results panel
  const results = document.createElement('div');
  results.id = 'backlog-panel';
  results.dataset.slot = 'results';
  results.setAttribute('role', 'tabpanel');
  results.className = 'backlog-results';
  shell.appendChild(results);

  container.replaceChildren(shell);
  return shell;
}

export function renderBacklogView(container, state, handlers) {
  const triggerRender = () => {
    const latest = handlers.getState();
    if (latest.route === 'backlog') {
      renderBacklogView(container, latest, handlers);
    }
  };

  const shell = ensureBacklogShell(container, handlers, triggerRender);
  const subTab = state.backlogSubTab === 'other' ? 'other' : 'queue';

  // Lazy load on first entry (never on 5s background pipeline poll).
  // `onLoadBacklog`/`onLoadOtherIssues` synchronously update store state and
  // re-enter `renderBacklogView`; bail out of the stale outer render if so.
  if (state.capabilities?.writable) {
    if (subTab === 'queue' && state.backlog === null && !state.backlogLoading && !state.backlogError) {
      handlers.onLoadBacklog(false);
      const latest = typeof handlers.getState === 'function' ? handlers.getState() : state;
      if (latest !== state || latest.backlogLoading) {
        return;
      }
    } else if (
      subTab === 'other' &&
      state.otherIssues === null &&
      !state.otherIssuesLoading &&
      !state.otherIssuesError
    ) {
      handlers.onLoadOtherIssues(false);
      const latest = typeof handlers.getState === 'function' ? handlers.getState() : state;
      if (latest !== state || latest.otherIssuesLoading) {
        return;
      }
    }
  }

  // Update sub-tabs
  for (const btn of shell.querySelectorAll('.segmented [role="tab"]')) {
    const isSelected = btn.dataset.subtab === subTab;
    btn.setAttribute('aria-selected', String(isSelected));
    btn.tabIndex = isSelected ? 0 : -1;
  }

  const results = shell.querySelector('[data-slot="results"]');
  results.setAttribute('aria-labelledby', subTab === 'other' ? 'backlog-tab-other' : 'backlog-tab-queue');

  // Update subtitle
  const sub = shell.querySelector('[data-slot="subtitle"]');
  if (subTab === 'other') {
    if (state.otherIssuesLoading && !state.otherIssues) {
      sub.textContent = 'Loading open repository issues…';
    } else if (state.otherIssues && Array.isArray(state.otherIssues.issues)) {
      const count = state.otherIssues.issues.length;
      const queueLabel = state.capabilities?.labels?.queue || 'factory';
      sub.textContent = `${count} open ${count === 1 ? 'issue' : 'issues'} without "${queueLabel}" label`;
    } else if (state.otherIssuesError) {
      sub.textContent = 'Unable to load repository issues';
    } else {
      sub.textContent = 'Open repository issues outside the factory queue';
    }
  } else if (state.backlogLoading && !state.backlog) {
    sub.textContent = 'Loading factory queue…';
  } else if (state.backlog) {
    const items = Array.isArray(state.backlog.items) ? state.backlog.items : [];
    const parts = [`${items.length} queued ${items.length === 1 ? 'issue' : 'issues'}`];
    if (
      Number.isInteger(state.backlog.running_count) &&
      Number.isInteger(state.backlog.concurrency) &&
      state.backlog.concurrency > 0
    ) {
      parts.push(`${state.backlog.running_count} / ${state.backlog.concurrency} slots in use`);
    }
    if (state.backlog.board_enabled) {
      parts.push(formatCurrentSprintSummary(state.backlog.current_sprint));
    }
    sub.textContent = parts.join(' · ');
  } else if (state.backlogError) {
    sub.textContent = 'Unable to load factory queue';
  } else {
    sub.textContent = 'Ordered factory queue and repository intake';
  }

  // Roll Ended Sprints button
  const rollBtn = shell.querySelector('[data-slot="roll-btn"]');
  const showRoll =
    subTab === 'queue' &&
    Boolean(state.backlog?.board_enabled) &&
    Boolean(state.backlog?.current_sprint);
  rollBtn.hidden = !showRoll;
  rollBtn.disabled = rollingInFlight || Boolean(state.backlogLoading);
  rollBtn.textContent = rollingInFlight ? 'Rolling…' : 'Roll Ended Sprints';

  // Refresh button
  const refreshBtn = shell.querySelector('[data-slot="refresh-btn"]');
  const activeLoading = subTab === 'other' ? Boolean(state.otherIssuesLoading) : Boolean(state.backlogLoading);
  refreshBtn.disabled = activeLoading || rollingInFlight;
  refreshBtn.textContent = activeLoading ? 'Refreshing…' : 'Refresh';

  // Error banner
  const errorBanner = shell.querySelector('[data-slot="error-banner"]');
  const activeError =
    localActionError || (subTab === 'other' ? state.otherIssuesError : state.backlogError);
  if (activeError) {
    errorBanner.hidden = false;
    const frag = document.createDocumentFragment();
    const msgSpan = document.createElement('span');
    msgSpan.textContent = activeError;
    frag.appendChild(msgSpan);

    const retryBtn = document.createElement('button');
    retryBtn.type = 'button';
    retryBtn.className = 'btn btn-ghost btn-sm';
    retryBtn.textContent = localActionError ? 'Dismiss' : 'Retry';
    retryBtn.addEventListener('click', () => {
      if (localActionError) {
        localActionError = null;
        bumpLocalVersion();
        triggerRender();
      } else if (subTab === 'other') {
        handlers.onLoadOtherIssues(true);
      } else {
        handlers.onLoadBacklog(true);
      }
    });
    frag.appendChild(retryBtn);
    errorBanner.replaceChildren(frag);
  } else {
    errorBanner.hidden = true;
    errorBanner.replaceChildren();
  }

  // Board-off notice
  const boardNotice = shell.querySelector('[data-slot="board-notice"]');
  boardNotice.hidden = !(subTab === 'queue' && state.backlog && state.backlog.board_enabled === false);

  // Other Repo Issues toolbar
  const otherToolbar = shell.querySelector('[data-slot="other-toolbar"]');
  otherToolbar.hidden = subTab !== 'other';
  if (subTab === 'other') {
    const searchInput = shell.querySelector('#other-issues-search');
    if (document.activeElement !== searchInput && searchInput.value !== state.otherIssuesQuery) {
      searchInput.value = state.otherIssuesQuery;
    }
    const otherMeta = shell.querySelector('[data-slot="other-meta"]');
    const allIssues = Array.isArray(state.otherIssues?.issues) ? state.otherIssues.issues : [];
    const filteredCount = filterOtherIssues(allIssues, state.otherIssuesQuery).length;
    const hasQuery = state.otherIssuesQuery.trim() !== '';
    const metaFrag = document.createDocumentFragment();
    const countSpan = document.createElement('span');
    countSpan.textContent = hasQuery
      ? `Showing ${filteredCount} of ${allIssues.length}`
      : `${allIssues.length} total`;
    metaFrag.appendChild(countSpan);
    if (hasQuery) {
      const clearBtn = document.createElement('button');
      clearBtn.type = 'button';
      clearBtn.className = 'btn btn-ghost';
      clearBtn.textContent = 'Clear search';
      clearBtn.addEventListener('click', () => handlers.onOtherIssuesQueryChange(''));
      metaFrag.appendChild(clearBtn);
    }
    otherMeta.replaceChildren(metaFrag);
  }

  // Signature check so 5s background pipeline polls never disturb open <select> menus
  const sig = JSON.stringify({
    subTab,
    backlogLoading: Boolean(state.backlogLoading),
    backlogError: state.backlogError || '',
    otherLoading: Boolean(state.otherIssuesLoading),
    otherError: state.otherIssuesError || '',
    otherQuery: state.otherIssuesQuery || '',
    backlogItems: state.backlog || null,
    otherItems: state.otherIssues || null,
    queueLabel: state.capabilities?.labels?.queue || 'factory',
    localStateVersion,
  });

  if (sig === lastResultsSignature) {
    return;
  }
  lastResultsSignature = sig;

  if (subTab === 'other') {
    if (state.otherIssuesLoading && !state.otherIssues) {
      const loading = document.createElement('div');
      loading.className = 'empty-state';
      loading.setAttribute('role', 'status');
      const h2 = document.createElement('h2');
      h2.textContent = 'Loading open repository issues…';
      const p = document.createElement('p');
      p.textContent = 'Fetching non-factory issues from the forge.';
      loading.appendChild(h2);
      loading.appendChild(p);
      results.replaceChildren(loading);
      return;
    }
    if (!state.otherIssues) {
      const empty = document.createElement('div');
      empty.className = 'empty-state';
      const h2 = document.createElement('h2');
      h2.textContent = state.otherIssuesError ? 'Could not load repository issues' : 'No repository issues loaded';
      const p = document.createElement('p');
      p.textContent = 'Use Refresh above to fetch open issues from the repository.';
      empty.appendChild(h2);
      empty.appendChild(p);
      results.replaceChildren(empty);
      return;
    }
    results.replaceChildren(buildOtherIssuesTable(state.otherIssues.issues, state, handlers, triggerRender));
    return;
  }

  // Factory Queue sub-tab
  if (state.backlogLoading && !state.backlog) {
    const loading = document.createElement('div');
    loading.className = 'empty-state';
    loading.setAttribute('role', 'status');
    const h2 = document.createElement('h2');
    h2.textContent = 'Loading factory queue…';
    const p = document.createElement('p');
    p.textContent = 'Computing pickup order, sprints, and dependencies.';
    loading.appendChild(h2);
    loading.appendChild(p);
    results.replaceChildren(loading);
    return;
  }

  if (!state.backlog) {
    const empty = document.createElement('div');
    empty.className = 'empty-state';
    const h2 = document.createElement('h2');
    h2.textContent = state.backlogError ? 'Could not load factory queue' : 'Factory queue not loaded yet';
    const p = document.createElement('p');
    p.textContent = 'Use Refresh above to load the backlog.';
    empty.appendChild(h2);
    empty.appendChild(p);
    results.replaceChildren(empty);
    return;
  }

  results.replaceChildren(buildQueueTable(state.backlog, state, handlers, triggerRender));
}
