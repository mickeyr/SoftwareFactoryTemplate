import { aggregateCosts, formatCost, isCostUnknown, safeExternalUrl } from './api.js';
import { isAnswered } from './state.js';

export const LIVE_STAGES = new Set([
  'intake',
  'spec',
  'build',
  'gate',
  'review',
  'approve',
  'merging',
]);

export const WAITING_STAGES = new Set(['needs-human', 'needs-info']);
export const TERMINAL_STAGES = new Set(['merged', 'split', 'rejected']);
export const KNOWN_STAGES = new Set([...LIVE_STAGES, ...WAITING_STAGES, ...TERMINAL_STAGES]);

export const FUNNEL_SEGMENTS = [
  { id: 'needs-input', label: 'Needs Input', stages: ['needs-human', 'needs-info'], tone: 'escalation' },
  { id: 'intake-spec', label: 'Intake / Spec', stages: ['intake', 'spec'] },
  { id: 'build', label: 'Build', stages: ['build'] },
  { id: 'gate', label: 'Gate', stages: ['gate'] },
  { id: 'review', label: 'Review', stages: ['review'] },
  { id: 'approve', label: 'Approve', stages: ['approve', 'merging'] },
];

const SHORT_REVIEWER = { code: 'code', ux: 'ux', ui: 'ui', security: 'sec' };

export function jobRisk(job) {
  const r = job?.risk || job?.intake?.risk || '';
  return typeof r === 'string' ? r.toLowerCase() : '';
}

export function formatDuration(startMs, endMs) {
  if (!Number.isFinite(startMs) || !Number.isFinite(endMs)) return '—';
  const min = Math.max(0, Math.floor((endMs - startMs) / 60000));
  if (min >= 60) {
    return `${Math.floor(min / 60)}h${String(min % 60).padStart(2, '0')}m`;
  }
  return `${min}m`;
}

export function formatElapsed(job) {
  if (!job?.started) return '—';
  const start = Date.parse(job.started);
  const end = job.ended ? Date.parse(job.ended) : Date.now();
  return formatDuration(start, end);
}

export function updatingDuration(job) {
  if (!job || job.updating === undefined || job.updating === null) return null;
  const start = typeof job.updating === 'string' ? Date.parse(job.updating) : NaN;
  return Number.isFinite(start) ? formatDuration(start, Date.now()) : '';
}

export function createExternalOrPlainLink(url, text) {
  const safe = safeExternalUrl(url);
  if (safe) {
    const a = document.createElement('a');
    a.href = safe;
    a.target = '_blank';
    a.rel = 'noopener noreferrer';
    a.textContent = text;
    return a;
  }
  const span = document.createElement('span');
  span.textContent = text;
  return span;
}

export function createStagePill(stage) {
  const span = document.createElement('span');
  let cls = 'pill';
  if (LIVE_STAGES.has(stage)) cls += ' pill-stage-live';
  else if (stage === 'needs-human') cls += ' pill-stage-human';
  else if (stage === 'needs-info') cls += ' pill-stage-info';
  else if (stage === 'merged') cls += ' pill-stage-merged';
  else if (stage === 'split') cls += ' pill-stage-split';
  else if (stage === 'rejected') cls += ' pill-stage-rejected';
  span.className = cls;

  if (LIVE_STAGES.has(stage)) {
    const dot = document.createElement('span');
    dot.className = 'live-dot';
    dot.setAttribute('aria-hidden', 'true');
    span.appendChild(dot);
  }
  span.appendChild(document.createTextNode(stage || 'unknown'));
  return span;
}

export function createRiskPill(risk) {
  if (!risk) return null;
  const span = document.createElement('span');
  const known = risk === 'low' || risk === 'medium' || risk === 'high';
  span.className = known ? `pill pill-risk-${risk}` : 'pill';
  span.textContent = `risk: ${risk}`;
  return span;
}

function createVerdictChip(label, verdict, waiting, titleText) {
  const chip = document.createElement('span');
  let cls = 'verdict-chip';
  if (verdict === 'PASS' || verdict === 'CHANGES' || verdict === 'FAIL' || verdict === 'invalid') {
    cls += ` is-${verdict}`;
  } else if (waiting) {
    cls += ' is-wait';
  }
  chip.className = cls;
  chip.title = `${titleText}: ${verdict || 'pending'}`;
  chip.textContent = label;
  return chip;
}

function summarizeHarness(job) {
  const agents = job?.agents;
  if (!agents || typeof agents !== 'object') return [];
  const parts = [];
  if (agents.antigravity && typeof agents.antigravity === 'object') {
    const ag = agents.antigravity;
    const bTier = ag.builder ? `builder:${ag.builder}` : '';
    parts.push(bTier ? `AGY ${bTier}` : 'AGY');
  } else if (agents.builder) {
    parts.push(`builder:${agents.builder}`);
  }
  const ranOn = agents.ran_on;
  if (ranOn && typeof ranOn === 'object') {
    const seen = new Set(Object.values(ranOn).filter(Boolean));
    if (seen.size > 0) {
      parts.push(`ran:${[...seen].slice(0, 2).join(', ')}`);
    }
  }
  return parts;
}

export function findBacklogEnrichment(state, job) {
  if (!job?.issue) return null;
  const fromMap = state?.boardByIssue?.[job.issue];
  if (fromMap) return fromMap;
  const items = state?.backlog?.items;
  if (!Array.isArray(items)) return null;
  return items.find((item) => item.issue === job.issue) || null;
}

function fallbackEscalationSummary(job) {
  if (job.stage === 'needs-human') {
    if (job.pr) return `PR #${job.pr} is waiting for your decision — merge or send feedback.`;
    if (job.escalated_from) return `Escalated from ${job.escalated_from}; ready for human review.`;
    return 'Waiting for human decision before continuing.';
  }
  return 'Intake asked the issue author for clarification.';
}

export function isJobAnswered(job, state) {
  if (!job || job.stage !== 'needs-info') return false;
  const count = state?.intakeCounts?.[job.id];
  return isAnswered(job, Number.isInteger(count) ? count : undefined);
}

export function isUrgentWaiting(job, state) {
  return WAITING_STAGES.has(job?.stage) && !isJobAnswered(job, state);
}

function sortActiveJobs(jobs, state) {
  const rank = (j) => {
    if (j.stage === 'needs-human') return 0;
    if (j.stage === 'needs-info') return isJobAnswered(j, state) ? 2 : 1;
    return 2;
  };
  return [...jobs].sort((a, b) => {
    const aWait = rank(a);
    const bWait = rank(b);
    if (aWait !== bWait) return aWait - bWait;
    return String(b.started || '').localeCompare(String(a.started || ''));
  });
}

function matchesSearch(job, query, state = null) {
  if (!query) return true;
  const q = query.trim().toLowerCase();
  if (!q) return true;
  const enrichment = state ? findBacklogEnrichment(state, job) : null;
  const haystack = [
    job.id,
    `#${job.issue}`,
    job.pr ? `#${job.pr}` : '',
    job.title,
    job.branch,
    job.stage,
    jobRisk(job),
    enrichment?.priority || '',
    enrichment?.sprint_title || '',
  ]
    .filter(Boolean)
    .join(' ')
    .toLowerCase();
  return haystack.includes(q);
}

