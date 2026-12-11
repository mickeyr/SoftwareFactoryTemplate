import {
  countIntakeFiles,
  fetchJobFiles,
  fetchJobProof,
  fetchText,
  formatCost,
  isCostUnknown,
  postApi,
  safeExternalUrl,
  verdictOf,
} from './api.js';
import {
  extractSection,
  parseHeaderBlock,
  renderMarkdown,
  verdictTone,
} from './markdown.js';
import {
  createExternalOrPlainLink,
  createRiskPill,
  createStagePill,
  formatElapsed,
  jobRisk,
  updatingDuration,
} from './pipeline.js';
import { isAnswered, isLocalMode, markAnswered } from './state.js';

const SHA_40_RE = /^[0-9a-f]{40}$/;

let actionBarRenderer = null;
let diffRenderer = null;

const composerDrafts = new Map(); // "<jobId>:<stage>" -> string
const lastAnswerUrls = new Map(); // jobId -> safe external URL
const reviewedDiffShas = new Map(); // jobId -> 40-char lowercase hex sha

export function registerActionBarRenderer(fn) {
  actionBarRenderer = typeof fn === 'function' ? fn : null;
}

export function registerDiffRenderer(fn) {
  diffRenderer = typeof fn === 'function' ? fn : null;
}

export function hasDiffRenderer() {
  return typeof diffRenderer === 'function';
}

export function isDiffTabVisible(job, state) {
  if (!hasDiffRenderer()) return false;
  if (state?.capabilities?.writable) return true;
  return Boolean(job?.pr_url || job?.pr);
}

export function setReviewedDiffSha(jobId, sha) {
  if (typeof jobId !== 'string' || !jobId) return false;
  if (sha === null || sha === undefined || sha === '') {
    reviewedDiffShas.delete(jobId);
    return true;
  }
  const normalized = String(sha).trim().toLowerCase();
  if (!SHA_40_RE.test(normalized)) return false;
  reviewedDiffShas.set(jobId, normalized);
  return true;
}

export function getReviewedDiffSha(jobId) {
  return reviewedDiffShas.get(jobId) || null;
}

export function getComposerDraft(jobId, stage = 'needs-human') {
  return composerDrafts.get(`${jobId}:${stage}`) || '';
}

export function appendToFeedback(snippet) {
  const text = typeof snippet === 'string' ? snippet : '';
  if (!text) return false;

  const textarea =
    typeof document !== 'undefined'
      ? document.querySelector('#inspector-action-bar textarea[data-composer="feedback"]')
      : null;

  if (textarea) {
    if (textarea.disabled) return false;
    const cur = textarea.value;
    const next = !cur ? text : cur.endsWith('\n') ? `${cur}${text}` : `${cur}\n${text}`;
    textarea.value = next;
    textarea.removeAttribute('aria-invalid');
    const draftKey = textarea.dataset.draftKey;
    if (draftKey) {
      composerDrafts.set(draftKey, next);
    }
    if (typeof textarea.scrollIntoView === 'function') {
      textarea.scrollIntoView({ block: 'nearest' });
    }
    textarea.focus();
    if (typeof textarea.setSelectionRange === 'function') {
      textarea.setSelectionRange(next.length, next.length);
    }
    return true;
  }

  if (lastOpenedJobId) {
    const draftKey = `${lastOpenedJobId}:needs-human`;
    const cur = composerDrafts.get(draftKey) || '';
    const next = !cur ? text : cur.endsWith('\n') ? `${cur}${text}` : `${cur}\n${text}`;
    composerDrafts.set(draftKey, next);
    return true;
  }

  return false;
}

const inspectorCache = {
  jobId: null,
  files: [],
  texts: new Map(),
  firstLines: new Map(),
  proof: { available: false, files: [] },
  loading: false,
  error: null,
};

let loadSeq = 0;
let lastOpenedJobId = null;
let returnFocusEl = null;
let lastRenderedSignature = '';

const SHORT_REVIEWER = { code: 'code', ux: 'ux', ui: 'ui', security: 'sec' };

function findBacklogItem(state, job) {
  if (!job?.issue) return null;
  const fromMap = state?.boardByIssue?.[job.issue];
  if (fromMap) return fromMap;
  const items = state?.backlog?.items;
  if (!Array.isArray(items)) return null;
  return items.find((item) => item.issue === job.issue) || null;
}

function getPriorityDisplay(state, job) {
  const backlogItem = findBacklogItem(state, job);
  if (backlogItem?.priority) return backlogItem.priority;
  const intakeText = inspectorCache.texts.get('intake.md');
  if (intakeText) {
    const headers = parseHeaderBlock(intakeText);
    if (headers.PRIORITY) return headers.PRIORITY;
  }
  return null;
}

function buildAgentTags(job) {
  const agents = job?.agents;
  if (!agents || typeof agents !== 'object') return [];
  const tags = [];

  if (agents.builder) {
    tags.push(`builder: ${agents.builder}`);
  }
  const reviewers = agents.reviewers && typeof agents.reviewers === 'object' ? agents.reviewers : {};
  const ranOn = agents.ran_on && typeof agents.ran_on === 'object' ? agents.ran_on : {};
  for (const [role, configured] of Object.entries(reviewers)) {
    const actual = ranOn[role];
    if (actual && actual !== configured) {
      tags.push(`${role}: ${actual} (cfg: ${configured})`);
    } else if (actual || configured) {
      tags.push(`${role}: ${actual || configured}`);
    }
  }

  if (agents.antigravity && typeof agents.antigravity === 'object') {
    const ag = agents.antigravity;
    const parts = [];
    for (const [k, v] of Object.entries(ag)) {
      if (k === 'reviewers' && v && typeof v === 'object') {
        for (const [rk, rv] of Object.entries(v)) {
          parts.push(`${rk}=${rv}`);
        }
      } else if (typeof v === 'string') {
        parts.push(`${k}=${v}`);
      }
    }
    if (parts.length > 0) {
      tags.push(`antigravity: ${parts.join(', ')}`);
    }
  }
  return tags;
}

function formatFileLabel(path) {
  const round = path.match(/^round-(\d+)\/(.+)\.md$/);
  if (round) {
    return round[2].replace(/^review-/, '');
  }
  return path;
}

