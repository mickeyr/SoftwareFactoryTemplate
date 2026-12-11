export const JOB_ID_RE = /^\d{3,}-[a-z0-9]+(?:-[a-z0-9]+)*$/;
export const PROOF_NAME_RE = /^[A-Za-z0-9][A-Za-z0-9_.-]*\.(?:png|jpe?g|gif|webm|mp4)$/i;
export const INTAKE_FILE_RE = /^intake(?:-\d+)?\.md$/;
const VIDEO_EXT_RE = /\.(?:webm|mp4)$/i;

const FILE_ORDER = [
  'issue.md',
  'intake.md',
  'spec.md',
  'build.md',
  'pr.md',
  'decision.md',
  'rejection.md',
];

const ROUND_ORDER = [
  'checks',
  'review-code',
  'review-security',
  'review-ux',
  'review-ui',
  'merge-checks',
];

const roundCache = new Map();
let cachedCsrfToken = null;

export function setCsrfToken(token) {
  cachedCsrfToken = typeof token === 'string' && token ? token : null;
}

export function getCsrfToken() {
  return cachedCsrfToken;
}

export function safeExternalUrl(raw) {
  if (typeof raw !== 'string') return null;
  const trimmed = raw.trim();
  if (!trimmed) return null;
  try {
    const parsed = new URL(trimmed);
    if (parsed.protocol !== 'https:' && parsed.protocol !== 'http:') {
      return null;
    }
    return parsed.href;
  } catch {
    return null;
  }
}

export function isCostUnknown(job) {
  if (!job || typeof job !== 'object') return true;
  if (job.cost_known === false) return true;
  if (job.cost_usd === null || job.cost_usd === undefined) return true;
  return !Number.isFinite(Number(job.cost_usd));
}

export function formatCost(job) {
  if (isCostUnknown(job)) return 'unknown';
  return `$${Number(job.cost_usd).toFixed(2)}`;
}

export function aggregateCosts(jobs) {
  const list = Array.isArray(jobs) ? jobs : [];
  const known = list.filter((j) => !isCostUnknown(j));
  const totalUsd = known.reduce((sum, j) => sum + Number(j.cost_usd), 0);
  const totalCount = list.length;
  const knownCount = known.length;
  const unknownCount = totalCount - knownCount;

  let label;
  if (totalCount === 0) {
    label = '$0.00';
  } else if (unknownCount === 0) {
    label = `$${totalUsd.toFixed(2)}`;
  } else if (knownCount > 0) {
    label = `$${totalUsd.toFixed(2)} (cost unknown for ${unknownCount} of ${totalCount} jobs)`;
  } else {
    label = `unknown (no transcripts for ${totalCount} ${totalCount === 1 ? 'job' : 'jobs'})`;
  }

  return { totalUsd, knownCount, unknownCount, totalCount, label };
}

export async function fetchText(path) {
  const res = await fetch(path, { cache: 'no-store' });
  if (!res.ok) throw new Error(`${path}: HTTP ${res.status}`);
  return res.text();
}

export async function fetchFirstLine(path) {
  try {
    const text = await fetchText(path);
    return text.split('\n')[0].trim();
  } catch {
    return null;
  }
}

export function parseDirListing(htmlText) {
  const doc = new DOMParser().parseFromString(htmlText, 'text/html');
  const hrefs = [];
  for (const a of doc.querySelectorAll('a')) {
    const raw = a.getAttribute('href');
    if (!raw) continue;
    try {
      const decoded = decodeURIComponent(raw);
      if (!decoded || decoded === './' || decoded === '../' || decoded.startsWith('/')) continue;
      hrefs.push(decoded);
    } catch {
      continue;
    }
  }
  return hrefs;
}

export async function fetchCapabilities() {
  try {
    const res = await fetch('api/capabilities', { cache: 'no-store' });
    if (res.status === 404 || !res.ok) {
      setCsrfToken(null);
      return { writable: false };
    }
    const data = await res.json();
    if (!data || typeof data !== 'object') {
      setCsrfToken(null);
      return { writable: false };
    }
    const caps = { writable: Boolean(data.writable), ...data };
    setCsrfToken(caps.writable ? caps.csrf_token : null);
    return caps;
  } catch {
    setCsrfToken(null);
    return { writable: false };
  }
}