// ---- Render Cache & Focus / Scroll Helpers -------------------------------

const escalationState = new WeakMap();
const pipelineShellState = new WeakMap();
const historyShellState = new WeakMap();

function liveStatus(state) {
  if (!state?.live) return null;
  return {
    branch: state.live.branch || '',
    ok: Boolean(state.live.ok),
    loading: Boolean(state.live.loading),
    error: state.live.error || '',
  };
}

function isDescendant(root, node) {
  if (!root || !node) return false;
  if (typeof root.contains === 'function') return root.contains(node);
  let cur = node;
  while (cur) {
    if (cur === root) return true;
    cur = cur.parentNode || null;
  }
  return false;
}

function findFocusedDataset(root, key) {
  const active = typeof document !== 'undefined' ? document.activeElement : null;
  if (!active || !isDescendant(root, active)) return null;
  let cur = active;
  while (cur && cur !== root) {
    if (cur.dataset && cur.dataset[key]) return cur.dataset[key];
    cur = cur.parentNode || null;
  }
  return null;
}

function restoreFocusedDataset(root, selector, key, value) {
  if (!value || !root.querySelectorAll) return;
  for (const el of root.querySelectorAll(selector)) {
    if (el.dataset && el.dataset[key] === value && typeof el.focus === 'function') {
      el.focus({ preventScroll: true });
      return;
    }
  }
}

function replacePreservingScrollAndFocus(resultsEl, nextContent) {
  const prevWrapper = resultsEl.querySelector?.('.table-wrapper') || null;
  const prevScrollLeft = prevWrapper ? Number(prevWrapper.scrollLeft) || 0 : 0;
  const wasWrapperFocused = Boolean(
    prevWrapper && typeof document !== 'undefined' && document.activeElement === prevWrapper
  );
  const focusedJobId = findFocusedDataset(resultsEl, 'jobId');

  resultsEl.replaceChildren(nextContent);

  const nextWrapper = resultsEl.querySelector?.('.table-wrapper') || null;
  if (nextWrapper && prevScrollLeft > 0) {
    nextWrapper.scrollLeft = prevScrollLeft;
  }
  if (focusedJobId) {
    restoreFocusedDataset(resultsEl, '[data-job-id]', 'jobId', focusedJobId);
  } else if (wasWrapperFocused && nextWrapper && typeof nextWrapper.focus === 'function') {
    nextWrapper.focus({ preventScroll: true });
  }
}

function serializeJobForActive(job, state) {
  return {
    id: job.id,
    title: job.title || '',
    stage: job.stage || '',
    branch: job.branch || '',
    updating: job.updating ?? null,
    round: job.round ?? null,
    round_limit: job.round_limit ?? null,
    escalated_from: job.escalated_from || '',
    gate: job.gate || null,
    reviews: job.reviews || null,
    risk: jobRisk(job),
    person_decides: Boolean(job.person_decides),
    agents: job.agents || null,
    issue: job.issue ?? null,
    issue_url: job.issue_url || '',
    pr: job.pr ?? null,
    pr_url: job.pr_url || '',
    cost_usd: job.cost_usd ?? null,
    cost_known: job.cost_known ?? null,
    started: job.started || '',
    ended: job.ended || '',
    answered: isJobAnswered(job, state),
    enrichment: findBacklogEnrichment(state, job),
    roundVerdicts: state.roundVerdicts?.[job.id] || null,
  };
}

function serializeJobForHistory(job) {
  return {
    id: job.id,
    title: job.title || '',
    stage: job.stage || '',
    slices: Array.isArray(job.slices) ? job.slices : null,
    branch: job.branch || '',
    risk: jobRisk(job),
    round: job.round ?? null,
    issue: job.issue ?? null,
    issue_url: job.issue_url || '',
    pr: job.pr ?? null,
    pr_url: job.pr_url || '',
    cost_usd: job.cost_usd ?? null,
    cost_known: job.cost_known ?? null,
    started: job.started || '',
    ended: job.ended || '',
  };
}

// ---- Escalation Band ------------------------------------------------------

export function renderEscalationBand(container, state, onOpenJob) {
  const waiting = (state.jobs || [])
    .filter((j) => isUrgentWaiting(j, state))
    .sort((a, b) => {
      if (a.stage !== b.stage) return a.stage === 'needs-human' ? -1 : 1;
      return String(b.started || '').localeCompare(String(a.started || ''));
    });

  const prev = escalationState.get(container);
  if (waiting.length === 0) {
    if (prev?.sig === 'empty' && container.hidden && container.childNodes.length === 0) {
      return;
    }
    container.hidden = true;
    container.replaceChildren();
    escalationState.set(container, { sig: 'empty' });
    return;
  }

  const sig = JSON.stringify({
    writable: Boolean(state.capabilities?.writable),
    live: liveStatus(state),
    answeredVersion: state.answeredVersion || 0,
    waiting: waiting.map((job) => ({
      id: job.id,
      stage: job.stage,
      issue: job.issue ?? null,
      pr: job.pr ?? null,
      person_decides: Boolean(job.person_decides),
      title: job.title || '',
      escalated_from: job.escalated_from || '',
      started: job.started || '',
      summary: state.escalationSummaries?.[job.id] || '',
    })),
  });

  if (prev?.sig === sig && !container.hidden && container.childNodes.length > 0) {
    return;
  }

  const focusedJobId = findFocusedDataset(container, 'jobId');
  container.hidden = false;
  const frag = document.createDocumentFragment();

  const stripe = document.createElement('div');
  stripe.className = 'escalation-stripe';
  stripe.setAttribute('aria-hidden', 'true');
  frag.appendChild(stripe);

  const inner = document.createElement('div');
  inner.className = 'escalation-inner';

  const head = document.createElement('div');
  head.className = 'escalation-head';

  const title = document.createElement('h2');
  title.className = 'escalation-title';
  const bolt = document.createElement('span');
  bolt.className = 'escalation-bolt';
  bolt.setAttribute('aria-hidden', 'true');
  bolt.textContent = '⚡';
  title.appendChild(bolt);
  title.appendChild(
    document.createTextNode(
      waiting.length === 1 ? '1 job needs your input' : `${waiting.length} jobs need your input`
    )
  );
  head.appendChild(title);

  const note = document.createElement('span');
  note.className = 'escalation-note';
  note.textContent = 'Select a job to inspect proof, reviews, and next steps.';
  head.appendChild(note);
  inner.appendChild(head);

  const chips = document.createElement('div');
  chips.className = 'escalation-chips';

  for (const job of waiting) {
    const btn = document.createElement('button');
    btn.type = 'button';
    btn.className = `esc-chip ${job.stage === 'needs-human' ? 'is-human' : 'is-info'}`;
    btn.dataset.jobId = job.id;
    btn.addEventListener('click', () => onOpenJob(job.id, 'overview'));

    const top = document.createElement('div');
    top.className = 'esc-chip-top';

    const stageEl = document.createElement('span');
    stageEl.className = 'esc-stage';
    stageEl.textContent = job.stage;
    top.appendChild(stageEl);

    const issueEl = document.createElement('span');
    issueEl.className = 'esc-issue';
    issueEl.textContent = `#${job.issue}${job.pr ? ` · PR #${job.pr}` : ''}`;
    top.appendChild(issueEl);

    if (job.person_decides) {
      const pd = document.createElement('span');
      pd.className = 'esc-stage';
      pd.textContent = 'person decides';
      top.appendChild(pd);
    }

    const cta = document.createElement('span');
    cta.className = 'esc-cta';
    if (job.stage === 'needs-human') {
      cta.textContent = job.pr ? 'Review & Merge →' : 'Review →';
    } else {
      cta.textContent = 'Answer →';
    }
    top.appendChild(cta);
    btn.appendChild(top);

    const jobTitle = document.createElement('div');
    jobTitle.className = 'esc-chip-title';
    jobTitle.textContent = job.title || job.id;
    btn.appendChild(jobTitle);

    const summary = document.createElement('div');
    summary.className = 'esc-chip-summary';
    summary.textContent = state.escalationSummaries?.[job.id] || fallbackEscalationSummary(job);
    btn.appendChild(summary);

    chips.appendChild(btn);
  }

  inner.appendChild(chips);
  frag.appendChild(inner);
  container.replaceChildren(frag);
  restoreFocusedDataset(container, '[data-job-id]', 'jobId', focusedJobId);
  escalationState.set(container, { sig });
}