function createHeader(job, state, activeTab, handlers) {
  const header = document.createElement('div');
  header.className = 'inspector-header';

  const top = document.createElement('div');
  top.className = 'inspector-header-top';

  const pills = document.createElement('div');
  pills.className = 'inspector-pills';

  const idPill = document.createElement('span');
  idPill.className = 'pill';
  idPill.textContent = job.id;
  pills.appendChild(idPill);

  pills.appendChild(createStagePill(job.stage));

  const riskPill = createRiskPill(jobRisk(job));
  if (riskPill) pills.appendChild(riskPill);

  if (job.person_decides) {
    const pd = document.createElement('span');
    pd.className = 'pill pill-person';
    pd.textContent = 'person decides';
    pills.appendChild(pd);
  }

  const backlogItem = findBacklogItem(state, job);
  const priority = getPriorityDisplay(state, job);
  if (priority) {
    const pr = document.createElement('span');
    pr.className = 'pill pill-priority';
    pr.textContent = `priority: ${priority}`;
    pills.appendChild(pr);
  }

  if (backlogItem?.sprint_title) {
    const sp = document.createElement('span');
    sp.className = 'pill pill-sprint';
    sp.textContent = `sprint: ${backlogItem.sprint_title}`;
    pills.appendChild(sp);
  }

  if (job.escalated_from) {
    const esc = document.createElement('span');
    esc.className = 'pill';
    esc.textContent = `escalated from ${job.escalated_from}`;
    pills.appendChild(esc);
  }

  const upd = updatingDuration(job);
  if (upd !== null) {
    const updPill = document.createElement('span');
    updPill.className = 'pill pill-stage-live';
    updPill.textContent = `updating branch${upd ? ` · ${upd}` : ''}`;
    pills.appendChild(updPill);
  }

  top.appendChild(pills);

  const closeBtn = document.createElement('button');
  closeBtn.type = 'button';
  closeBtn.className = 'inspector-close';
  closeBtn.setAttribute('aria-label', 'Close job inspector');
  closeBtn.textContent = '×';
  closeBtn.addEventListener('click', () => handlers.onClose());
  top.appendChild(closeBtn);

  header.appendChild(top);

  const title = document.createElement('h2');
  title.id = 'inspector-title';
  title.className = 'inspector-title';
  title.textContent = job.title || job.id;
  header.appendChild(title);

  // Meta grid
  const meta = document.createElement('div');
  meta.className = 'inspector-meta-grid';

  const issueItem = document.createElement('span');
  issueItem.className = 'inspector-meta-item';
  issueItem.appendChild(createExternalOrPlainLink(job.issue_url, `Issue #${job.issue}`));
  meta.appendChild(issueItem);

  if (job.pr) {
    const prItem = document.createElement('span');
    prItem.className = 'inspector-meta-item';
    prItem.appendChild(createExternalOrPlainLink(job.pr_url, `PR #${job.pr}`));
    meta.appendChild(prItem);
  }

  if (job.branch) {
    const brItem = document.createElement('span');
    brItem.className = 'inspector-meta-item';
    const bLbl = document.createElement('span');
    bLbl.textContent = 'branch:';
    const bVal = document.createElement('strong');
    bVal.textContent = job.branch;
    brItem.appendChild(bLbl);
    brItem.appendChild(bVal);
    meta.appendChild(brItem);
  }

  if (job.round) {
    const rItem = document.createElement('span');
    rItem.className = 'inspector-meta-item';
    const rLbl = document.createElement('span');
    rLbl.textContent = 'round:';
    const rVal = document.createElement('strong');
    rVal.textContent = job.round_limit ? `${job.round} / ${job.round_limit}` : String(job.round);
    rItem.appendChild(rLbl);
    rItem.appendChild(rVal);
    meta.appendChild(rItem);
  }

  const costItem = document.createElement('span');
  costItem.className = 'inspector-meta-item';
  const cLbl = document.createElement('span');
  cLbl.textContent = 'cost:';
  const cVal = document.createElement('strong');
  if (isCostUnknown(job)) cVal.className = 'cost-unknown';
  cVal.textContent = formatCost(job);
  costItem.appendChild(cLbl);
  costItem.appendChild(cVal);
  meta.appendChild(costItem);

  const timeItem = document.createElement('span');
  timeItem.className = 'inspector-meta-item';
  const tLbl = document.createElement('span');
  tLbl.textContent = 'elapsed:';
  const tVal = document.createElement('strong');
  tVal.textContent = formatElapsed(job);
  timeItem.appendChild(tLbl);
  timeItem.appendChild(tVal);
  meta.appendChild(timeItem);

  if (Array.isArray(job.slices) && job.slices.length > 0) {
    const slItem = document.createElement('span');
    slItem.className = 'inspector-meta-item';
    slItem.textContent = `slices: ${job.slices.map((s) => `#${s}`).join(', ')}`;
    meta.appendChild(slItem);
  }

  header.appendChild(meta);

  // Agents & harness row
  const agentTags = buildAgentTags(job);
  if (agentTags.length > 0) {
    const agentsRow = document.createElement('div');
    agentsRow.className = 'inspector-agents-row';
    for (const tag of agentTags) {
      const el = document.createElement('span');
      el.className = 'agent-tag';
      el.textContent = tag;
      agentsRow.appendChild(el);
    }
    header.appendChild(agentsRow);
  }

  // Tabs
  const tabs = document.createElement('div');
  tabs.className = 'inspector-tabs';
  tabs.setAttribute('role', 'tablist');
  tabs.setAttribute('aria-label', 'Job inspector sections');

  const tabDefs = [
    { id: 'overview', label: 'Overview & Proof', visible: true },
    { id: 'diff', label: 'Diff', visible: isDiffTabVisible(job, state) },
    { id: 'notes', label: `Notes & Reviews (${inspectorCache.files.length})`, visible: true },
  ];

  for (const def of tabDefs) {
    if (!def.visible) continue;
    const btn = document.createElement('button');
    btn.type = 'button';
    btn.className = 'inspector-tab';
    btn.setAttribute('role', 'tab');
    btn.setAttribute('aria-selected', String(activeTab === def.id));
    btn.id = `inspector-tab-${def.id}`;
    btn.setAttribute('aria-controls', `inspector-panel-${def.id}`);
    btn.textContent = def.label;
    btn.addEventListener('click', () => handlers.onTabChange(def.id));
    tabs.appendChild(btn);
  }

  header.appendChild(tabs);
  return header;
}

export function resolveRoundVerdict(job, roundNum, verdictsByRound, firstLines) {
  const v = verdictsByRound?.[roundNum];
  const current = roundNum === job.round;
  const checksKey = `round-${roundNum}/checks.md`;
  const gateFromFile = firstLines?.has(checksKey) ? verdictOf(firstLines.get(checksKey)) : null;
  const gate = v?.gate || (current ? job.gate : null) || gateFromFile || 'pending';

  const reviewerSet = new Set(Object.keys(job.agents?.reviewers || {}));
  if (reviewerSet.size === 0) {
    for (const r of Object.keys(v?.reviews || {})) reviewerSet.add(r);
    if (current) {
      for (const r of Object.keys(job.reviews || {})) reviewerSet.add(r);
    }
    if (firstLines) {
      const prefix = `round-${roundNum}/review-`;
      for (const key of firstLines.keys()) {
        if (key.startsWith(prefix) && key.endsWith('.md')) {
          reviewerSet.add(key.slice(prefix.length, -3));
        }
      }
    }
  }

  const reviewers = [...reviewerSet];
  const reviews = {};
  for (const rev of reviewers) {
    const revKey = `round-${roundNum}/review-${rev}.md`;
    if (v?.reviews?.[rev]) {
      reviews[rev] = v.reviews[rev];
    } else if (current && job.reviews?.[rev]) {
      reviews[rev] = job.reviews[rev];
    } else if (firstLines?.has(revKey)) {
      reviews[rev] = verdictOf(firstLines.get(revKey));
    } else {
      reviews[rev] = 'pending';
    }
  }

  return { gate, reviews, reviewers };
}