async function parseApiResponse(res) {
  const rawText = await res.text();
  let data = null;
  if (rawText) {
    try {
      data = JSON.parse(rawText);
    } catch {
      data = null;
    }
  }

  if (!res.ok || (data && data.ok === false)) {
    const msg =
      (data && typeof data.error === 'string' && data.error.trim()) ||
      rawText.trim() ||
      `Request failed (HTTP ${res.status})`;
    const err = new Error(msg);
    err.status = res.status;
    err.payload = data;
    throw err;
  }

  return data && typeof data === 'object' ? data : { ok: true };
}

export async function getApi(path) {
  const url = String(path || '').replace(/^\/+/, '');
  const res = await fetch(url, {
    method: 'GET',
    cache: 'no-store',
    credentials: 'same-origin',
  });
  return parseApiResponse(res);
}

export async function postApi(path, body = {}, options = {}) {
  const token = options.token ?? cachedCsrfToken;
  if (!token) {
    const err = new Error('Local API write token is unavailable. Reload from store local.');
    err.status = 403;
    throw err;
  }

  const url = String(path || '').replace(/^\/+/, '');
  const res = await fetch(url, {
    method: 'POST',
    cache: 'no-store',
    credentials: 'same-origin',
    headers: {
      'Content-Type': 'application/json',
      'X-Factory-Token': token,
    },
    body: JSON.stringify(body ?? {}),
  });

  return parseApiResponse(res);
}

function normalizeIssueNumber(issue) {
  const num = Number(issue);
  if (!Number.isInteger(num) || num <= 0) {
    const err = new Error('Invalid issue number');
    err.status = 400;
    throw err;
  }
  return num;
}

export async function fetchBacklog(refresh = false) {
  return getApi(refresh ? '/api/backlog?refresh=1' : '/api/backlog');
}

export async function fetchOtherIssues(refresh = false) {
  return getApi(refresh ? '/api/issues/other?refresh=1' : '/api/issues/other');
}

export async function updateBoardItem(issue, patch = {}, options = {}) {
  const num = normalizeIssueNumber(issue);
  return postApi(`/api/backlog/${num}/board`, patch, options);
}

export async function rollSprints(options = {}) {
  return postApi('/api/backlog/roll', {}, options);
}

export async function createIssue(title, body = '', options = {}) {
  return postApi('/api/issues', { title, body }, options);
}

export async function enqueueIssue(issue, options = {}) {
  const num = normalizeIssueNumber(issue);
  return postApi(`/api/issues/${num}/enqueue`, {}, options);
}

export async function fetchJobDiff(jobId) {
  if (!JOB_ID_RE.test(jobId)) {
    const err = new Error('Invalid job id');
    err.status = 400;
    throw err;
  }
  return getApi(`/api/jobs/${encodeURIComponent(jobId)}/diff`);
}

export function countIntakeFiles(files) {
  if (!Array.isArray(files)) return 0;
  return files.filter((f) => typeof f === 'string' && INTAKE_FILE_RE.test(f)).length;
}

export async function fetchIntakeCount(jobId) {
  if (!JOB_ID_RE.test(jobId)) return 0;
  try {
    const res = await fetch(`jobs/${encodeURIComponent(jobId)}/`, { cache: 'no-store' });
    if (res.status === 404 || !res.ok) return null;
    const hrefs = parseDirListing(await res.text());
    return countIntakeFiles(hrefs);
  } catch {
    return null;
  }
}

export async function fetchLive() {
  const res = await fetch('live.json', { cache: 'no-store' });
  if (res.status === 404) return null;
  if (!res.ok) throw new Error(`live.json: HTTP ${res.status}`);
  return res.json();
}

