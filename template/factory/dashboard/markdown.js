import { JOB_ID_RE, PROOF_NAME_RE, safeExternalUrl } from './api.js';

const VIDEO_EXT_RE = /\.(?:webm|mp4)$/i;

export function verdictTone(firstLine) {
  const line = String(firstLine || '').trim();
  if (/^(VERDICT:\s*PASS|GATE:\s*PASS|APPROVE|STATUS:\s*READY|DECISION:\s*ACCEPT)$/.test(line)) {
    return 'good';
  }
  if (/^(VERDICT:\s*CHANGES|DECISION:\s*NEEDS-INFO)$/.test(line)) {
    return 'warn';
  }
  if (/^(ESCALATE|REJECTED|STATUS:\s*BLOCKED|GATE:\s*FAIL|DECISION:\s*REJECT)$/.test(line)) {
    return 'stop';
  }
  return null;
}

export function parseHeaderBlock(text) {
  const headers = {};
  if (typeof text !== 'string') return headers;
  const lines = text.replace(/\r/g, '').split('\n');
  for (const line of lines) {
    const trimmed = line.trim();
    if (!trimmed) {
      if (Object.keys(headers).length > 0) break;
      continue;
    }
    const m = trimmed.match(/^([A-Z][A-Z0-9_-]*):\s*(.*)$/);
    if (!m) {
      if (verdictTone(trimmed) && Object.keys(headers).length === 0) continue;
      break;
    }
    headers[m[1]] = m[2].trim();
  }
  return headers;
}