function resolveJobIntakeCount(job, state, files = inspectorCache.files) {
  if (Array.isArray(files) && files.length > 0 && inspectorCache.jobId === job?.id) {
    return countIntakeFiles(files);
  }
  const fromState = state?.intakeCounts?.[job?.id];
  if (Number.isInteger(fromState) && fromState >= 0) return fromState;
  return 0;
}

export function computeInspectorSignature(activeJob, curState, curTab, activeFile, cache, flags) {
  const intakeCount =
    Array.isArray(cache?.files) && cache.files.length > 0
      ? countIntakeFiles(cache.files)
      : curState?.intakeCounts?.[activeJob.id];
  const answered =
    activeJob.stage === 'needs-info' ? isAnswered(activeJob, intakeCount) : false;

  return JSON.stringify({
    id: activeJob.id,
    title: activeJob.title,
    stage: activeJob.stage,
    round: activeJob.round,
    round_limit: activeJob.round_limit,
    gate: activeJob.gate,
    reviews: activeJob.reviews,
    risk: activeJob.risk,
    intake: activeJob.intake,
    person_decides: activeJob.person_decides,
    agents: activeJob.agents,
    branch: activeJob.branch,
    slices: activeJob.slices,
    escalated_from: activeJob.escalated_from,
    cost_usd: activeJob.cost_usd,
    cost_known: activeJob.cost_known,
    updating: activeJob.updating,
    pr: activeJob.pr,
    pr_url: activeJob.pr_url,
    issue_url: activeJob.issue_url,
    started: activeJob.started,
    ended: activeJob.ended,
    tab: curTab,
    file: activeFile,
    files: cache.files,
    proof: cache.proof.files.map((p) => p.name),
    activeText: activeFile ? cache.texts.get(activeFile) || '' : '',
    prText: cache.texts.get('pr.md') || '',
    decisionText: cache.texts.get('decision.md') || '',
    intakeText: cache.texts.get('intake.md') || '',
    specText: cache.texts.get('spec.md') || '',
    issueText: cache.texts.get('issue.md') || '',
    roundVerdicts: curState.roundVerdicts?.[activeJob.id] || null,
    firstLines: [...cache.firstLines.entries()],
    backlogItem: findBacklogItem(curState, activeJob),
    loading: cache.loading,
    error: cache.error,
    writable: curState.capabilities?.writable,
    mergeMethod: curState.capabilities?.merge_method || '',
    answered,
    reviewedSha: reviewedDiffShas.get(activeJob.id) || '',
    local: isLocalMode(curState),
    hasDiff: flags.hasDiff,
    hasActionBar: flags.hasActionBar,
  });
}