export async function fetchJobs() {
  const res = await fetch('jobs/', { cache: 'no-store' });
  if (res.status === 404) return [];
  if (!res.ok) throw new Error(`jobs/: HTTP ${res.status}`);
  const ids = parseDirListing(await res.text())
    .filter((h) => h.endsWith('/'))
    .map((h) => h.slice(0, -1))
    .filter((id) => JOB_ID_RE.test(id))
    .sort();

  const settled = await Promise.all(
    ids.map(async (id) => {
      const jobRes = await fetch(`jobs/${encodeURIComponent(id)}/job.json`, { cache: 'no-store' });
      if (jobRes.status === 404) return null;
      if (!jobRes.ok) throw new Error(`jobs/${id}/job.json: HTTP ${jobRes.status}`);
      return jobRes.json();
    })
  );
  return settled.filter(Boolean);
}

function fileRank(path) {
  const idx = FILE_ORDER.indexOf(path);
  if (idx !== -1) return [0, idx, path];
  const round = path.match(/^round-(\d+)\/(.+)\.md$/);
  if (round) {
    const rIdx = ROUND_ORDER.indexOf(round[2]);
    return [2, Number(round[1]) * 20 + (rIdx === -1 ? 15 : rIdx), path];
  }
  return [1, 0, path];
}

export function sortJobFiles(files) {
  return [...files].sort((a, b) => {
    const x = fileRank(a);
    const y = fileRank(b);
    return x[0] - y[0] || x[1] - y[1] || x[2].localeCompare(y[2]);
  });
}

async function listMarkdownDir(dirUrl) {
  const res = await fetch(dirUrl, { cache: 'no-store' });
  if (res.status === 404) return [];
  if (!res.ok) throw new Error(`${dirUrl}: HTTP ${res.status}`);
  const hrefs = parseDirListing(await res.text());
  const out = [];
  for (const h of hrefs) {
    if (h === 'proof/') continue;
    if (h.endsWith('/')) {
      const nested = await listMarkdownDir(dirUrl + encodeURIComponent(h.slice(0, -1)) + '/');
      for (const f of nested) out.push(h + f);
    } else if (h.endsWith('.md')) {
      out.push(h);
    }
  }
  return out;
}

export async function fetchJobFiles(jobId) {
  if (!JOB_ID_RE.test(jobId)) return [];
  const files = await listMarkdownDir(`jobs/${encodeURIComponent(jobId)}/`);
  return sortJobFiles(files);
}

export async function fetchJobProof(jobId) {
  if (!JOB_ID_RE.test(jobId)) return { available: false, files: [] };
  const dirUrl = `jobs/${encodeURIComponent(jobId)}/proof/`;
  try {
    const res = await fetch(dirUrl, { cache: 'no-store' });
    if (res.status === 404) return { available: false, files: [] };
    if (!res.ok) return { available: false, files: [] };
    const hrefs = parseDirListing(await res.text());
    const files = hrefs
      .filter((name) => !name.endsWith('/') && PROOF_NAME_RE.test(name))
      .map((name) => ({
        name,
        url: `${dirUrl}${encodeURIComponent(name)}`,
        kind: VIDEO_EXT_RE.test(name) ? 'video' : 'image',
      }));
    return { available: true, files };
  } catch {
    return { available: false, files: [] };
  }
}

export function verdictOf(line) {
  if (line === null) return 'pending';
  const m = line.match(/^(?:VERDICT|GATE):\s*(PASS|CHANGES|FAIL)$/);
  return m ? m[1] : 'invalid';
}

export async function fetchRoundVerdicts(job, n) {
  const key = `${job.id}/${n}`;
  if (roundCache.has(key)) return roundCache.get(key);
  const dir = `jobs/${encodeURIComponent(job.id)}/round-${n}/`;
  const v = { gate: verdictOf(await fetchFirstLine(`${dir}checks.md`)), reviews: {} };
  const reviewers = Object.keys(job.agents?.reviewers || {});
  if (v.gate === 'PASS') {
    await Promise.all(
      reviewers.map(async (r) => {
        v.reviews[r] = verdictOf(await fetchFirstLine(`${dir}review-${encodeURIComponent(r)}.md`));
      })
    );
  }
  const settled =
    v.gate === 'FAIL' ||
    (v.gate === 'PASS' &&
      reviewers.every((r) => v.reviews[r] === 'PASS' || v.reviews[r] === 'CHANGES'));
  if (settled && n < (job.round || 0)) {
    roundCache.set(key, v);
  }
  return v;
}