// ---- Active Pipeline View -------------------------------------------------

function renderCurrentChecksCell(job, state) {
  const wrap = document.createElement('div');
  wrap.className = 'cell-stack';

  if (!job.round) {
    const empty = document.createElement('span');
    empty.className = 'cell-sub';
    empty.textContent = 'Not built yet';
    wrap.appendChild(empty);
    return wrap;
  }

  const row = document.createElement('div');
  row.className = 'chip-row';

  const latestRound = state.roundVerdicts?.[job.id]?.[job.round];
  const gateVal = job.gate || latestRound?.gate || 'pending';
  row.appendChild(createVerdictChip('gate', gateVal, job.stage === 'gate', 'gate'));

  const reviewers = Object.keys(job.agents?.reviewers || {});
  if (gateVal === 'PASS' || Object.keys(job.reviews || {}).length > 0) {
    const reviewsMap = Object.keys(job.reviews || {}).length > 0 ? job.reviews : latestRound?.reviews || {};
    const names = reviewers.length > 0 ? reviewers : Object.keys(reviewsMap);
    for (const r of names) {
      const verdict = reviewsMap[r] || 'pending';
      row.appendChild(
        createVerdictChip(SHORT_REVIEWER[r] || r, verdict, job.stage === 'review', `review-${r}`)
      );
    }
  }
  wrap.appendChild(row);
  return wrap;
}

function buildActiveTable(jobs, state, onOpenJob) {
  const wrapper = document.createElement('div');
  wrapper.className = 'table-wrapper';
  wrapper.tabIndex = 0;
  wrapper.setAttribute('role', 'region');
  wrapper.setAttribute('aria-labelledby', 'pipeline-table-caption');

  const table = document.createElement('table');
  table.className = 'data-table';

  const caption = document.createElement('caption');
  caption.id = 'pipeline-table-caption';
  caption.className = 'visually-hidden';
  caption.textContent = 'Active software factory pipeline jobs';
  table.appendChild(caption);

  const thead = document.createElement('thead');
  const headRow = document.createElement('tr');
  for (const colTitle of ['Job', 'Stage', 'Checks & Reviews', 'Risk & Harness', 'Links', 'Cost & Time']) {
    const th = document.createElement('th');
    th.scope = 'col';
    th.textContent = colTitle;
    headRow.appendChild(th);
  }
  thead.appendChild(headRow);
  table.appendChild(thead);

  const tbody = document.createElement('tbody');
  for (const job of jobs) {
    const answered = isJobAnswered(job, state);
    const tr = document.createElement('tr');
    if (job.id === state.selectedJobId) tr.classList.add('is-selected');
    if (job.stage === 'needs-human') tr.classList.add('is-human');
    else if (answered) tr.classList.add('is-answered');
    else if (job.stage === 'needs-info') tr.classList.add('is-info');

    tr.addEventListener('click', (event) => {
      if (event.target.closest('a, button')) return;
      onOpenJob(job.id, 'overview');
    });

    // Col 1: Job
    const tdJob = document.createElement('td');
    const jobCell = document.createElement('div');
    jobCell.className = 'job-cell';

    const top = document.createElement('div');
    top.className = 'job-cell-top';
    const idEl = document.createElement('span');
    idEl.className = 'job-id';
    idEl.textContent = job.id;
    top.appendChild(idEl);

    const enrichment = findBacklogEnrichment(state, job);
    if (enrichment?.priority) {
      const p = document.createElement('span');
      p.className = 'pill pill-priority';
      p.textContent = enrichment.priority;
      top.appendChild(p);
    }
    if (enrichment?.sprint_title) {
      const sp = document.createElement('span');
      sp.className = 'pill pill-sprint';
      sp.textContent = enrichment.sprint_title;
      top.appendChild(sp);
    }
    jobCell.appendChild(top);

    const titleBtn = document.createElement('button');
    titleBtn.type = 'button';
    titleBtn.className = 'job-open-btn';
    titleBtn.dataset.jobId = job.id;
    titleBtn.textContent = job.title || job.id;
    titleBtn.addEventListener('click', () => onOpenJob(job.id, 'overview'));
    jobCell.appendChild(titleBtn);

    if (job.branch) {
      const br = document.createElement('span');
      br.className = 'job-branch';
      br.title = job.branch;
      br.textContent = job.branch;
      jobCell.appendChild(br);
    }

    const upd = updatingDuration(job);
    if (upd !== null) {
      const updEl = document.createElement('span');
      updEl.className = 'job-updating';
      updEl.title = 'factory/bin/job update is merging the base branch into this branch and running the gate';
      updEl.textContent = `Updating branch${upd ? ` · started ${upd} ago` : ''}`;
      jobCell.appendChild(updEl);
    }
    tdJob.appendChild(jobCell);
    tr.appendChild(tdJob);

    // Col 2: Stage
    const tdStage = document.createElement('td');
    const stageStack = document.createElement('div');
    stageStack.className = 'cell-stack';
    const stagePills = document.createElement('div');
    stagePills.className = 'chip-row';
    stagePills.appendChild(createStagePill(job.stage));
    if (answered) {
      const ansPill = document.createElement('span');
      ansPill.className = 'pill pill-answered';
      ansPill.title = 'Answered — ready for /factory run';
      ansPill.textContent = 'Answered';
      stagePills.appendChild(ansPill);
    }
    stageStack.appendChild(stagePills);
    if (answered) {
      const readySub = document.createElement('span');
      readySub.className = 'cell-sub';
      readySub.textContent = 'ready for /factory run';
      stageStack.appendChild(readySub);
    }
    if (job.round) {
      const roundSub = document.createElement('span');
      roundSub.className = 'cell-sub';
      roundSub.textContent = job.round_limit
        ? `Round ${job.round} / ${job.round_limit}`
        : `Round ${job.round}`;
      stageStack.appendChild(roundSub);
    }
    if (job.escalated_from) {
      const escFrom = document.createElement('span');
      escFrom.className = 'cell-sub';
      escFrom.textContent = `from ${job.escalated_from}`;
      stageStack.appendChild(escFrom);
    }
    tdStage.appendChild(stageStack);
    tr.appendChild(tdStage);

    // Col 3: Checks & Reviews
    const tdChecks = document.createElement('td');
    tdChecks.appendChild(renderCurrentChecksCell(job, state));
    tr.appendChild(tdChecks);

    // Col 4: Risk & Harness
    const tdRisk = document.createElement('td');
    const riskStack = document.createElement('div');
    riskStack.className = 'cell-stack';
    const badges = document.createElement('div');
    badges.className = 'chip-row';
    const rPill = createRiskPill(jobRisk(job));
    if (rPill) badges.appendChild(rPill);
    if (job.person_decides) {
      const pd = document.createElement('span');
      pd.className = 'pill pill-person';
      pd.textContent = 'person decides';
      badges.appendChild(pd);
    }
    if (badges.childNodes.length > 0) {
      riskStack.appendChild(badges);
    } else {
      const pending = document.createElement('span');
      pending.className = 'cell-sub';
      pending.textContent = '—';
      riskStack.appendChild(pending);
    }
    const harnessParts = summarizeHarness(job);
    if (harnessParts.length > 0) {
      const hSub = document.createElement('span');
      hSub.className = 'cell-sub';
      hSub.textContent = harnessParts.join(' · ');
      riskStack.appendChild(hSub);
    }
    tdRisk.appendChild(riskStack);
    tr.appendChild(tdRisk);

    // Col 5: Links
    const tdLinks = document.createElement('td');
    const linksWrap = document.createElement('div');
    linksWrap.className = 'cell-links';
    linksWrap.appendChild(createExternalOrPlainLink(job.issue_url, `Issue #${job.issue}`));
    if (job.pr) {
      linksWrap.appendChild(createExternalOrPlainLink(job.pr_url, `PR #${job.pr}`));
    }
    tdLinks.appendChild(linksWrap);
    tr.appendChild(tdLinks);

    // Col 6: Cost & Time
    const tdCost = document.createElement('td');
    const costStack = document.createElement('div');
    costStack.className = 'cell-stack';
    const costEl = document.createElement('span');
    costEl.className = isCostUnknown(job) ? 'mono cost-unknown' : 'mono';
    costEl.textContent = formatCost(job);
    costStack.appendChild(costEl);
    const timeEl = document.createElement('span');
    timeEl.className = 'cell-sub';
    timeEl.textContent = formatElapsed(job);
    costStack.appendChild(timeEl);
    tdCost.appendChild(costStack);
    tr.appendChild(tdCost);

    tbody.appendChild(tr);
  }

  table.appendChild(tbody);
  wrapper.appendChild(table);
  return wrapper;
}

