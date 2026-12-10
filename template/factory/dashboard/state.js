import { JOB_ID_RE } from './api.js';

const VIEW_MODE_KEY = 'factory-dashboard-view-mode';
const COLOR_SCHEME_KEY = 'color-scheme';
const VALID_ROUTES = new Set(['active', 'backlog', 'history']);
const VALID_TABS = new Set(['overview', 'diff', 'notes']);

function readStorage(key) {
  try {
    return localStorage.getItem(key);
  } catch {
    return null;
  }
}

function writeStorage(key, value) {
  try {
    if (value === null) localStorage.removeItem(key);
    else localStorage.setItem(key, value);
  } catch {
    // Ignore storage quota / blocked storage errors.
  }
}

export function getStoredColorScheme() {
  const s = readStorage(COLOR_SCHEME_KEY);
  return s === 'light' || s === 'dark' ? s : null;
}

export function getSystemColorScheme() {
  if (typeof window === 'undefined' || !window.matchMedia) return 'light';
  return window.matchMedia('(prefers-color-scheme: dark)').matches ? 'dark' : 'light';
}

export function getRenderedColorScheme() {
  return getStoredColorScheme() || getSystemColorScheme();
}

export function applyColorSchemeMeta(stored) {
  const meta = document.querySelector('meta[name="color-scheme"]');
  if (!meta) return;
  meta.content = stored === 'light' || stored === 'dark' ? stored : 'light dark';
}

export function toggleColorScheme() {
  const current = getRenderedColorScheme();
  const target = current === 'dark' ? 'light' : 'dark';
  const system = getSystemColorScheme();
  const nextStored = target === system ? null : target;
  writeStorage(COLOR_SCHEME_KEY, nextStored);
  applyColorSchemeMeta(nextStored);
  return { rendered: target, stored: nextStored };
}

export function initColorSchemeSync(onChange) {
  applyColorSchemeMeta(getStoredColorScheme());
  window.addEventListener('storage', (event) => {
    if (event.key === COLOR_SCHEME_KEY || event.key === null) {
      applyColorSchemeMeta(getStoredColorScheme());
      if (typeof onChange === 'function') onChange();
    }
  });
}

function readInitialViewMode() {
  const saved = readStorage(VIEW_MODE_KEY);
  return saved === 'board' || saved === 'table' ? saved : 'table';
}

export function parseLocationHash(
  hash = typeof window !== 'undefined' ? window.location.hash : ''
) {
  const cleaned = String(hash || '').replace(/^#/, '').trim();
  if (!cleaned) return {};
  if (VALID_ROUTES.has(cleaned)) {
    return { route: cleaned, selectedJobId: null };
  }
  const jobMatch = cleaned.match(/^job\/([^/]+)(?:\/([^/]+))?$/);
  if (jobMatch) {
    let jobId = '';
    try {
      jobId = decodeURIComponent(jobMatch[1]);
    } catch {
      return {};
    }
    if (!JOB_ID_RE.test(jobId)) return {};
    const tab = jobMatch[2] && VALID_TABS.has(jobMatch[2]) ? jobMatch[2] : 'overview';
    return { selectedJobId: jobId, inspectorTab: tab };
  }
  return {};
}

export function formatLocationHash(state) {
  if (state.selectedJobId) {
    const tab = VALID_TABS.has(state.inspectorTab) ? state.inspectorTab : 'overview';
    return `#job/${encodeURIComponent(state.selectedJobId)}/${tab}`;
  }
  if (state.route && state.route !== 'active' && VALID_ROUTES.has(state.route)) {
    return `#${state.route}`;
  }
  return '';
}

export function isLocalMode(state) {
  return !state.live;
}

const initialHash = parseLocationHash();

let currentState = {
  jobs: [],
  live: null,
  capabilities: { writable: false },
  pollError: null,
  lastGoodPoll: null,
  route: initialHash.route || 'active',
  viewMode: readInitialViewMode(),
  filters: {
    query: '',
    stage: 'all',
    risk: 'all',
  },
  historyFilters: {
    query: '',
    stage: 'all',
  },
  selectedJobId: initialHash.selectedJobId || null,
  inspectorTab: initialHash.inspectorTab || 'overview',
  inspectorFile: null,
  backlog: null,
  escalationSummaries: {},
  roundVerdicts: {},
};

const listeners = new Set();

function notify(prev) {
  for (const listener of listeners) {
    listener(currentState, prev);
  }
}

function updateHash(state) {
  const nextHash = formatLocationHash(state);
  if (window.location.hash === nextHash) return;
  if (!nextHash) {
    if (window.location.hash) {
      history.replaceState(null, '', window.location.pathname + window.location.search);
    }
    return;
  }
  history.replaceState(null, '', nextHash);
}

export const store = {
  getState() {
    return currentState;
  },

  setState(patch, { syncHash = false } = {}) {
    const prev = currentState;
    currentState = { ...currentState, ...patch };
    if (syncHash) updateHash(currentState);
    notify(prev);
  },

  subscribe(listener) {
    listeners.add(listener);
    return () => listeners.delete(listener);
  },

  setRoute(route) {
    if (!VALID_ROUTES.has(route)) return;
    if (route === currentState.route && !currentState.selectedJobId) return;
    this.setState({ route }, { syncHash: !currentState.selectedJobId });
  },

  setViewMode(viewMode) {
    if (viewMode !== 'table' && viewMode !== 'board') return;
    if (viewMode === currentState.viewMode) return;
    writeStorage(VIEW_MODE_KEY, viewMode);
    this.setState({ viewMode });
  },

  setFilters(patch) {
    this.setState({ filters: { ...currentState.filters, ...patch } });
  },

  setHistoryFilters(patch) {
    this.setState({ historyFilters: { ...currentState.historyFilters, ...patch } });
  },

  openJob(jobId, tab = 'overview', file = null) {
    if (!jobId || !JOB_ID_RE.test(jobId)) return;
    const nextTab = VALID_TABS.has(tab) ? tab : 'overview';
    const nextFile = file !== null ? file : jobId === currentState.selectedJobId ? currentState.inspectorFile : null;
    this.setState(
      { selectedJobId: jobId, inspectorTab: nextTab, inspectorFile: nextFile },
      { syncHash: true }
    );
  },

  closeJob() {
    if (!currentState.selectedJobId) return;
    this.setState({ selectedJobId: null, inspectorFile: null }, { syncHash: true });
  },

  setInspectorTab(tab) {
    if (!VALID_TABS.has(tab) || tab === currentState.inspectorTab) return;
    this.setState({ inspectorTab: tab }, { syncHash: true });
  },

  setInspectorFile(file) {
    if (file === currentState.inspectorFile) return;
    this.setState({ inspectorFile: file });
  },
};

if (typeof window !== 'undefined') {
  window.addEventListener('hashchange', () => {
    const parsed = parseLocationHash(window.location.hash);
    const patch = {};
    if (parsed.selectedJobId) {
      patch.selectedJobId = parsed.selectedJobId;
      patch.inspectorTab = parsed.inspectorTab || 'overview';
    } else {
      if (currentState.selectedJobId) patch.selectedJobId = null;
      if (parsed.route) patch.route = parsed.route;
    }
    if (Object.keys(patch).length > 0) {
      store.setState(patch);
    }
  });
}