function buildOverviewPane(job, state, handlers) {
  const pane = document.createElement('div');
  pane.className = 'inspector-pane';
  pane.id = 'inspector-panel-overview';
  pane.setAttribute('role', 'tabpanel');
  pane.setAttribute('aria-labelledby', 'inspector-tab-overview');

  const local = isLocalMode(state);
  const mdOpts = { jobId: job.id, prUrl: job.pr_url, isLocal: local };

  // 1. Escalation callout
  if (job.stage === 'needs-human') {
    const decisionText = inspectorCache.texts.get('decision.md');
    const callout = document.createElement('section');
    callout.className = 'callout callout-human';
    const h3 = document.createElement('h3');
    h3.className = 'callout-title';
    h3.textContent = 'Needs human decision';
    callout.appendChild(h3);

    const body = document.createElement('div');
    body.className = 'md';
    if (decisionText) {
      const forHuman = extractSection(decisionText, 'For the human');
      body.appendChild(renderMarkdown(forHuman || decisionText, mdOpts));
    } else {
      const p = document.createElement('p');
      p.textContent = job.pr
        ? `PR #${job.pr} is ready for review. Merge it to approve, or send feedback with /factory.`
        : 'This job stopped for human review. Check Notes & Reviews for details.';
      body.appendChild(p);
    }
    callout.appendChild(body);
    pane.appendChild(callout);
  } else if (job.stage === 'needs-info') {
    const intakeText = inspectorCache.texts.get('intake.md');
    const answered = isAnswered(job, resolveJobIntakeCount(job, state));
    const callout = document.createElement('section');
    callout.className = answered ? 'callout callout-answered' : 'callout callout-info';

    const head = document.createElement('div');
    head.className = 'callout-head';
    const h3 = document.createElement('h3');
    h3.className = 'callout-title';
    h3.textContent = answered ? 'Intake questions answered' : 'Waiting for author answer';
    head.appendChild(h3);
    if (answered) {
      const badge = document.createElement('span');
      badge.className = 'pill pill-answered';
      badge.textContent = 'Answered — ready for /factory run';
      head.appendChild(badge);
    }
    callout.appendChild(head);

    const body = document.createElement('div');
    body.className = 'md';
    if (intakeText) {
      const forAuthor = extractSection(intakeText, 'For the author');
      body.appendChild(renderMarkdown(forAuthor || intakeText, mdOpts));
    } else {
      const p = document.createElement('p');
      p.textContent = 'Intake posted questions on the issue and is waiting for an answer.';
      body.appendChild(p);
    }
    callout.appendChild(body);
    pane.appendChild(callout);
  }

  // 2. Rounds & Verdicts card
  if (job.round > 0) {
    const card = document.createElement('section');
    card.className = 'inspector-card';
    const head = document.createElement('div');
    head.className = 'inspector-card-head';
    const h3 = document.createElement('h3');
    h3.className = 'inspector-card-title';
    h3.textContent = 'Gate & Review Rounds';
    head.appendChild(h3);
    card.appendChild(head);

    const roundsWrap = document.createElement('div');
    roundsWrap.className = 'overview-rounds';
    const verdictsByRound = state.roundVerdicts?.[job.id] || {};

    for (let r = 1; r <= job.round; r++) {
      const row = document.createElement('div');
      row.className = 'round-row';
      const rn = document.createElement('span');
      rn.className = 'round-num';
      rn.textContent = `R${r}`;
      row.appendChild(rn);

      const { gate: gateVal, reviews: revMap, reviewers } = resolveRoundVerdict(
        job,
        r,
        verdictsByRound,
        inspectorCache.firstLines
      );

      const chips = document.createElement('div');
      chips.className = 'chip-row';

      const gateBtn = document.createElement('button');
      gateBtn.type = 'button';
      gateBtn.className = `verdict-chip ${
        ['PASS', 'CHANGES', 'FAIL', 'invalid'].includes(gateVal) ? `is-${gateVal}` : ''
      }`;
      gateBtn.textContent = `gate: ${gateVal}`;
      gateBtn.addEventListener('click', () => {
        handlers.onSelectFile(`round-${r}/checks.md`);
        handlers.onTabChange('notes');
      });
      chips.appendChild(gateBtn);

      if (gateVal === 'PASS') {
        for (const rev of reviewers) {
          const rv = revMap[rev] || 'pending';
          const revBtn = document.createElement('button');
          revBtn.type = 'button';
          revBtn.className = `verdict-chip ${
            ['PASS', 'CHANGES', 'FAIL', 'invalid'].includes(rv) ? `is-${rv}` : ''
          }`;
          revBtn.textContent = `${SHORT_REVIEWER[rev] || rev}: ${rv}`;
          revBtn.addEventListener('click', () => {
            handlers.onSelectFile(`round-${r}/review-${rev}.md`);
            handlers.onTabChange('notes');
          });
          chips.appendChild(revBtn);
        }
      }

      row.appendChild(chips);
      roundsWrap.appendChild(row);
    }
    card.appendChild(roundsWrap);
    pane.appendChild(card);
  }

  // 3. Proof Gallery (local mode) or Read-Only Notice (store serve)
  const prText = inspectorCache.texts.get('pr.md');
  const prMentionsProof = typeof prText === 'string' && /\]\((?:\.\/)?proof\//.test(prText);

  if (local && inspectorCache.proof.available && inspectorCache.proof.files.length > 0) {
    const proofCard = document.createElement('section');
    proofCard.className = 'inspector-card';
    const head = document.createElement('div');
    head.className = 'inspector-card-head';
    const h3 = document.createElement('h3');
    h3.className = 'inspector-card-title';
    h3.textContent = `Proof Media (${inspectorCache.proof.files.length})`;
    head.appendChild(h3);
    proofCard.appendChild(head);

    const grid = document.createElement('div');
    grid.className = 'proof-grid';

    for (const item of inspectorCache.proof.files) {
      const fig = document.createElement('figure');
      fig.className = 'proof-item';
      if (item.kind === 'video') {
        const video = document.createElement('video');
        video.controls = true;
        video.preload = 'metadata';
        video.src = item.url;
        fig.appendChild(video);
      } else {
        const link = document.createElement('a');
        link.className = 'proof-media-link';
        link.href = item.url;
        link.target = '_blank';
        link.rel = 'noopener noreferrer';
        const img = document.createElement('img');
        img.src = item.url;
        img.alt = `Proof screenshot ${item.name} for ${job.id}`;
        img.loading = 'lazy';
        link.appendChild(img);
        fig.appendChild(link);
      }

      const cap = document.createElement('figcaption');
      cap.className = 'proof-caption';
      const nameSpan = document.createElement('span');
      nameSpan.textContent = item.name;
      const openLink = document.createElement('a');
      openLink.href = item.url;
      openLink.target = '_blank';
      openLink.rel = 'noopener noreferrer';
      openLink.textContent = 'Open ↗';
      cap.appendChild(nameSpan);
      cap.appendChild(openLink);
      fig.appendChild(cap);
      grid.appendChild(fig);
    }

    proofCard.appendChild(grid);
    pane.appendChild(proofCard);
  } else if (!local && (job.pr || prMentionsProof)) {
    const notice = document.createElement('section');
    notice.className = 'callout callout-notice';
    const h3 = document.createElement('h3');
    h3.className = 'callout-title';
    h3.textContent = 'Proof Media (Read-only mode)';
    notice.appendChild(h3);
    const p = document.createElement('p');
    p.style.margin = '0';
    p.appendChild(
      document.createTextNode(
        'Local proof screenshots and recordings are served only in local mode. '
      )
    );
    const safePr = safeExternalUrl(job.pr_url);
    if (safePr) {
      const a = document.createElement('a');
      a.href = safePr;
      a.target = '_blank';
      a.rel = 'noopener noreferrer';
      a.textContent = `View proof on PR #${job.pr} ↗`;
      p.appendChild(a);
    } else {
      p.appendChild(document.createTextNode('View the PR on your forge to inspect proof attachments.'));
    }
    notice.appendChild(p);
    pane.appendChild(notice);
  }

  // 4. Primary summary document (pr.md -> spec.md -> intake.md -> issue.md)
  const preferredDoc = ['pr.md', 'spec.md', 'intake.md', 'issue.md'].find((f) =>
    inspectorCache.texts.has(f)
  );
  const summaryCard = document.createElement('section');
  summaryCard.className = 'inspector-card';
  const head = document.createElement('div');
  head.className = 'inspector-card-head';
  const h3 = document.createElement('h3');
  h3.className = 'inspector-card-title';
  h3.textContent = preferredDoc ? `Document · ${preferredDoc}` : 'Overview';
  head.appendChild(h3);

  if (preferredDoc) {
    const openNotesBtn = document.createElement('button');
    openNotesBtn.type = 'button';
    openNotesBtn.className = 'btn btn-ghost';
    openNotesBtn.textContent = 'Browse all notes →';
    openNotesBtn.addEventListener('click', () => {
      handlers.onSelectFile(preferredDoc);
      handlers.onTabChange('notes');
    });
    head.appendChild(openNotesBtn);
  }
  summaryCard.appendChild(head);

  if (inspectorCache.loading && !preferredDoc) {
    const p = document.createElement('p');
    p.className = 'cell-sub';
    p.textContent = 'Loading job documents…';
    summaryCard.appendChild(p);
  } else if (inspectorCache.error && !preferredDoc) {
    const p = document.createElement('p');
    p.className = 'cell-sub';
    p.textContent = inspectorCache.error;
    summaryCard.appendChild(p);
  } else if (preferredDoc) {
    const docDiv = document.createElement('div');
    docDiv.className = 'md';
    docDiv.appendChild(renderMarkdown(inspectorCache.texts.get(preferredDoc), mdOpts));
    summaryCard.appendChild(docDiv);
  } else {
    const p = document.createElement('p');
    p.className = 'cell-sub';
    p.textContent = 'Intake has not written any files for this job yet.';
    summaryCard.appendChild(p);
  }
  pane.appendChild(summaryCard);

  return pane;
}

function buildNotesPane(job, state, handlers) {
  const layout = document.createElement('div');
  layout.className = 'notes-layout';
  layout.id = 'inspector-panel-notes';
  layout.setAttribute('role', 'tabpanel');
  layout.setAttribute('aria-labelledby', 'inspector-tab-notes');

  const sidebar = document.createElement('nav');
  sidebar.className = 'notes-sidebar';
  sidebar.setAttribute('aria-label', 'Job notes and reviews');

  const files = inspectorCache.files;
  const selectedFile =
    state.inspectorFile && files.includes(state.inspectorFile) ? state.inspectorFile : files[0] || null;

  if (files.length === 0) {
    const empty = document.createElement('div');
    empty.className = 'cell-sub';
    empty.style.padding = '8px';
    empty.textContent = inspectorCache.loading ? 'Loading…' : 'No files yet.';
    sidebar.appendChild(empty);
  } else {
    let lastGroup = null;
    for (const file of files) {
      const group = file.includes('/')
        ? file.split('/')[0].replace('round-', 'Round ')
        : 'Job';
      if (group !== lastGroup) {
        const gEl = document.createElement('div');
        gEl.className = 'notes-group';
        gEl.textContent = group;
        sidebar.appendChild(gEl);
        lastGroup = group;
      }

      const btn = document.createElement('button');
      btn.type = 'button';
      btn.className = 'notes-file-btn';
      if (file === selectedFile) btn.setAttribute('aria-current', 'true');
      btn.addEventListener('click', () => handlers.onSelectFile(file));

      const dot = document.createElement('span');
      const tone = verdictTone(inspectorCache.firstLines.get(file) || '');
      dot.className = tone ? `tone-dot is-${tone}` : 'tone-dot';
      dot.setAttribute('aria-hidden', 'true');
      btn.appendChild(dot);

      const label = document.createElement('span');
      label.textContent = formatFileLabel(file);
      btn.appendChild(label);
      sidebar.appendChild(btn);
    }
  }

  const docWrap = document.createElement('article');
  docWrap.className = 'notes-doc';
  const md = document.createElement('div');
  md.className = 'md';

  if (!selectedFile) {
    const p = document.createElement('p');
    p.className = 'cell-sub';
    p.textContent = inspectorCache.loading
      ? 'Loading job documents…'
      : 'No markdown files recorded for this job yet.';
    md.appendChild(p);
  } else if (inspectorCache.texts.has(selectedFile)) {
    md.appendChild(
      renderMarkdown(inspectorCache.texts.get(selectedFile), {
        jobId: job.id,
        prUrl: job.pr_url,
        isLocal: isLocalMode(state),
      })
    );
  } else {
    const p = document.createElement('p');
    p.className = 'cell-sub';
    p.textContent = `Loading ${selectedFile}…`;
    md.appendChild(p);
  }

  docWrap.appendChild(md);
  layout.appendChild(sidebar);
  layout.appendChild(docWrap);
  return layout;
}