function buildBoardCard(job, state, onOpenJob) {
  const answered = isJobAnswered(job, state);
  const card = document.createElement('article');
  card.className = 'board-card';
  if (job.stage === 'needs-human') card.classList.add('is-human');
  else if (answered) card.classList.add('is-answered');
  else if (job.stage === 'needs-info') card.classList.add('is-info');

  card.addEventListener('click', (event) => {
    if (event.target.closest('a, button')) return;
    onOpenJob(job.id, 'overview');
  });

  const top = document.createElement('div');
  top.className = 'board-card-top';
  const idEl = document.createElement('span');
  idEl.className = 'job-id';
  idEl.textContent = job.id;
  top.appendChild(idEl);
  top.appendChild(createStagePill(job.stage));
  card.appendChild(top);

  const titleBtn = document.createElement('button');
  titleBtn.type = 'button';
  titleBtn.className = 'job-open-btn';
  titleBtn.dataset.jobId = job.id;
  titleBtn.textContent = job.title || job.id;
  titleBtn.addEventListener('click', () => onOpenJob(job.id, 'overview'));
  card.appendChild(titleBtn);

  const links = document.createElement('div');
  links.className = 'chip-row mono';
  links.style.fontSize = '11.5px';
  links.style.gap = '10px';
  links.appendChild(createExternalOrPlainLink(job.issue_url, `Issue #${job.issue}`));
  if (job.pr) {
    links.appendChild(createExternalOrPlainLink(job.pr_url, `PR #${job.pr}`));
  }
  card.appendChild(links);

  const upd = updatingDuration(job);
  if (upd !== null) {
    const updEl = document.createElement('div');
    updEl.className = 'job-updating';
    updEl.textContent = `Updating branch${upd ? ` · ${upd} ago` : ''}`;
    card.appendChild(updEl);
  }

  if (job.round) {
    const roundsWrap = document.createElement('div');
    roundsWrap.className = 'board-card-rounds';
    const verdictsByRound = state.roundVerdicts?.[job.id] || {};
    const reviewers = Object.keys(job.agents?.reviewers || {});
    for (let r = 1; r <= job.round; r++) {
      const row = document.createElement('div');
      row.className = 'round-row';
      const rn = document.createElement('span');
      rn.className = 'round-num';
      rn.textContent = `R${r}`;
      row.appendChild(rn);

      const v = verdictsByRound[r];
      const current = r === job.round;
      const gateVal = v?.gate || (current ? job.gate : null) || 'pending';
      const chips = document.createElement('div');
      chips.className = 'chip-row';
      chips.appendChild(createVerdictChip('gate', gateVal, current && job.stage === 'gate', 'gate'));
      if (gateVal === 'PASS') {
        const revMap = v?.reviews && Object.keys(v.reviews).length > 0
          ? v.reviews
          : current
            ? job.reviews || {}
            : {};
        for (const rev of reviewers) {
          chips.appendChild(
            createVerdictChip(
              SHORT_REVIEWER[rev] || rev,
              revMap[rev] || 'pending',
              current && job.stage === 'review',
              `review-${rev}`
            )
          );
        }
      }
      row.appendChild(chips);
      roundsWrap.appendChild(row);
    }
    card.appendChild(roundsWrap);
  }

  const badges = document.createElement('div');
  badges.className = 'chip-row';
  if (answered) {
    const ansPill = document.createElement('span');
    ansPill.className = 'pill pill-answered';
    ansPill.title = 'Answered — ready for /factory run';
    ansPill.textContent = 'Answered';
    badges.appendChild(ansPill);
  }
  const rPill = createRiskPill(jobRisk(job));
  if (rPill) badges.appendChild(rPill);
  if (job.person_decides) {
    const pd = document.createElement('span');
    pd.className = 'pill pill-person';
    pd.textContent = 'person decides';
    badges.appendChild(pd);
  }
  const enrichment = findBacklogEnrichment(state, job);
  if (enrichment?.priority) {
    const p = document.createElement('span');
    p.className = 'pill pill-priority';
    p.textContent = enrichment.priority;
    badges.appendChild(p);
  }
  if (enrichment?.sprint_title) {
    const sp = document.createElement('span');
    sp.className = 'pill pill-sprint';
    sp.textContent = enrichment.sprint_title;
    badges.appendChild(sp);
  }
  if (badges.childNodes.length > 0) card.appendChild(badges);

  const meta = document.createElement('div');
  meta.className = 'board-card-meta';
  const costEl = document.createElement('span');
  costEl.className = isCostUnknown(job) ? 'cost-unknown' : '';
  costEl.textContent = formatCost(job);
  const timeEl = document.createElement('span');
  timeEl.textContent = formatElapsed(job);
  meta.appendChild(costEl);
  meta.appendChild(timeEl);
  card.appendChild(meta);

  return card;
}

