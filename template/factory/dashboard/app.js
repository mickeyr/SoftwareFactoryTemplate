import {
  aggregateCosts,
  createIssue,
  enqueueIssue,
  fetchBacklog,
  fetchCapabilities,
  fetchIntakeCount,
  fetchJobs,
  fetchLive,
  fetchOtherIssues,
  fetchRoundVerdicts,
  fetchText,
  rollSprints,
  updateBoardItem,
} from './api.js';
import { renderBacklogView } from './backlog.js';
import { renderDiffPanel } from './diff.js';
import { registerDiffRenderer, renderInspector } from './inspector.js';
import { summarizeSection } from './markdown.js';
import {
  KNOWN_STAGES,
  LIVE_STAGES,
  TERMINAL_STAGES,
  WAITING_STAGES,
  isUrgentWaiting,
  renderEscalationBand,
  renderHistoryView,
  renderPipelineView,
} from './pipeline.js';
import { initColorSchemeSync, pruneAnsweredJobs, store, toggleColorScheme } from './state.js';

const POLL_MS = 5000;

const routeRenderers = new Map();
const escalationSummaryCache = new Map(); // "<job.id>:<stage>:<round>" -> string

let pollTimer = null;
let inflightPoll = null;
let pendingRefresh = false;
let backlogSeq = 0;
let inflightBacklog = null;
let otherIssuesSeq = 0;
let inflightOtherIssues = null;

export function registerRouteRenderer(name, fn) {
  if (typeof name !== 'string' || typeof fn !== 'function') return;
  routeRenderers.set(name, fn);
  renderAll(store.getState());
}

export function announce(message, urgency = 'polite') {
  const text = String(message || '').trim();
  if (!text) return;
  const id = urgency === 'assertive' || urgency === 'alert' ? 'announcer-alert' : 'announcer-polite';
  const el = document.getElementById(id);
  if (!el) return;
  el.textContent = '';
  requestAnimationFrame(() => {
    el.textContent = text;
  });
}

function updateRail(state) {
  const jobs = state.jobs || [];
  const active = jobs.filter((j) => KNOWN_STAGES.has(j.stage) && !TERMINAL_STAGES.has(j.stage));
  const waiting = active.filter((j) => isUrgentWaiting(j, state));
  const running = active.filter((j) => LIVE_STAGES.has(j.stage));
  const terminal = jobs.filter((j) => TERMINAL_STAGES.has(j.stage));

  const backlogVisible = Boolean(state.capabilities?.writable && routeRenderers.has('backlog'));
  const backlogNav = document.getElementById('nav-item-backlog');
  if (backlogNav) backlogNav.hidden = !backlogVisible;

  const effectiveRoute = state.route === 'backlog' && !backlogVisible ? 'active' : state.route;

  for (const btn of document.querySelectorAll('.rail-nav .nav-item')) {
    const isCurrent = btn.dataset.route === effectiveRoute;
    if (isCurrent) btn.setAttribute('aria-current', 'page');
    else btn.removeAttribute('aria-current');
  }

  const activeBadge = document.getElementById('nav-badge-active');
  if (activeBadge) {
    activeBadge.textContent = String(active.length);
    activeBadge.classList.toggle('is-attention', waiting.length > 0);
  }

  const historyBadge = document.getElementById('nav-badge-history');
  if (historyBadge) {
    historyBadge.textContent = String(terminal.length);
  }

  const backlogBadge = document.getElementById('nav-badge-backlog');
  if (backlogBadge) {
    if (state.backlog && Array.isArray(state.backlog.items)) {
      backlogBadge.hidden = false;
      backlogBadge.textContent = String(state.backlog.items.length);
      backlogBadge.setAttribute('aria-label', `${state.backlog.items.length} backlog issues`);
    } else {
      backlogBadge.hidden = true;
      backlogBadge.textContent = '';
    }
  }

  // Mode subtext
  const railMode = document.getElementById('rail-mode');
  if (railMode) {
    if (state.live) {
      railMode.textContent = `Read-only · ${state.live.branch || 'remote'}`;
    } else if (state.capabilities?.writable) {
      railMode.textContent = 'Local · Interactive';
    } else {
      railMode.textContent = 'Local · jobs/';
    }
  }

  // Concurrency slot gauge
  const slotGauge = document.getElementById('slot-gauge');
  const slotValue = document.getElementById('slot-gauge-value');
  const slotBars = document.getElementById('slot-bars');
  const limit = Number(state.capabilities?.concurrency);
  const hasLimit = Number.isInteger(limit) && limit > 0;

  if (slotGauge) {
    slotGauge.setAttribute(
      'aria-label',
      hasLimit
        ? `Concurrency slots: ${running.length} of ${limit} in use`
        : `Concurrency slots: ${running.length} active`
    );
  }
  if (slotValue) {
    slotValue.textContent = hasLimit ? `${running.length} / ${limit}` : `${running.length} active`;
  }
  if (slotBars) {
    const count = hasLimit ? Math.min(limit, 12) : Math.max(3, Math.min(running.length, 6));
    const full = hasLimit && running.length >= limit;
    const frag = document.createDocumentFragment();
    for (let i = 0; i < count; i++) {
      const bar = document.createElement('span');
      bar.className = 'slot-bar';
      if (i < running.length) {
        bar.classList.add(full ? 'is-full' : 'is-busy');
      }
      frag.appendChild(bar);
    }
    slotBars.replaceChildren(frag);
  }

  // Connection status
  const conn = document.getElementById('conn-status');
  const connText = document.getElementById('conn-text');
  if (conn && connText) {
    conn.classList.remove('is-error', 'is-loading');
    const formatIso = (iso) => {
      if (!iso) return '';
      const d = new Date(iso);
      return Number.isFinite(d.getTime()) ? d.toLocaleTimeString() : '';
    };
    if (state.pollError) {
      conn.classList.add('is-error');
      connText.textContent = `${state.pollError}${
        state.lastGoodPoll ? ` · last ok ${state.lastGoodPoll}` : ''
      }`;
    } else if (state.live && state.live.loading) {
      conn.classList.add('is-loading');
      connText.textContent = `Read-only · ${state.live.branch}: loading…`;
    } else if (state.live && !state.live.ok) {
      conn.classList.add('is-error');
      connText.textContent = `Read-only · ${state.live.branch}: ${state.live.error || 'fetch failed'}${
        state.live.last_good ? ` · last ok ${formatIso(state.live.last_good)}` : ''
      }`;
    } else if (state.live) {
      connText.textContent = `Read-only · ${state.live.branch} · ${formatIso(state.live.last_good)}`;
    } else {
      connText.textContent = state.lastGoodPoll ? `Local · ${state.lastGoodPoll}` : 'Connecting…';
    }
  }
}