async function loadInspectorData(job, state, onLoaded) {
  const seq = ++loadSeq;
  const sameJob = inspectorCache.jobId === job.id;
  if (!sameJob) {
    inspectorCache.jobId = job.id;
    inspectorCache.files = [];
    inspectorCache.texts = new Map();
    inspectorCache.firstLines = new Map();
    inspectorCache.proof = { available: false, files: [] };
    inspectorCache.error = null;
  }
  inspectorCache.loading = true;

  try {
    const [files, proof] = await Promise.all([
      fetchJobFiles(job.id),
      isLocalMode(state) ? fetchJobProof(job.id) : Promise.resolve({ available: false, files: [] }),
    ]);
    if (seq !== loadSeq) return;

    inspectorCache.files = files;
    inspectorCache.proof = proof;

    const base = `jobs/${encodeURIComponent(job.id)}/`;
    const activeFile =
      state.inspectorFile && files.includes(state.inspectorFile) ? state.inspectorFile : files[0] || null;
    const priorityFiles = new Set(
      ['decision.md', 'intake.md', 'pr.md', 'spec.md', 'issue.md', activeFile].filter(
        (f) => f && files.includes(f)
      )
    );

    await Promise.all(
      files.map(async (f) => {
        if (!priorityFiles.has(f) && inspectorCache.firstLines.has(f)) return;
        try {
          const text = await fetchText(base + f);
          if (seq !== loadSeq) return;
          inspectorCache.texts.set(f, text);
          inspectorCache.firstLines.set(f, text.split('\n')[0].trim());
        } catch {
          // Skip transient read error for individual file.
        }
      })
    );
    if (seq !== loadSeq) return;
    inspectorCache.loading = false;
    inspectorCache.error = null;
    onLoaded();
  } catch (err) {
    if (seq !== loadSeq) return;
    inspectorCache.loading = false;
    inspectorCache.error = err.message;
    onLoaded();
  }
}

// ---- Native Confirmation Dialogs & Sticky Action Bar ----------------------

function getModalRoot() {
  return document.getElementById('modal-root') || document.body;
}

function restoreInspectorFocusIfLost() {
  const inspectorEl = document.getElementById('inspector');
  if (!inspectorEl || inspectorEl.hidden) return;
  if (!document.activeElement || document.activeElement === document.body) {
    const closeBtn = inspectorEl.querySelector('.inspector-close');
    if (closeBtn) closeBtn.focus();
  }
}

function openRejectDialog(job, ctx, onConfirmed) {
  const dialog = document.createElement('dialog');
  dialog.className = 'confirm-dialog';
  dialog.setAttribute('aria-labelledby', 'reject-dialog-title');

  const header = document.createElement('div');
  header.className = 'dialog-header';
  const h1 = document.createElement('h1');
  h1.id = 'reject-dialog-title';
  h1.className = 'dialog-title';
  h1.textContent = `Reject ${job.id}?`;
  header.appendChild(h1);
  dialog.appendChild(header);

  const form = document.createElement('form');
  form.className = 'dialog-form';
  form.noValidate = true;

  const body = document.createElement('div');
  body.className = 'dialog-body';

  const desc = document.createElement('p');
  desc.className = 'dialog-desc';
  desc.textContent = `This stops the job, marks it rejected, and posts the reason to Issue #${job.issue}.`;
  body.appendChild(desc);

  const field = document.createElement('div');
  field.className = 'dialog-field';
  const label = document.createElement('label');
  label.htmlFor = 'reject-reason-input';
  label.appendChild(document.createTextNode('Rejection reason '));
  const reqMark = document.createElement('span');
  reqMark.setAttribute('aria-hidden', 'true');
  reqMark.textContent = '*';
  label.appendChild(reqMark);

  const textarea = document.createElement('textarea');
  textarea.id = 'reject-reason-input';
  textarea.name = 'reason';
  textarea.className = 'dialog-textarea';
  textarea.rows = 3;
  textarea.required = true;
  textarea.placeholder = 'Explain why this job should be rejected…';
  textarea.setAttribute('aria-describedby', 'reject-reason-hint reject-dialog-error');

  const hint = document.createElement('span');
  hint.id = 'reject-reason-hint';
  hint.className = 'dialog-hint';
  hint.textContent = `Required. Recorded in rejection.md and posted on Issue #${job.issue}.`;

  field.appendChild(label);
  field.appendChild(textarea);
  field.appendChild(hint);
  body.appendChild(field);

  const errEl = document.createElement('div');
  errEl.id = 'reject-dialog-error';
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
  cancelBtn.autofocus = true;
  cancelBtn.setAttribute('autofocus', '');
  cancelBtn.textContent = 'Cancel';
  cancelBtn.addEventListener('click', () => {
    if (!busy) dialog.close('cancel');
  });

  const confirmBtn = document.createElement('button');
  confirmBtn.type = 'submit';
  confirmBtn.className = 'btn btn-danger';
  confirmBtn.textContent = 'Reject Job';

  actions.appendChild(cancelBtn);
  actions.appendChild(confirmBtn);
  form.appendChild(actions);
  dialog.appendChild(form);

  let busy = false;

  const setError = (msg) => {
    if (msg) {
      errEl.textContent = msg;
      errEl.hidden = false;
    } else {
      errEl.textContent = '';
      errEl.hidden = true;
    }
  };

  textarea.addEventListener('input', () => {
    textarea.removeAttribute('aria-invalid');
    if (!errEl.hidden) setError('');
  });

  dialog.addEventListener('cancel', (event) => {
    if (busy) event.preventDefault();
  });

  form.addEventListener('submit', async (event) => {
    event.preventDefault();
    if (busy) return;
    const reason = textarea.value.trim();
    if (!reason) {
      textarea.setAttribute('aria-invalid', 'true');
      const msg = 'Enter a rejection reason before rejecting this job.';
      setError(msg);
      ctx.announce(msg, 'alert');
      textarea.focus();
      return;
    }

    busy = true;
    setError('');
    cancelBtn.disabled = true;
    confirmBtn.disabled = true;
    textarea.disabled = true;
    confirmBtn.textContent = 'Rejecting…';

    try {
      await postApi(`/api/jobs/${encodeURIComponent(job.id)}/reject`, { reason });
      composerDrafts.delete(`${job.id}:needs-human`);
      composerDrafts.delete(`${job.id}:needs-info`);
      reviewedDiffShas.delete(job.id);
      busy = false;
      dialog.close('confirmed');
    } catch (err) {
      busy = false;
      cancelBtn.disabled = false;
      confirmBtn.disabled = false;
      textarea.disabled = false;
      confirmBtn.textContent = 'Reject Job';
      const msg = err instanceof Error ? err.message : String(err);
      setError(msg);
      ctx.announce(msg, 'alert');
      textarea.focus();
    }
  });

  dialog.addEventListener('close', () => {
    const result = dialog.returnValue;
    dialog.returnValue = '';
    dialog.remove();
    if (result === 'confirmed' && typeof onConfirmed === 'function') {
      onConfirmed();
    }
  });

  getModalRoot().appendChild(dialog);
  dialog.showModal();
}