function buildAdaptiveBoard(jobs, state, onOpenJob) {
  const frag = document.createDocumentFragment();
  const buckets = FUNNEL_SEGMENTS.map((seg) => ({
    seg,
    items: jobs.filter((j) => seg.stages.includes(j.stage)),
  }));
  const nonEmpty = buckets.filter((b) => b.items.length > 0);
  const hiddenCount = buckets.length - nonEmpty.length;

  if (hiddenCount > 0) {
    const notice = document.createElement('div');
    notice.className = 'board-notice';
    notice.textContent = `Showing ${nonEmpty.length} active ${nonEmpty.length === 1 ? 'column' : 'columns'} (${hiddenCount} empty ${hiddenCount === 1 ? 'stage' : 'stages'} collapsed).`;
    frag.appendChild(notice);
  }

  const grid = document.createElement('div');
  grid.className = 'board-grid';

  for (const { seg, items } of nonEmpty) {
    const col = document.createElement('section');
    const hasUrgent = seg.tone === 'escalation' && items.some((j) => isUrgentWaiting(j, state));
    col.className = `board-col ${hasUrgent ? 'is-escalation' : ''}`;
    col.setAttribute('aria-label', seg.label);

    const head = document.createElement('div');
    head.className = 'board-col-head';
    const h2 = document.createElement('h2');
    h2.className = 'board-col-title';
    h2.textContent = seg.label;
    const count = document.createElement('span');
    count.className = 'board-col-count';
    count.textContent = String(items.length);
    head.appendChild(h2);
    head.appendChild(count);
    col.appendChild(head);

    for (const job of items) {
      col.appendChild(buildBoardCard(job, state, onOpenJob));
    }
    grid.appendChild(col);
  }

  frag.appendChild(grid);
  return frag;
}

function ensurePipelineShell(container, handlers) {
  let shell = container.querySelector('[data-view="active"]');
  if (shell) return shell;

  shell = document.createElement('div');
  shell.dataset.view = 'active';
  shell.style.display = 'contents';

  // Header
  const header = document.createElement('div');
  header.className = 'view-header';

  const titleGroup = document.createElement('div');
  titleGroup.className = 'view-title-group';
  const h1 = document.createElement('h1');
  h1.className = 'view-title';
  h1.textContent = 'Active Pipeline';
  const sub = document.createElement('p');
  sub.className = 'view-subtitle';
  sub.dataset.slot = 'subtitle';
  titleGroup.appendChild(h1);
  titleGroup.appendChild(sub);
  header.appendChild(titleGroup);

  const actions = document.createElement('div');
  actions.className = 'view-actions';

  const seg = document.createElement('div');
  seg.className = 'segmented';
  seg.setAttribute('role', 'group');
  seg.setAttribute('aria-label', 'Pipeline layout');

  const tableBtn = document.createElement('button');
  tableBtn.type = 'button';
  tableBtn.dataset.mode = 'table';
  tableBtn.textContent = 'Table';
  tableBtn.addEventListener('click', () => handlers.onViewModeChange('table'));

  const boardBtn = document.createElement('button');
  boardBtn.type = 'button';
  boardBtn.dataset.mode = 'board';
  boardBtn.textContent = 'Board';
  boardBtn.addEventListener('click', () => handlers.onViewModeChange('board'));

  seg.appendChild(tableBtn);
  seg.appendChild(boardBtn);
  actions.appendChild(seg);

  const refreshBtn = document.createElement('button');
  refreshBtn.type = 'button';
  refreshBtn.className = 'btn';
  refreshBtn.textContent = 'Refresh';
  refreshBtn.addEventListener('click', () => handlers.onRefresh());
  actions.appendChild(refreshBtn);

  header.appendChild(actions);
  shell.appendChild(header);

  // Funnel
  const funnel = document.createElement('div');
  funnel.className = 'funnel-bar';
  funnel.dataset.slot = 'funnel';
  funnel.setAttribute('role', 'group');
  funnel.setAttribute('aria-label', 'Filter active jobs by stage');
  shell.appendChild(funnel);

  // Filter toolbar
  const toolbar = document.createElement('div');
  toolbar.className = 'filter-toolbar';

  const searchField = document.createElement('div');
  searchField.className = 'field field-search';
  const searchLabel = document.createElement('label');
  searchLabel.htmlFor = 'pipeline-search';
  searchLabel.textContent = 'Search';
  const searchInput = document.createElement('input');
  searchInput.id = 'pipeline-search';
  searchInput.type = 'search';
  searchInput.placeholder = 'Issue #, title, branch, or job id…';
  searchInput.addEventListener('input', (e) => handlers.onFilterChange({ query: e.target.value }));
  searchField.appendChild(searchLabel);
  searchField.appendChild(searchInput);
  toolbar.appendChild(searchField);

  const riskField = document.createElement('div');
  riskField.className = 'field';
  const riskLabel = document.createElement('label');
  riskLabel.htmlFor = 'pipeline-risk';
  riskLabel.textContent = 'Risk';
  const riskSelect = document.createElement('select');
  riskSelect.id = 'pipeline-risk';
  for (const [val, text] of [
    ['all', 'All risks'],
    ['high', 'High'],
    ['medium', 'Medium'],
    ['low', 'Low'],
  ]) {
    const opt = document.createElement('option');
    opt.value = val;
    opt.textContent = text;
    riskSelect.appendChild(opt);
  }
  riskSelect.addEventListener('change', (e) => handlers.onFilterChange({ risk: e.target.value }));
  riskField.appendChild(riskLabel);
  riskField.appendChild(riskSelect);
  toolbar.appendChild(riskField);

  const filterMeta = document.createElement('div');
  filterMeta.className = 'filter-meta';
  filterMeta.dataset.slot = 'filter-meta';
  toolbar.appendChild(filterMeta);

  shell.appendChild(toolbar);

  // Results region
  const results = document.createElement('div');
  results.dataset.slot = 'results';
  results.style.display = 'flex';
  results.style.flexDirection = 'column';
  results.style.gap = '12px';
  shell.appendChild(results);

  container.replaceChildren(shell);
  return shell;
}