export function extractSection(text, headingTitle) {
  if (typeof text !== 'string') return null;
  const lines = text.replace(/\r/g, '').split('\n');
  const target = headingTitle.trim().toLowerCase();
  const start = lines.findIndex((l) => {
    const m = l.match(/^##\s+(.*)$/);
    return m && m[1].trim().toLowerCase() === target;
  });
  if (start === -1) return null;
  let end = start + 1;
  while (end < lines.length && !/^#{1,2}\s/.test(lines[end])) end++;
  const body = lines.slice(start + 1, end).join('\n').trim();
  return body || null;
}

export function summarizeSection(text, headingTitle, maxLen = 140) {
  const body = extractSection(text, headingTitle);
  if (!body) return null;
  const lines = body
    .split('\n')
    .map((l) => l.replace(/^\s*(?:[-*+]|\d+\.|>)\s*/, '').trim())
    .filter((l) => l && !l.startsWith('```') && !l.startsWith('#'));
  if (lines.length === 0) return null;
  const joined = lines.slice(0, 2).join(' ').replace(/\s+/g, ' ').trim();
  if (joined.length <= maxLen) return joined;
  return `${joined.slice(0, maxLen - 1).trimEnd()}…`;
}

function splitSummary(lines) {
  const start = lines.findIndex((l) => /^##\s+Summary\s*$/i.test(l));
  if (start === -1) return { lines, summary: null };
  let end = start + 1;
  while (end < lines.length && !/^#{1,2}\s/.test(lines[end])) end++;
  return {
    lines: [...lines.slice(0, start), ...lines.slice(end)],
    summary: lines.slice(start + 1, end).join('\n'),
  };
}

function parseProofRef(href) {
  if (typeof href !== 'string') return null;
  const match = href.trim().match(/^(?:\.\/)?proof\/([^/?#]+)$/);
  if (!match) return null;
  let name = match[1];
  try {
    name = decodeURIComponent(name);
  } catch {
    return null;
  }
  if (!PROOF_NAME_RE.test(name)) return null;
  return name;
}

function buildProofUrl(jobId, name) {
  if (!jobId || !JOB_ID_RE.test(jobId) || !PROOF_NAME_RE.test(name)) return null;
  return `jobs/${encodeURIComponent(jobId)}/proof/${encodeURIComponent(name)}`;
}

function createReadOnlyProofNotice(name, prUrl) {
  const wrap = document.createElement('span');
  wrap.className = 'proof-readonly-notice';
  const label = document.createElement('span');
  label.textContent = `Proof: ${name}`;
  wrap.appendChild(label);

  const safePr = safeExternalUrl(prUrl);
  if (safePr) {
    const a = document.createElement('a');
    a.href = safePr;
    a.target = '_blank';
    a.rel = 'noopener noreferrer';
    a.textContent = 'View on PR ↗';
    wrap.appendChild(a);
  } else {
    const note = document.createElement('span');
    note.textContent = '(available on PR)';
    wrap.appendChild(note);
  }
  return wrap;
}

function createProofMediaFigure(name, altText, url) {
  const figure = document.createElement('figure');
  figure.className = 'md-proof-inline';
  if (VIDEO_EXT_RE.test(name)) {
    const video = document.createElement('video');
    video.controls = true;
    video.preload = 'metadata';
    video.src = url;
    figure.appendChild(video);
  } else {
    const link = document.createElement('a');
    link.href = url;
    link.target = '_blank';
    link.rel = 'noopener noreferrer';
    const img = document.createElement('img');
    img.src = url;
    img.alt = altText || name;
    img.loading = 'lazy';
    link.appendChild(img);
    figure.appendChild(link);
  }
  const caption = document.createElement('figcaption');
  caption.textContent = altText && altText !== name ? `${altText} (${name})` : name;
  figure.appendChild(caption);
  return figure;
}

function appendInline(parent, text, opts) {
  const tokenRe = /`([^`]+)`|!\[([^\]]*)\]\(([^)\s]+)\)|\[([^\]]+)\]\(([^)\s]+)\)|\*\*([^*]+)\*\*|\*([^*\s][^*]*?)\*/g;
  let lastIndex = 0;
  let match;

  while ((match = tokenRe.exec(text)) !== null) {
    if (match.index > lastIndex) {
      parent.appendChild(document.createTextNode(text.slice(lastIndex, match.index)));
    }

    if (match[1] !== undefined) {
      const code = document.createElement('code');
      code.textContent = match[1];
      parent.appendChild(code);
    } else if (match[2] !== undefined && match[3] !== undefined) {
      const alt = match[2];
      const href = match[3];
      const proofName = parseProofRef(href);
      if (proofName) {
        if (opts.isLocal) {
          const url = buildProofUrl(opts.jobId, proofName);
          if (url) {
            parent.appendChild(createProofMediaFigure(proofName, alt, url));
          } else {
            parent.appendChild(document.createTextNode(alt || proofName));
          }
        } else {
          parent.appendChild(createReadOnlyProofNotice(proofName, opts.prUrl));
        }
      } else {
        const safe = safeExternalUrl(href);
        if (safe) {
          const a = document.createElement('a');
          a.href = safe;
          a.target = '_blank';
          a.rel = 'noopener noreferrer';
          a.textContent = alt || safe;
          parent.appendChild(a);
        } else {
          parent.appendChild(document.createTextNode(alt || href));
        }
      }
    } else if (match[4] !== undefined && match[5] !== undefined) {
      const label = match[4];
      const href = match[5];
      const proofName = parseProofRef(href);
      if (proofName) {
        if (opts.isLocal) {
          const url = buildProofUrl(opts.jobId, proofName);
          if (url) {
            const a = document.createElement('a');
            a.href = url;
            a.target = '_blank';
            a.rel = 'noopener noreferrer';
            a.textContent = label;
            parent.appendChild(a);
          } else {
            parent.appendChild(document.createTextNode(label));
          }
        } else {
          parent.appendChild(createReadOnlyProofNotice(proofName, opts.prUrl));
        }
      } else {
        const safe = safeExternalUrl(href);
        if (safe) {
          const a = document.createElement('a');
          a.href = safe;
          a.target = '_blank';
          a.rel = 'noopener noreferrer';
          a.textContent = label;
          parent.appendChild(a);
        } else {
          const span = document.createElement('span');
          span.textContent = label;
          parent.appendChild(span);
        }
      }
    } else if (match[6] !== undefined) {
      const strong = document.createElement('strong');
      appendInline(strong, match[6], opts);
      parent.appendChild(strong);
    } else if (match[7] !== undefined) {
      const em = document.createElement('em');
      appendInline(em, match[7], opts);
      parent.appendChild(em);
    }

    lastIndex = tokenRe.lastIndex;
  }

  if (lastIndex < text.length) {
    parent.appendChild(document.createTextNode(text.slice(lastIndex)));
  }
}

function isListLine(line) {
  return /^\s*(?:[-*+]|\d+\.)\s+/.test(line);
}

function isBlockStart(line) {
  return /^(?:#{1,6}\s|```|\s*>|\||---+\s*$)/.test(line) || isListLine(line);
}

function renderBlocks(lines, opts) {
  const frag = document.createDocumentFragment();
  let i = 0;

  while (i < lines.length) {
    const line = lines[i];
    if (!line.trim()) {
      i++;
      continue;
    }

    if (line.startsWith('```')) {
      const body = [];
      i++;
      while (i < lines.length && !lines[i].startsWith('```')) {
        body.push(lines[i++]);
      }
      if (i < lines.length) i++;
      const pre = document.createElement('pre');
      const code = document.createElement('code');
      code.textContent = body.join('\n');
      pre.appendChild(code);
      frag.appendChild(pre);
      continue;
    }

    if (/^---+\s*$/.test(line.trim())) {
      frag.appendChild(document.createElement('hr'));
      i++;
      continue;
    }

    const heading = line.match(/^(#{1,6})\s+(.*)$/);
    if (heading) {
      const level = Math.min(heading[1].length, 4);
      const tagLevel = Math.min(level + 3, 6);
      const el = document.createElement(`h${tagLevel}`);
      el.className = `md-h${level}`;
      appendInline(el, heading[2], opts);
      frag.appendChild(el);
      i++;
      continue;
    }

    if (/^\s*>/.test(line)) {
      const body = [];
      while (i < lines.length && /^\s*>/.test(lines[i])) {
        body.push(lines[i++].replace(/^\s*>\s?/, ''));
      }
      const bq = document.createElement('blockquote');
      bq.appendChild(renderBlocks(body, opts));
      frag.appendChild(bq);
      continue;
    }

    if (line.startsWith('|')) {
      const rows = [];
      while (i < lines.length && lines[i].startsWith('|')) {
        rows.push(lines[i++]);
      }
      const bodyRows = rows.filter((r) => !/^\|[\s:|-]+\|$/.test(r.trim()));
      if (bodyRows.length > 0) {
        const wrap = document.createElement('div');
        wrap.className = 'md-table-wrap';
        const table = document.createElement('table');
        const thead = document.createElement('thead');
        const tbody = document.createElement('tbody');

        bodyRows.forEach((rowText, rowIdx) => {
          const cells = rowText
            .replace(/^\||\|$/g, '')
            .split('|')
            .map((c) => c.trim());
          const tr = document.createElement('tr');
          for (const cellText of cells) {
            const cell = document.createElement(rowIdx === 0 ? 'th' : 'td');
            if (rowIdx === 0) cell.scope = 'col';
            appendInline(cell, cellText, opts);
            tr.appendChild(cell);
          }
          if (rowIdx === 0) thead.appendChild(tr);
          else tbody.appendChild(tr);
        });

        table.appendChild(thead);
        if (tbody.childNodes.length > 0) table.appendChild(tbody);
        wrap.appendChild(table);
        frag.appendChild(wrap);
      }
      continue;
    }

    if (isListLine(line)) {
      const ordered = /^\s*\d+\./.test(line);
      const items = [];
      while (
        i < lines.length &&
        (isListLine(lines[i]) || (/^\s{2,}\S/.test(lines[i]) && items.length > 0))
      ) {
        const current = lines[i++];
        if (isListLine(current)) {
          items.push({
            indent: current.match(/^\s*/)[0].length,
            text: current.replace(/^\s*(?:[-*+]|\d+\.)\s+/, ''),
          });
        } else {
          items[items.length - 1].text += ` ${current.trim()}`;
        }
      }
      const list = document.createElement(ordered ? 'ol' : 'ul');
      for (const item of items) {
        const li = document.createElement('li');
        if (item.indent > 0) {
          li.style.marginLeft = `${item.indent * 0.6}em`;
        }
        const task = item.text.match(/^\[([ xX])\]\s+(.*)$/);
        if (task) {
          li.className = task[1] === ' ' ? 'md-task' : 'md-task is-done';
          appendInline(li, task[2], opts);
        } else {
          appendInline(li, item.text, opts);
        }
        list.appendChild(li);
      }
      frag.appendChild(list);
      continue;
    }

    const paraLines = [];
    while (i < lines.length && lines[i].trim() && !isBlockStart(lines[i])) {
      paraLines.push(lines[i++]);
    }
    const textJoined = paraLines.join(' ');
    const soleProofImg = textJoined.trim().match(/^!\[([^\]]*)\]\(([^)\s]+)\)$/);
    if (soleProofImg) {
      const proofName = parseProofRef(soleProofImg[2]);
      if (proofName) {
        if (opts.isLocal) {
          const url = buildProofUrl(opts.jobId, proofName);
          if (url) {
            frag.appendChild(createProofMediaFigure(proofName, soleProofImg[1], url));
            continue;
          }
        } else {
          const p = document.createElement('p');
          p.appendChild(createReadOnlyProofNotice(proofName, opts.prUrl));
          frag.appendChild(p);
          continue;
        }
      }
    }

    const p = document.createElement('p');
    appendInline(p, textJoined, opts);
    frag.appendChild(p);
  }

  return frag;
}

export function renderMarkdown(text, { jobId = null, prUrl = null, isLocal = false } = {}) {
  const frag = document.createDocumentFragment();
  if (typeof text !== 'string' || !text.trim()) {
    return frag;
  }
  const opts = { jobId, prUrl, isLocal };
  const rawLines = text.replace(/\r/g, '').split('\n');
  const { lines, summary } = splitSummary(rawLines);

  let headerEnd = 0;
  const first = (lines[0] || '').trim();
  const tone = verdictTone(first);
  if (tone) {
    const badge = document.createElement('div');
    badge.className = `md-verdict is-${tone}`;
    badge.textContent = first;
    frag.appendChild(badge);
    headerEnd = 1;

    const extra = [];
    while (headerEnd < lines.length && /^[A-Z][A-Z0-9_-]*:\s/.test(lines[headerEnd])) {
      extra.push(lines[headerEnd++]);
    }
    if (extra.length > 0) {
      const meta = document.createElement('div');
      meta.className = 'md-header-meta';
      meta.textContent = extra.join('\n');
      frag.appendChild(meta);
    }
  }

  if (summary !== null) {
    const box = document.createElement('section');
    box.className = 'md-summary';
    const heading = document.createElement('h4');
    heading.className = 'md-summary-title';
    heading.textContent = 'Summary';
    box.appendChild(heading);
    box.appendChild(renderBlocks(summary.split('\n'), opts));
    frag.appendChild(box);
  }

  frag.appendChild(renderBlocks(lines.slice(headerEnd), opts));
  return frag;
}