function openApproveDialog(job, ctx, onConfirmed) {
  const dialog = document.createElement('dialog');
  dialog.className = 'confirm-dialog';
  dialog.setAttribute('aria-labelledby', 'approve-dialog-title');

  const header = document.createElement('div');
  header.className = 'dialog-header';
  const h1 = document.createElement('h1');
  h1.id = 'approve-dialog-title';
  h1.className = 'dialog-title';
  h1.textContent = `Approve & Merge PR #${job.pr}?`;
  header.appendChild(h1);
  dialog.appendChild(header);

  const body = document.createElement('div');
  body.className = 'dialog-body';

  const mergeMethod = ctx.capabilities?.merge_method || 'squash';
  const reviewedSha = reviewedDiffShas.get(job.id) || null;

  const meta = document.createElement('dl');
  meta.className = 'dialog-meta';

  const addRow = (term, valueNode) => {
    const dt = document.createElement('dt');
    dt.textContent = term;
    const dd = document.createElement('dd');
    if (typeof valueNode === 'string') dd.textContent = valueNode;
    else dd.appendChild(valueNode);
    meta.appendChild(dt);
    meta.appendChild(dd);
  };

  addRow('Pull Request', createExternalOrPlainLink(job.pr_url, `PR #${job.pr}`));

  const branchCode = document.createElement('code');
  branchCode.textContent = job.branch || '—';
  addRow('Branch', branchCode);

  const methodCode = document.createElement('code');
  methodCode.textContent = mergeMethod;
  addRow('Merge Method', methodCode);

  const shaNode = document.createDocumentFragment();
  if (reviewedSha) {
    const shaCode = document.createElement('code');
    shaCode.title = reviewedSha;
    shaCode.textContent = reviewedSha.slice(0, 7);
    shaNode.appendChild(shaCode);
    shaNode.appendChild(document.createTextNode(' (pinned to reviewed diff)'));
  } else {
    shaNode.appendChild(
      document.createTextNode(
        hasDiffRenderer()
          ? 'Not pinned — inspect the Diff tab to pin merge to the reviewed commit (otherwise the server pins to the live PR head SHA).'
          : 'Server pins to the live PR head SHA on merge (inspect the Diff tab to pin to a reviewed commit once available).'
      )
    );
  }
  addRow('Commit SHA', shaNode);

  body.appendChild(meta);

  const note = document.createElement('p');
  note.className = 'dialog-note';
  note.textContent =
    'Marks the PR ready if draft, merges directly via the forge API, deletes the remote branch, and advances the job to merged.';
  body.appendChild(note);

  const errEl = document.createElement('div');
  errEl.id = 'approve-dialog-error';
  errEl.className = 'dialog-error';
  errEl.setAttribute('role', 'alert');
  errEl.hidden = true;
  body.appendChild(errEl);

  dialog.appendChild(body);

  const actions = document.createElement('div');
  actions.className = 'dialog-actions';

  const cancelBtn = document.createElement('button');
  cancelBtn.type = 'button';
  cancelBtn.className = 'btn';
  cancelBtn.autofocus = true;
  cancelBtn.setAttribute('autofocus', '');
  cancelBtn.textContent = 'Cancel';
  cancelBtn.addEventListener('click', () => {
    if (!busy) dialog.close('cancel');
  });

  const confirmBtn = document.createElement('button');
  confirmBtn.type = 'button';
  confirmBtn.className = 'btn btn-approve';
  confirmBtn.textContent = `Approve & Merge PR #${job.pr}`;

  actions.appendChild(cancelBtn);
  actions.appendChild(confirmBtn);
  dialog.appendChild(actions);

  let busy = false;
  let mergeResult = null;

  dialog.addEventListener('cancel', (event) => {
    if (busy) event.preventDefault();
  });

  confirmBtn.addEventListener('click', async () => {
    if (busy) return;
    busy = true;
    errEl.textContent = '';
    errEl.hidden = true;
    cancelBtn.disabled = true;
    confirmBtn.disabled = true;
    confirmBtn.textContent = `Merging PR #${job.pr}…`;

    try {
      const payload = reviewedSha ? { sha: reviewedSha } : {};
      mergeResult = await postApi(`/api/jobs/${encodeURIComponent(job.id)}/approve`, payload);
      composerDrafts.delete(`${job.id}:needs-human`);
      reviewedDiffShas.delete(job.id);
      busy = false;
      dialog.close('confirmed');
    } catch (err) {
      busy = false;
      cancelBtn.disabled = false;
      confirmBtn.disabled = false;
      confirmBtn.textContent = `Approve & Merge PR #${job.pr}`;
      const msg = err instanceof Error ? err.message : String(err);
      errEl.textContent = msg;
      errEl.hidden = false;
      ctx.announce(msg, 'alert');
    }
  });

  dialog.addEventListener('close', () => {
    const result = dialog.returnValue;
    dialog.returnValue = '';
    dialog.remove();
    if (result === 'confirmed' && typeof onConfirmed === 'function') {
      onConfirmed(mergeResult);
    }
  });

  getModalRoot().appendChild(dialog);
  dialog.showModal();
}

function updateActionBarDynamicState(actionBar, ctx) {
  const banner = actionBar.querySelector('[data-slot="answered-banner"]');
  if (!banner) return;

  const intakeCount = resolveJobIntakeCount(ctx.job, ctx.state, ctx.files);
  const answered = ctx.job.stage === 'needs-info' && isAnswered(ctx.job, intakeCount);
  banner.hidden = !answered;
  if (!answered) return;

  const frag = document.createDocumentFragment();
  const badge = document.createElement('span');
  badge.className = 'pill pill-answered';
  badge.textContent = 'Answered — ready for /factory run';
  frag.appendChild(badge);

  const commentUrl = lastAnswerUrls.get(ctx.job.id);
  if (commentUrl) {
    const link = createExternalOrPlainLink(commentUrl, 'View comment ↗');
    link.className = 'answered-link';
    frag.appendChild(link);
  }

  const note = document.createElement('span');
  note.className = 'answered-note';
  note.textContent = 'Follow-up comments can still be posted below.';
  frag.appendChild(note);

  banner.replaceChildren(frag);
}