export function renderPipelineView(container, state, handlers) {
  const shell = ensurePipelineShell(container, handlers);
  let cache = pipelineShellState.get(shell);
  if (!cache) {
    cache = { funnelSig: '', metaSig: '', resultsSig: '' };
    pipelineShellState.set(shell, cache);
  }

  const activeJobs = sortActiveJobs(
    (state.jobs || []).filter((j) => KNOWN_STAGES.has(j.stage) && !TERMINAL_STAGES.has(j.stage)),
    state
  );
  const runningCount = activeJobs.filter((j) => LIVE_STAGES.has(j.stage)).length;
  const waitingCount = activeJobs.filter((j) => isUrgentWaiting(j, state)).length;
  const answeredCount = activeJobs.filter((j) => isJobAnswered(j, state)).length;

  const sub = shell.querySelector('[data-slot="subtitle"]');
  const nextSub =
    `${activeJobs.length} active · ${runningCount} running · ${waitingCount} waiting for input` +
    (answeredCount > 0 ? ` · ${answeredCount} answered` : '');
  if (sub.textContent !== nextSub) {
    sub.textContent = nextSub;
  }

  for (const btn of shell.querySelectorAll('.segmented button')) {
    const pressed = String(btn.dataset.mode === state.viewMode);
    if (btn.getAttribute('aria-pressed') !== pressed) {
      btn.setAttribute('aria-pressed', pressed);
    }
  }

  // Sync filter inputs only when unfocused or out of sync
  const searchInput = shell.querySelector('#pipeline-search');
  if (document.activeElement !== searchInput && searchInput.value !== state.filters.query) {
    searchInput.value = state.filters.query;
  }
  const riskSelect = shell.querySelector('#pipeline-risk');
  if (riskSelect.value !== state.filters.risk) {
    riskSelect.value = state.filters.risk;
  }

  // Render 6-segment funnel
  const funnel = shell.querySelector('[data-slot="funnel"]');
  const segmentStats = FUNNEL_SEGMENTS.map((seg) => {
    const matching = activeJobs.filter((j) => seg.stages.includes(j.stage));
    const count = matching.length;
    const urgentCount =
      seg.tone === 'escalation' ? matching.filter((j) => isUrgentWaiting(j, state)).length : count;
    return { seg, count, urgentCount };
  });
  const funnelSig = JSON.stringify({
    stage: state.filters?.stage || 'all',
    writable: Boolean(state.capabilities?.writable),
    live: liveStatus(state),
    segments: segmentStats.map(({ seg, count, urgentCount }) => [seg.id, count, urgentCount]),
  });

  if (funnelSig !== cache.funnelSig || funnel.childNodes.length === 0) {
    const focusedStage = findFocusedDataset(funnel, 'stage');
    const funnelFrag = document.createDocumentFragment();
    for (const { seg, count, urgentCount } of segmentStats) {
      const btn = document.createElement('button');
      btn.type = 'button';
      btn.className = 'funnel-seg';
      btn.dataset.stage = seg.id;
      if (seg.tone === 'escalation' && urgentCount > 0) btn.classList.add('is-escalation');
      if (urgentCount > 0) btn.classList.add('has-items');
      else if (count === 0) btn.classList.add('is-zero');
      const selected = state.filters.stage === seg.id;
      btn.setAttribute('aria-pressed', String(selected));
      btn.addEventListener('click', () => {
        handlers.onFilterChange({ stage: selected ? 'all' : seg.id });
      });

      const lbl = document.createElement('span');
      lbl.className = 'funnel-label';
      lbl.textContent = seg.label;
      const cnt = document.createElement('span');
      cnt.className = 'funnel-count';
      cnt.textContent = String(count);
      btn.appendChild(lbl);
      btn.appendChild(cnt);
      funnelFrag.appendChild(btn);
    }
    funnel.replaceChildren(funnelFrag);
    restoreFocusedDataset(funnel, '[data-stage]', 'stage', focusedStage);
    cache.funnelSig = funnelSig;
  }

  // Apply filters
  const activeSeg = FUNNEL_SEGMENTS.find((s) => s.id === state.filters.stage);
  const filtered = activeJobs.filter((j) => {
    if (activeSeg && !activeSeg.stages.includes(j.stage)) return false;
    if (state.filters.risk !== 'all' && jobRisk(j) !== state.filters.risk) return false;
    if (!matchesSearch(j, state.filters.query, state)) return false;
    return true;
  });

  const hasFilters =
    state.filters.stage !== 'all' || state.filters.risk !== 'all' || state.filters.query.trim() !== '';
  const filterMeta = shell.querySelector('[data-slot="filter-meta"]');
  const metaSig = `${hasFilters}|${filtered.length}|${activeJobs.length}`;
  if (metaSig !== cache.metaSig || filterMeta.childNodes.length === 0) {
    const metaFrag = document.createDocumentFragment();
    const countSpan = document.createElement('span');
    countSpan.textContent = hasFilters
      ? `Showing ${filtered.length} of ${activeJobs.length}`
      : `${activeJobs.length} total`;
    metaFrag.appendChild(countSpan);

    if (hasFilters) {
      const resetBtn = document.createElement('button');
      resetBtn.type = 'button';
      resetBtn.className = 'btn btn-ghost';
      resetBtn.textContent = 'Clear filters';
      resetBtn.addEventListener('click', () => {
        handlers.onFilterChange({ query: '', stage: 'all', risk: 'all' });
      });
      metaFrag.appendChild(resetBtn);
    }
    filterMeta.replaceChildren(metaFrag);
    cache.metaSig = metaSig;
  }

  // Results
  const results = shell.querySelector('[data-slot="results"]');
  const resultsSig = JSON.stringify({
    activeCount: activeJobs.length,
    viewMode: state.viewMode || 'table',
    selectedJobId: state.selectedJobId || null,
    filters: {
      stage: state.filters?.stage || 'all',
      risk: state.filters?.risk || 'all',
      query: state.filters?.query || '',
    },
    writable: Boolean(state.capabilities?.writable),
    live: liveStatus(state),
    answeredVersion: state.answeredVersion || 0,
    timeBucket: activeJobs.length > 0 ? Math.floor(Date.now() / 60000) : 0,
    jobs: filtered.map((job) => serializeJobForActive(job, state)),
  });

  if (resultsSig === cache.resultsSig && results.childNodes.length > 0) {
    return;
  }

  if (filtered.length === 0) {
    const empty = document.createElement('div');
    empty.className = 'empty-state';
    const h2 = document.createElement('h2');
    h2.textContent = activeJobs.length === 0 ? 'No active jobs in the pipeline' : 'No jobs match your filters';
    const p = document.createElement('p');
    p.textContent =
      activeJobs.length === 0
        ? 'Run /factory run in your repository to pick up queued issues.'
        : 'Try clearing the search query or stage/risk filter.';
    empty.appendChild(h2);
    empty.appendChild(p);
    replacePreservingScrollAndFocus(results, empty);
    cache.resultsSig = resultsSig;
    return;
  }

  const nextContent =
    state.viewMode === 'board'
      ? buildAdaptiveBoard(filtered, state, handlers.onOpenJob)
      : buildActiveTable(filtered, state, handlers.onOpenJob);
  replacePreservingScrollAndFocus(results, nextContent);
  cache.resultsSig = resultsSig;
}

// ---- History View ---------------------------------------------------------