function updateProblemBanner(state) {
  const banner = document.getElementById('problem-banner');
  if (!banner) return;
  const problems = (state.jobs || [])
    .filter((j) => !KNOWN_STAGES.has(j.stage))
    .map((j) => `Job ${j.id} has unknown stage "${j.stage}".`);

  if (problems.length === 0) {
    banner.hidden = true;
    banner.replaceChildren();
    return;
  }

  banner.hidden = false;
  const frag = document.createDocumentFragment();
  for (const msg of problems) {
    const p = document.createElement('p');
    p.textContent = msg;
    frag.appendChild(p);
  }
  banner.replaceChildren(frag);
}

function updateTotals(state) {
  const el = document.getElementById('totals');
  if (!el) return;
  const jobs = state.jobs || [];
  const running = jobs.filter((j) => LIVE_STAGES.has(j.stage)).length;
  const cost = aggregateCosts(jobs);
  el.textContent = `${running} running · ${cost.label} API-equivalent`;
}

async function loadBacklog(refresh = false) {
  if (!store.getState().capabilities?.writable) return null;
  if (inflightBacklog && !refresh) return inflightBacklog;
  const seq = ++backlogSeq;
  store.setState({ backlogLoading: true, backlogError: null });
  const req = (async () => {
    try {
      const data = await fetchBacklog(refresh);
      if (seq !== backlogSeq) return data;
      store.setState({
        backlog: data,
        backlogLoading: false,
        backlogError: null,
      });
      return data;
    } catch (err) {
      if (seq !== backlogSeq) return null;
      const msg = err instanceof Error ? err.message : String(err);
      store.setState({
        backlogLoading: false,
        backlogError: msg,
      });
      return null;
    } finally {
      if (seq === backlogSeq) {
        inflightBacklog = null;
      }
    }
  })();
  inflightBacklog = req;
  return req;
}