function buildDefaultActionBar(actionBar, ctx) {
  const { job } = ctx;
  const isHuman = job.stage === 'needs-human';
  const draftKey = `${job.id}:${job.stage}`;

  const frag = document.createDocumentFragment();

  if (!isHuman) {
    const answeredBanner = document.createElement('div');
    answeredBanner.className = 'answered-banner';
    answeredBanner.dataset.slot = 'answered-banner';
    answeredBanner.hidden = true;
    frag.appendChild(answeredBanner);
  }

  const form = document.createElement('form');
  form.className = 'action-bar-form';
  form.noValidate = true;

  const field = document.createElement('div');
  field.className = 'action-bar-field';

  const labelRow = document.createElement('div');
  labelRow.className = 'action-bar-label-row';

  const textareaId = isHuman ? 'action-feedback-text' : 'action-answer-text';
  const hintId = isHuman ? 'action-feedback-hint' : 'action-answer-hint';
  const errorId = 'action-bar-error';

  const label = document.createElement('label');
  label.htmlFor = textareaId;
  label.className = 'action-bar-label';
  label.textContent = isHuman ? 'Feedback for builder' : `Answer for Issue #${job.issue}`;

  const hint = document.createElement('span');
  hint.id = hintId;
  hint.className = 'action-bar-hint';
  hint.textContent = isHuman
    ? 'Returns the job to build with your instructions.'
    : 'Posts a comment on the issue without taking a concurrency slot.';

  labelRow.appendChild(label);
  labelRow.appendChild(hint);
  field.appendChild(labelRow);

  const textarea = document.createElement('textarea');
  textarea.id = textareaId;
  textarea.name = isHuman ? 'feedback' : 'answer';
  textarea.className = 'action-bar-textarea';
  textarea.rows = 3;
  textarea.dataset.composer = isHuman ? 'feedback' : 'answer';
  textarea.dataset.draftKey = draftKey;
  textarea.placeholder = isHuman
    ? 'Describe changes needed before merging…'
    : 'Answer the intake questions…';
  textarea.setAttribute('aria-describedby', `${hintId} ${errorId}`);
  textarea.value = composerDrafts.get(draftKey) || '';
  field.appendChild(textarea);

  form.appendChild(field);

  const errEl = document.createElement('div');
  errEl.id = errorId;
  errEl.className = 'action-bar-error';
  errEl.setAttribute('role', 'alert');
  errEl.hidden = true;
  form.appendChild(errEl);

  const controls = document.createElement('div');
  controls.className = 'action-bar-controls';

  const primaryGroup = document.createElement('div');
  primaryGroup.className = 'action-bar-controls-primary';

  const submitBtn = document.createElement('button');
  submitBtn.type = 'submit';
  submitBtn.className = 'btn btn-primary';
  const idleSubmitLabel = isHuman ? 'Send Feedback to Build' : 'Post Answer to Issue';
  submitBtn.textContent = idleSubmitLabel;
  primaryGroup.appendChild(submitBtn);

  let approveBtn = null;
  if (isHuman && job.pr) {
    approveBtn = document.createElement('button');
    approveBtn.type = 'button';
    approveBtn.className = 'btn btn-approve';
    approveBtn.textContent = `Approve & Merge PR #${job.pr}`;
    primaryGroup.appendChild(approveBtn);
  }

  controls.appendChild(primaryGroup);

  const dangerGroup = document.createElement('div');
  dangerGroup.className = 'action-bar-controls-danger';
  const rejectBtn = document.createElement('button');
  rejectBtn.type = 'button';
  rejectBtn.className = 'btn btn-danger-outline';
  rejectBtn.textContent = 'Reject Job';
  dangerGroup.appendChild(rejectBtn);
  controls.appendChild(dangerGroup);

  form.appendChild(controls);
  frag.appendChild(form);
  actionBar.replaceChildren(frag);

  let busy = false;

  const setError = (msg) => {
    if (msg) {
      errEl.textContent = msg;
      errEl.hidden = false;
    } else {
      errEl.textContent = '';
      errEl.hidden = true;
    }
  };

  const setBusy = (nextBusy, submitLabel = idleSubmitLabel) => {
    busy = nextBusy;
    textarea.disabled = nextBusy;
    submitBtn.disabled = nextBusy;
    submitBtn.textContent = submitLabel;
    rejectBtn.disabled = nextBusy;
    if (approveBtn) approveBtn.disabled = nextBusy;
  };

  textarea.addEventListener('input', () => {
    composerDrafts.set(draftKey, textarea.value);
    textarea.removeAttribute('aria-invalid');
    if (!errEl.hidden) setError('');
  });

  textarea.addEventListener('keydown', (event) => {
    if (event.isComposing) return;
    if ((event.metaKey || event.ctrlKey) && event.key === 'Enter') {
      event.preventDefault();
      form.requestSubmit();
    }
  });

  form.addEventListener('submit', async (event) => {
    event.preventDefault();
    if (busy) return;
    const latestCtx = actionBar._ctx || ctx;
    const text = textarea.value.trim();
    if (!text) {
      textarea.setAttribute('aria-invalid', 'true');
      const msg = isHuman
        ? 'Enter feedback before sending to build.'
        : 'Enter an answer before posting to the issue.';
      setError(msg);
      latestCtx.announce(msg, 'alert');
      textarea.focus();
      return;
    }

    setError('');
    setBusy(true, isHuman ? 'Sending feedback…' : 'Posting answer…');

    try {
      if (isHuman) {
        await postApi(`/api/jobs/${encodeURIComponent(latestCtx.job.id)}/feedback`, { text });
        composerDrafts.delete(draftKey);
        reviewedDiffShas.delete(latestCtx.job.id);
        textarea.value = '';
        setBusy(false);
        latestCtx.announce(`Feedback sent for ${latestCtx.job.id}. Job returned to build.`, 'polite');
        await latestCtx.refreshNow();
        restoreInspectorFocusIfLost();
      } else {
        const res = await postApi(`/api/jobs/${encodeURIComponent(latestCtx.job.id)}/answer`, { text });
        composerDrafts.delete(draftKey);
        textarea.value = '';
        const safeUrl = safeExternalUrl(res?.comment_url);
        if (safeUrl) {
          lastAnswerUrls.set(latestCtx.job.id, safeUrl);
        }
        const intakeCount = resolveJobIntakeCount(latestCtx.job, latestCtx.state, latestCtx.files);
        markAnswered(latestCtx.job, intakeCount);
        setBusy(false);
        updateActionBarDynamicState(actionBar, latestCtx);
        latestCtx.announce(
          `Answer posted to Issue #${latestCtx.job.issue}. Ready for /factory run.`,
          'polite'
        );
        latestCtx.refreshNow();
      }
    } catch (err) {
      setBusy(false);
      const msg = err instanceof Error ? err.message : String(err);
      setError(msg);
      latestCtx.announce(msg, 'alert');
      textarea.focus();
    }
  });

  rejectBtn.addEventListener('click', () => {
    if (busy) return;
    const latestCtx = actionBar._ctx || ctx;
    openRejectDialog(latestCtx.job, latestCtx, async () => {
      latestCtx.announce(`Job ${latestCtx.job.id} rejected.`, 'polite');
      await latestCtx.refreshNow();
      restoreInspectorFocusIfLost();
    });
  });

  if (approveBtn) {
    approveBtn.addEventListener('click', () => {
      if (busy) return;
      const latestCtx = actionBar._ctx || ctx;
      openApproveDialog(latestCtx.job, latestCtx, async (res) => {
        const msg = res?.already_merged
          ? `PR #${latestCtx.job.pr} was already merged; ${latestCtx.job.id} marked merged.`
          : `Approved and merged PR #${latestCtx.job.pr}.`;
        latestCtx.announce(msg, 'polite');
        await latestCtx.refreshNow();
        restoreInspectorFocusIfLost();
      });
    });
  }
}