function ensureHistoryShell(container, handlers) {
  let shell = container.querySelector('[data-view="history"]');
  if (shell) return shell;

  shell = document.createElement('div');
  shell.dataset.view = 'history';
  shell.style.display = 'contents';

  const header = document.createElement('div');
  header.className = 'view-header';
  const titleGroup = document.createElement('div');
  titleGroup.className = 'view-title-group';
  const h1 = document.createElement('h1');
  h1.className = 'view-title';
  h1.textContent = 'History';
  const sub = document.createElement('p');
  sub.className = 'view-subtitle';
  sub.dataset.slot = 'subtitle';
  titleGroup.appendChild(h1);
  titleGroup.appendChild(sub);
  header.appendChild(titleGroup);

  const actions = document.createElement('div');
  actions.className = 'view-actions';
  const refreshBtn = document.createElement('button');
  refreshBtn.type = 'button';
  refreshBtn.className = 'btn';
  refreshBtn.textContent = 'Refresh';
  refreshBtn.addEventListener('click', () => handlers.onRefresh());
  actions.appendChild(refreshBtn);
  header.appendChild(actions);
  shell.appendChild(header);

  const kpis = document.createElement('div');
  kpis.className = 'kpi-strip';
  kpis.dataset.slot = 'kpis';
  shell.appendChild(kpis);

  const toolbar = document.createElement('div');
  toolbar.className = 'filter-toolbar';

  const searchField = document.createElement('div');
  searchField.className = 'field field-search';
  const searchLabel = document.createElement('label');
  searchLabel.htmlFor = 'history-search';
  searchLabel.textContent = 'Search';
  const searchInput = document.createElement('input');
  searchInput.id = 'history-search';
  searchInput.type = 'search';
  searchInput.placeholder = 'Filter completed jobs…';
  searchInput.addEventListener('input', (e) => handlers.onHistoryFilterChange({ query: e.target.value }));
  searchField.appendChild(searchLabel);
  searchField.appendChild(searchInput);
  toolbar.appendChild(searchField);

  const stageField = document.createElement('div');
  stageField.className = 'field';
  const stageLabel = document.createElement('label');
  stageLabel.htmlFor = 'history-stage';
  stageLabel.textContent = 'Outcome';
  const stageSelect = document.createElement('select');
  stageSelect.id = 'history-stage';
  for (const [val, text] of [
    ['all', 'All outcomes'],
    ['merged', 'Merged'],
    ['split', 'Split'],
    ['rejected', 'Rejected'],
  ]) {
    const opt = document.createElement('option');
    opt.value = val;
    opt.textContent = text;
    stageSelect.appendChild(opt);
  }
  stageSelect.addEventListener('change', (e) => handlers.onHistoryFilterChange({ stage: e.target.value }));
  stageField.appendChild(stageLabel);
  stageField.appendChild(stageSelect);
  toolbar.appendChild(stageField);

  const filterMeta = document.createElement('div');
  filterMeta.className = 'filter-meta';
  filterMeta.dataset.slot = 'filter-meta';
  toolbar.appendChild(filterMeta);

  shell.appendChild(toolbar);

  const results = document.createElement('div');
  results.dataset.slot = 'results';
  shell.appendChild(results);

  container.replaceChildren(shell);
  return shell;
}

function makeKpiCard(label, value, note = '') {
  const card = document.createElement('div');
  card.className = 'kpi-card';
  const l = document.createElement('span');
  l.className = 'kpi-label';
  l.textContent = label;
  const v = document.createElement('span');
  v.className = 'kpi-value';
  v.textContent = value;
  card.appendChild(l);
  card.appendChild(v);
  if (note) {
    const n = document.createElement('span');
    n.className = 'kpi-note';
    n.textContent = note;
    card.appendChild(n);
  }
  return card;
}