async function loadOtherIssues(refresh = false) {
  if (!store.getState().capabilities?.writable) return null;
  if (inflightOtherIssues && !refresh) return inflightOtherIssues;
  const seq = ++otherIssuesSeq;
  store.setState({ otherIssuesLoading: true, otherIssuesError: null });
  const req = (async () => {
    try {
      const data = await fetchOtherIssues(refresh);
      if (seq !== otherIssuesSeq) return data;
      store.setState({
        otherIssues: data,
        otherIssuesLoading: false,
        otherIssuesError: null,
      });
      return data;
    } catch (err) {
      if (seq !== otherIssuesSeq) return null;
      const msg = err instanceof Error ? err.message : String(err);
      store.setState({
        otherIssuesLoading: false,
        otherIssuesError: msg,
      });
      return null;
    } finally {
      if (seq === otherIssuesSeq) {
        inflightOtherIssues = null;
      }
    }
  })();
  inflightOtherIssues = req;
  return req;
}

const viewHandlers = {
  getState: () => store.getState(),
  onOpenJob: (jobId, tab = 'overview') => {
    store.openJob(jobId, tab);
    if (!(store.getState().jobs || []).some((j) => j.id === jobId)) {
      refreshNow();
    }
  },
  onClose: () => store.closeJob(),
  onTabChange: (tab) => store.setInspectorTab(tab),
  onSelectFile: (file) => store.setInspectorFile(file),
  onFilterChange: (patch) => store.setFilters(patch),
  onHistoryFilterChange: (patch) => store.setHistoryFilters(patch),
  onViewModeChange: (mode) => {
    store.setViewMode(mode);
    announce(`Switched pipeline layout to ${mode} view`);
  },
  onRefresh: () => refreshNow(),
  onAnnounce: (msg, urgency) => announce(msg, urgency),
  onLoadBacklog: (refresh = false) => loadBacklog(refresh),
  onLoadOtherIssues: (refresh = false) => loadOtherIssues(refresh),
  onSetBacklogSubTab: (subTab) => store.setBacklogSubTab(subTab),
  onOtherIssuesQueryChange: (query) => store.setOtherIssuesQuery(query),
  onUpdateBoardItem: (issue, patch) => updateBoardItem(issue, patch),
  onRollSprints: () => rollSprints(),
  onCreateIssue: (title, body) => createIssue(title, body),
  onEnqueueIssue: (issue) => enqueueIssue(issue),
};

function renderAll(state) {
  updateRail(state);
  updateProblemBanner(state);
  updateTotals(state);

  const escBand = document.getElementById('escalation-band');
  if (escBand) {
    renderEscalationBand(escBand, state, viewHandlers.onOpenJob);
  }

  const viewRoot = document.getElementById('view-root');
  if (viewRoot) {
    const backlogVisible = Boolean(state.capabilities?.writable && routeRenderers.has('backlog'));
    const route = state.route === 'backlog' && !backlogVisible ? 'active' : state.route;

    if (route === 'history') {
      renderHistoryView(viewRoot, state, viewHandlers);
    } else if (routeRenderers.has(route)) {
      const custom = routeRenderers.get(route);
      custom(viewRoot, state, viewHandlers);
    } else {
      renderPipelineView(viewRoot, state, viewHandlers);
    }
  }

  const inspectorEl = document.getElementById('inspector');
  if (inspectorEl) {
    renderInspector(inspectorEl, state, viewHandlers);
  }
}

async function fetchEscalationSummaries(jobs) {
  const summaries = {};
  const waiting = jobs.filter((j) => WAITING_STAGES.has(j.stage));
  await Promise.all(
    waiting.map(async (job) => {
      const key = `${job.id}:${job.stage}:${job.round}:${job.started || ''}`;
      if (escalationSummaryCache.has(key)) {
        summaries[job.id] = escalationSummaryCache.get(key);
        return;
      }
      const file = job.stage === 'needs-human' ? 'decision.md' : 'intake.md';
      const section = job.stage === 'needs-human' ? 'For the human' : 'For the author';
      try {
        const text = await fetchText(`jobs/${encodeURIComponent(job.id)}/${file}`);
        const summary = summarizeSection(text, section, 140) || summarizeSection(text, 'Summary', 140);
        if (summary) {
          escalationSummaryCache.set(key, summary);
          summaries[job.id] = summary;
        }
      } catch {
        // Fallback summary in pipeline.js handles missing files.
      }
    })
  );
  return summaries;
}