function syncActionBar(actionBar, ctx) {
  actionBar._ctx = ctx;

  if (actionBarRenderer) {
    delete actionBar.dataset.barKey;
    actionBar.replaceChildren();
    actionBar.hidden = true;
    actionBarRenderer(actionBar, ctx);
    if (actionBar.childNodes.length > 0) {
      actionBar.hidden = false;
    }
    return;
  }

  const eligible =
    Boolean(ctx.capabilities?.writable) &&
    (ctx.job.stage === 'needs-human' || ctx.job.stage === 'needs-info');

  if (!eligible) {
    actionBar.hidden = true;
    delete actionBar.dataset.barKey;
    actionBar.replaceChildren();
    return;
  }

  const barKey = `${ctx.job.id}|${ctx.job.stage}|${ctx.job.pr || ''}`;
  if (actionBar.dataset.barKey !== barKey) {
    actionBar.dataset.barKey = barKey;
    buildDefaultActionBar(actionBar, ctx);
  }
  updateActionBarDynamicState(actionBar, ctx);
  actionBar.hidden = false;
}

export function renderInspector(container, state, handlers) {
  const scrim = document.getElementById('inspector-scrim');
  const jobId = state.selectedJobId;
  const job = jobId ? (state.jobs || []).find((j) => j.id === jobId) : null;

  if (!jobId || !job) {
    if (lastOpenedJobId) {
      lastOpenedJobId = null;
      lastRenderedSignature = '';
      container.hidden = true;
      if (scrim) scrim.hidden = true;
      container.replaceChildren();
      if (returnFocusEl && typeof returnFocusEl.focus === 'function' && document.contains(returnFocusEl)) {
        returnFocusEl.focus();
      }
      returnFocusEl = null;
    }
    return;
  }

  const justOpened = lastOpenedJobId !== job.id;
  if (justOpened) {
    if (!lastOpenedJobId) {
      returnFocusEl = document.activeElement;
    }
    lastOpenedJobId = job.id;
    lastRenderedSignature = '';
  }

  container.hidden = false;
  if (scrim) scrim.hidden = false;

  let shouldFocusClose = justOpened;

  const draw = () => {
    const activeJob = (handlers.getState().jobs || []).find((j) => j.id === job.id);
    if (!activeJob || handlers.getState().selectedJobId !== job.id) return;

    const curState = handlers.getState();
    const diffVisible = isDiffTabVisible(activeJob, curState);
    const curTab =
      curState.inspectorTab === 'diff' && !diffVisible
        ? 'overview'
        : curState.inspectorTab || 'overview';

    // Preserve scroll position on background poll refresh
    const existingBody = container.querySelector('.inspector-body');
    const prevScrollTop = existingBody ? existingBody.scrollTop : 0;

    const activeFile =
      curState.inspectorFile && inspectorCache.files.includes(curState.inspectorFile)
        ? curState.inspectorFile
        : inspectorCache.files[0] || null;

    const sig = computeInspectorSignature(activeJob, curState, curTab, activeFile, inspectorCache, {
      hasDiff: diffVisible,
      hasActionBar: Boolean(actionBarRenderer) || Boolean(curState.capabilities?.writable),
    });

    if (sig === lastRenderedSignature && !shouldFocusClose) {
      return;
    }
    lastRenderedSignature = sig;

    const existingHeader = container.querySelector(':scope > .inspector-header');
    const existingActionBar = container.querySelector(':scope > #inspector-action-bar');
    const focusedTabId =
      existingHeader &&
      document.activeElement &&
      existingHeader.contains(document.activeElement) &&
      document.activeElement.classList?.contains('inspector-tab')
        ? document.activeElement.id
        : null;

    const newHeader = createHeader(activeJob, curState, curTab, handlers);

    const diffCtx = {
      job: activeJob,
      state: curState,
      files: inspectorCache.files,
      texts: inspectorCache.texts,
      refreshNow: handlers.onRefresh,
      announce: handlers.onAnnounce,
      closeInspector: handlers.onClose,
    };

    const existingDiffPane =
      curTab === 'diff' && existingBody
        ? existingBody.querySelector(':scope > #inspector-panel-diff')
        : null;
    const reuseDiffBody = Boolean(
      existingDiffPane &&
      diffRenderer &&
      existingDiffPane.dataset.jobId === activeJob.id
    );

    let body = existingBody;
    let targetDiffPane = reuseDiffBody ? existingDiffPane : null;
    if (!reuseDiffBody) {
      body = document.createElement('div');
      body.className = 'inspector-body';

      if (curTab === 'diff' && diffRenderer) {
        const diffPane = document.createElement('div');
        diffPane.className = 'inspector-pane diff-pane';
        diffPane.id = 'inspector-panel-diff';
        diffPane.dataset.jobId = activeJob.id;
        diffPane.setAttribute('role', 'tabpanel');
        diffPane.setAttribute('aria-labelledby', 'inspector-tab-diff');
        body.appendChild(diffPane);
        targetDiffPane = diffPane;
      } else if (curTab === 'notes') {
        body.appendChild(buildNotesPane(activeJob, curState, handlers));
      } else {
        body.appendChild(buildOverviewPane(activeJob, curState, handlers));
      }
    }

    const actionCtx = {
      job: activeJob,
      state: curState,
      capabilities: curState.capabilities,
      files: inspectorCache.files,
      proof: inspectorCache.proof,
      refreshNow: handlers.onRefresh,
      announce: handlers.onAnnounce,
      closeInspector: handlers.onClose,
    };

    if (existingHeader && existingBody && existingActionBar) {
      existingHeader.replaceWith(newHeader);
      if (!reuseDiffBody) {
        existingBody.replaceWith(body);
      }
      syncActionBar(existingActionBar, actionCtx);
    } else {
      const actionBar = document.createElement('div');
      actionBar.className = 'inspector-action-bar';
      actionBar.id = 'inspector-action-bar';
      actionBar.hidden = true;
      syncActionBar(actionBar, actionCtx);
      container.replaceChildren(newHeader, body, actionBar);
    }

    if (targetDiffPane && diffRenderer) {
      diffRenderer(targetDiffPane, diffCtx);
    }

    if (shouldFocusClose) {
      shouldFocusClose = false;
      const closeBtn = container.querySelector('.inspector-close');
      if (closeBtn) closeBtn.focus();
    } else {
      if (focusedTabId) {
        const nextTabBtn = document.getElementById(focusedTabId);
        if (nextTabBtn && newHeader.contains(nextTabBtn)) nextTabBtn.focus();
      }
      if (!reuseDiffBody && prevScrollTop > 0) {
        body.scrollTop = prevScrollTop;
      }
    }
  };

  draw();
  loadInspectorData(job, state, draw);
}