export function renderHistoryView(container, state, handlers) {
  const shell = ensureHistoryShell(container, handlers);
  let cache = historyShellState.get(shell);
  if (!cache) {
    cache = { kpiSig: '', metaSig: '', resultsSig: '' };
    historyShellState.set(shell, cache);
  }

  const terminal = (state.jobs || [])
    .filter((j) => TERMINAL_STAGES.has(j.stage))
    .sort((a, b) => String(b.ended || b.started || '').localeCompare(String(a.ended || a.started || '')));

  const mergedCount = terminal.filter((j) => j.stage === 'merged').length;
  const splitCount = terminal.filter((j) => j.stage === 'split').length;
  const rejectedCount = terminal.filter((j) => j.stage === 'rejected').length;

  const sub = shell.querySelector('[data-slot="subtitle"]');
  const nextSub = `${terminal.length} completed · ${mergedCount} merged · ${splitCount} split · ${rejectedCount} rejected`;
  if (sub.textContent !== nextSub) {
    sub.textContent = nextSub;
  }

  const searchInput = shell.querySelector('#history-search');
  if (document.activeElement !== searchInput && searchInput.value !== state.historyFilters.query) {
    searchInput.value = state.historyFilters.query;
  }
  const stageSelect = shell.querySelector('#history-stage');
  if (stageSelect.value !== state.historyFilters.stage) {
    stageSelect.value = state.historyFilters.stage;
  }

  const filtered = terminal.filter((j) => {
    if (state.historyFilters.stage !== 'all' && j.stage !== state.historyFilters.stage) return false;
    if (!matchesSearch(j, state.historyFilters.query)) return false;
    return true;
  });

  // KPI strip
  const costAgg = aggregateCosts(filtered);
  const durations = filtered
    .map((j) => {
      if (!j.started || !j.ended) return null;
      const ms = Date.parse(j.ended) - Date.parse(j.started);
      return Number.isFinite(ms) && ms >= 0 ? ms : null;
    })
    .filter((ms) => ms !== null);
  const totalDurationMs = durations.reduce((sum, ms) => sum + ms, 0);
  const avgDurationMs = durations.length > 0 ? totalDurationMs / durations.length : NaN;
  const filteredMerged = filtered.filter((j) => j.stage === 'merged').length;
  const filteredSplit = filtered.filter((j) => j.stage === 'split').length;
  const filteredRejected = filtered.filter((j) => j.stage === 'rejected').length;

  const kpis = shell.querySelector('[data-slot="kpis"]');
  const kpiSig = JSON.stringify({
    total: filtered.length,
    merged: filteredMerged,
    split: filteredSplit,
    rejected: filteredRejected,
    knownCount: costAgg.knownCount,
    unknownCount: costAgg.unknownCount,
    totalCount: costAgg.totalCount,
    totalUsd: costAgg.totalUsd,
    durCount: durations.length,
    totalDurationMs,
    avgDurationMs: Number.isFinite(avgDurationMs) ? avgDurationMs : null,
  });

  if (kpiSig !== cache.kpiSig || kpis.childNodes.length === 0) {
    const kpiFrag = document.createDocumentFragment();
    kpiFrag.appendChild(
      makeKpiCard(
        'Completed Jobs',
        String(filtered.length),
        `${filteredMerged} merged · ${filteredSplit} split · ${filteredRejected} rejected`
      )
    );
    kpiFrag.appendChild(
      makeKpiCard(
        'API-Equivalent Cost',
        costAgg.knownCount > 0 || costAgg.totalCount === 0 ? `$${costAgg.totalUsd.toFixed(2)}` : 'unknown',
        costAgg.unknownCount > 0
          ? costAgg.knownCount > 0
            ? `cost unknown for ${costAgg.unknownCount} of ${costAgg.totalCount} jobs`
            : `no transcripts for ${costAgg.totalCount} ${costAgg.totalCount === 1 ? 'job' : 'jobs'}`
          : 'factory agents only'
      )
    );
    kpiFrag.appendChild(
      makeKpiCard(
        'Duration',
        durations.length > 0 ? formatDuration(0, totalDurationMs) : '—',
        durations.length > 0 ? `avg ${formatDuration(0, avgDurationMs)} per job` : 'no completed timestamps'
      )
    );
    kpis.replaceChildren(kpiFrag);
    cache.kpiSig = kpiSig;
  }

  const hasFilters = state.historyFilters.stage !== 'all' || state.historyFilters.query.trim() !== '';
  const filterMeta = shell.querySelector('[data-slot="filter-meta"]');
  const metaSig = `${hasFilters}|${filtered.length}|${terminal.length}`;
  if (metaSig !== cache.metaSig || filterMeta.childNodes.length === 0) {
    const metaFrag = document.createDocumentFragment();
    const countSpan = document.createElement('span');
    countSpan.textContent = hasFilters ? `Showing ${filtered.length} of ${terminal.length}` : `${terminal.length} total`;
    metaFrag.appendChild(countSpan);
    if (hasFilters) {
      const resetBtn = document.createElement('button');
      resetBtn.type = 'button';
      resetBtn.className = 'btn btn-ghost';
      resetBtn.textContent = 'Clear filters';
      resetBtn.addEventListener('click', () => handlers.onHistoryFilterChange({ query: '', stage: 'all' }));
      metaFrag.appendChild(resetBtn);
    }
    filterMeta.replaceChildren(metaFrag);
    cache.metaSig = metaSig;
  }

  const results = shell.querySelector('[data-slot="results"]');
  const resultsSig = JSON.stringify({
    terminalCount: terminal.length,
    selectedJobId: state.selectedJobId || null,
    filters: {
      stage: state.historyFilters?.stage || 'all',
      query: state.historyFilters?.query || '',
    },
    writable: Boolean(state.capabilities?.writable),
    live: liveStatus(state),
    timeBucket: filtered.some((j) => j.started && !j.ended) ? Math.floor(Date.now() / 60000) : 0,
    jobs: filtered.map(serializeJobForHistory),
  });

  if (resultsSig === cache.resultsSig && results.childNodes.length > 0) {
    return;
  }

  if (filtered.length === 0) {
    const empty = document.createElement('div');
    empty.className = 'empty-state';
    const h2 = document.createElement('h2');
    h2.textContent = terminal.length === 0 ? 'No completed jobs yet' : 'No completed jobs match your filters';
    const p = document.createElement('p');
    p.textContent =
      terminal.length === 0
        ? 'Merged, split, and rejected jobs appear here with aggregate cost and duration.'
        : 'Try clearing the search query or outcome filter.';
    empty.appendChild(h2);
    empty.appendChild(p);
    replacePreservingScrollAndFocus(results, empty);
    cache.resultsSig = resultsSig;
    return;
  }

  const wrapper = document.createElement('div');
  wrapper.className = 'table-wrapper';
  wrapper.tabIndex = 0;
  wrapper.setAttribute('role', 'region');
  wrapper.setAttribute('aria-labelledby', 'history-table-caption');

  const table = document.createElement('table');
  table.className = 'data-table';
  const caption = document.createElement('caption');
  caption.id = 'history-table-caption';
  caption.className = 'visually-hidden';
  caption.textContent = 'Completed factory jobs';
  table.appendChild(caption);

  const thead = document.createElement('thead');
  const hr = document.createElement('tr');
  for (const colTitle of ['Job', 'Outcome', 'Risk', 'Rounds', 'Links', 'Cost', 'Duration']) {
    const th = document.createElement('th');
    th.scope = 'col';
    th.textContent = colTitle;
    hr.appendChild(th);
  }
  thead.appendChild(hr);
  table.appendChild(thead);

  const tbody = document.createElement('tbody');
  for (const job of filtered) {
    const tr = document.createElement('tr');
    if (job.id === state.selectedJobId) tr.classList.add('is-selected');
    tr.addEventListener('click', (event) => {
      if (event.target.closest('a, button')) return;
      handlers.onOpenJob(job.id, 'overview');
    });

    // Job
    const tdJob = document.createElement('td');
    const cell = document.createElement('div');
    cell.className = 'job-cell';
    const idEl = document.createElement('span');
    idEl.className = 'job-id';
    idEl.textContent = job.id;
    cell.appendChild(idEl);

    const btn = document.createElement('button');
    btn.type = 'button';
    btn.className = `job-open-btn ${job.stage === 'rejected' ? 'is-rejected' : ''}`;
    btn.dataset.jobId = job.id;
    btn.textContent = job.title || job.id;
    btn.addEventListener('click', () => handlers.onOpenJob(job.id, 'overview'));
    cell.appendChild(btn);

    if (Array.isArray(job.slices) && job.slices.length > 0) {
      const slicesEl = document.createElement('span');
      slicesEl.className = 'cell-sub';
      slicesEl.textContent = `Split into ${job.slices.length} slices: ${job.slices.map((s) => `#${s}`).join(', ')}`;
      cell.appendChild(slicesEl);
    } else if (job.branch) {
      const br = document.createElement('span');
      br.className = 'job-branch';
      br.textContent = job.branch;
      cell.appendChild(br);
    }
    tdJob.appendChild(cell);
    tr.appendChild(tdJob);

    // Outcome
    const tdOut = document.createElement('td');
    tdOut.appendChild(createStagePill(job.stage));
    tr.appendChild(tdOut);

    // Risk
    const tdRisk = document.createElement('td');
    const rPill = createRiskPill(jobRisk(job));
    if (rPill) {
      tdRisk.appendChild(rPill);
    } else {
      const dash = document.createElement('span');
      dash.className = 'cell-sub';
      dash.textContent = '—';
      tdRisk.appendChild(dash);
    }
    tr.appendChild(tdRisk);

    // Rounds
    const tdRounds = document.createElement('td');
    tdRounds.className = 'mono';
    tdRounds.textContent = job.round ? String(job.round) : '—';
    tr.appendChild(tdRounds);

    // Links
    const tdLinks = document.createElement('td');
    const linksWrap = document.createElement('div');
    linksWrap.className = 'cell-links';
    linksWrap.appendChild(createExternalOrPlainLink(job.issue_url, `Issue #${job.issue}`));
    if (job.pr) {
      linksWrap.appendChild(createExternalOrPlainLink(job.pr_url, `PR #${job.pr}`));
    }
    tdLinks.appendChild(linksWrap);
    tr.appendChild(tdLinks);

    // Cost
    const tdCost = document.createElement('td');
    tdCost.className = isCostUnknown(job) ? 'mono cost-unknown' : 'mono';
    tdCost.textContent = formatCost(job);
    tr.appendChild(tdCost);

    // Duration
    const tdDur = document.createElement('td');
    const durStack = document.createElement('div');
    durStack.className = 'cell-stack';
    const elapsedEl = document.createElement('span');
    elapsedEl.className = 'mono';
    elapsedEl.textContent = formatElapsed(job);
    durStack.appendChild(elapsedEl);
    if (job.ended) {
      const endedDate = new Date(job.ended);
      if (Number.isFinite(endedDate.getTime())) {
        const endSub = document.createElement('span');
        endSub.className = 'cell-sub';
        endSub.textContent = endedDate.toLocaleDateString();
        durStack.appendChild(endSub);
      }
    }
    tdDur.appendChild(durStack);
    tr.appendChild(tdDur);

    tbody.appendChild(tr);
  }

  table.appendChild(tbody);
  wrapper.appendChild(table);
  replacePreservingScrollAndFocus(results, wrapper);
  cache.resultsSig = resultsSig;
}