async function fetchActiveRoundVerdicts(jobs) {
  const out = {};
  const active = jobs.filter((j) => !TERMINAL_STAGES.has(j.stage) && j.round > 0);
  await Promise.all(
    active.map(async (job) => {
      const perRound = {};
      const promises = [];
      for (let r = 1; r <= job.round; r++) {
        promises.push(
          fetchRoundVerdicts(job, r).then((v) => {
            perRound[r] = v;
          })
        );
      }
      await Promise.all(promises);
      out[job.id] = perRound;
    })
  );
  return out;
}

async function fetchIntakeCounts(jobs, prevCounts) {
  const out = {};
  const needsInfo = jobs.filter((j) => j.stage === 'needs-info');
  await Promise.all(
    needsInfo.map(async (job) => {
      const count = await fetchIntakeCount(job.id);
      if (Number.isInteger(count) && count >= 0) {
        out[job.id] = count;
      } else if (prevCounts && Number.isInteger(prevCounts[job.id])) {
        out[job.id] = prevCounts[job.id];
      }
    })
  );
  return out;
}

async function pollOnce({ refreshCapabilities = false } = {}) {
  if (inflightPoll) {
    pendingRefresh = true;
    return inflightPoll;
  }
  inflightPoll = (async () => {
    try {
      const prevState = store.getState();
      const shouldRefreshCaps = refreshCapabilities && Boolean(prevState.capabilities?.writable);
      const [live, jobs, freshCaps] = await Promise.all([
        fetchLive(),
        fetchJobs(),
        shouldRefreshCaps ? fetchCapabilities() : Promise.resolve(null),
      ]);
      const [escalationSummaries, roundVerdicts, intakeCounts] = await Promise.all([
        fetchEscalationSummaries(jobs),
        fetchActiveRoundVerdicts(jobs),
        fetchIntakeCounts(jobs, prevState.intakeCounts),
      ]);
      pruneAnsweredJobs(jobs, intakeCounts);
      const patch = {
        live,
        jobs,
        escalationSummaries,
        roundVerdicts,
        intakeCounts,
        pollError: null,
        lastGoodPoll: new Date().toLocaleTimeString(),
      };
      if (freshCaps) {
        patch.capabilities = freshCaps;
      }
      store.setState(patch);
    } catch (err) {
      store.setState({
        pollError: err instanceof Error ? err.message : String(err),
      });
    } finally {
      inflightPoll = null;
      if (pendingRefresh) {
        pendingRefresh = false;
        pollOnce();
      }
    }
  })();
  return inflightPoll;
}

export function refreshNow() {
  return pollOnce({ refreshCapabilities: true });
}

function scheduleNextPoll() {
  if (pollTimer !== null) {
    clearTimeout(pollTimer);
    pollTimer = null;
  }
  if (document.hidden) return;
  pollTimer = setTimeout(async () => {
    pollTimer = null;
    if (document.hidden) return;
    await pollOnce();
    scheduleNextPoll();
  }, POLL_MS);
}

function bindGlobalEvents() {
  for (const btn of document.querySelectorAll('.rail-nav .nav-item')) {
    btn.addEventListener('click', () => {
      const route = btn.dataset.route;
      if (route) store.setRoute(route);
    });
  }

  const themeBtn = document.getElementById('theme-toggle');
  if (themeBtn) {
    themeBtn.addEventListener('click', () => {
      const { rendered } = toggleColorScheme();
      announce(`Switched to ${rendered} theme`);
    });
  }

  const scrim = document.getElementById('inspector-scrim');
  if (scrim) {
    scrim.addEventListener('click', () => store.closeJob());
  }

  document.addEventListener('keydown', (event) => {
    if (event.key !== 'Escape') return;
    if (document.querySelector('dialog[open]')) return;
    if (store.getState().selectedJobId) {
      event.preventDefault();
      store.closeJob();
    }
  });

  document.addEventListener('visibilitychange', () => {
    if (document.hidden) {
      if (pollTimer !== null) {
        clearTimeout(pollTimer);
        pollTimer = null;
      }
    } else {
      pollOnce().then(scheduleNextPoll);
    }
  });
}

async function bootstrap() {
  initColorSchemeSync();
  bindGlobalEvents();
  routeRenderers.set('backlog', renderBacklogView);
  registerDiffRenderer(renderDiffPanel);
  store.subscribe((state) => renderAll(state));
  renderAll(store.getState());

  const capabilities = await fetchCapabilities();
  store.setState({ capabilities });

  await pollOnce();
  scheduleNextPoll();
}

bootstrap();
