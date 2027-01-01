// Quarterdeck page: two lists on one screen, pull requests and agents.
// Click a row to see more. Each list refreshes on its own interval.

import { runNeedsMe } from './needs-me.js';
import { PIPE_NODES, PIPE_STEPS, pipeNode, pipeProgress, pipeStage, pipeTrouble, pipeView } from './pipeline-bar.js';
import { dictated, forget, initDictation, micHtml, setDictation } from './speech.js';
import { buildTree } from './worktree-tree.js';
import { TB_COLUMNS, TB_WORDS, boardStage, cardSteps, countDown, parentStage, trackMoves } from './task-board.js';

const TOKEN = document.querySelector('meta[name="deck-token"]').content;
const $ = (selector) => document.querySelector(selector);
const dialog = $('#dialog');

const S = {
  orca: { ok: false, error: null, at: 0, agents: [], worktrees: [], repos: [] },
  github: { ok: false, error: null, at: 0, viewer: null, prs: [] },
  workflows: [], // task workflow runs
  reviews: [], // reviews started from this page, with what each agent is doing
  loop: null, // the review loop: settings, next pass, recent passes
  discarded: new Set(), // keys of pull requests the user discarded
  events: [], // agent state changes, oldest first
  prTab: 'review',
  open: new Set(), // expanded rows, as "pr:<key>" or "agent:<id>"
  jira: { at: 0, error: null, tickets: [], range: 'week', site: null },
  jiraRange: 'week', // 'week': updated in the last 7 days; 'open': everything not done
  auto: { prs: 60, agents: 60, jira: 300 }, // seconds between refreshes, 0 for off
  busy: new Set(),
};

// A board is one list on the page. GitHub takes about ten seconds to read, so its shortest interval is longer.
const BOARDS = {
  prs: { source: 'github', choices: [30, 60, 120, 300, 900, 0] },
  agents: { source: 'orca', choices: [5, 15, 30, 60, 300, 0] },
  jira: { source: 'jira', choices: [60, 300, 900, 0] },
};
const TIMELINE_MS = 6 * 3600_000;

// ---- helpers ---------------------------------------------------------------

const esc = (value) =>
  String(value ?? '').replace(/[&<>"']/g, (char) => ({ '&': '&amp;', '<': '&lt;', '>': '&gt;', '"': '&quot;', "'": '&#39;' })[char]);
const oneLine = (text) => String(text ?? '').replace(/\s+/g, ' ').trim();
const plural = (count, word) => `${count} ${word}${count === 1 ? '' : 's'}`;

/** Formats a duration in milliseconds: 45s, 12m, 5h, 3d. */
function dur(ms) {
  const seconds = Math.max(0, Math.round(ms / 1000));
  if (seconds < 60) return `${seconds}s`;
  if (seconds < 3600) return `${Math.round(seconds / 60)}m`;
  if (seconds < 86400) return `${Math.round(seconds / 3600)}h`;
  return `${Math.round(seconds / 86400)}d`;
}
/** Elapsed time that visibly counts: "8m 12s". */
function clock(ms) {
  const seconds = Math.max(0, Math.floor(ms / 1000));
  return seconds < 60 ? `${seconds}s` : seconds < 3600 ? `${Math.floor(seconds / 60)}m ${seconds % 60}s` : `${Math.floor(seconds / 3600)}h ${Math.floor((seconds % 3600) / 60)}m`;
}
const ago = (time) => dur(Date.now() - (typeof time === 'string' ? Date.parse(time) : time));
const when = (time) => new Date(time).toLocaleString([], { month: 'short', day: 'numeric', hour: '2-digit', minute: '2-digit' });

function setHtml(element, html) {
  if (element.__html === html) return;
  const first = element.__html === undefined;
  element.__html = html;
  if (first) {
    element.innerHTML = html;
    return;
  }
  // Patch what changed instead of replacing everything: a card redrawn every second for its clock
  // otherwise swaps out the element under the pointer, and WebKit (the Mac app) then drops the scroll
  // gesture, open <details>, scroll positions inside boxes and text being typed.
  const next = document.createElement('template');
  next.innerHTML = html;
  patchChildren(element, next.content);
}

/** Makes `live`'s children match `want`'s, keeping every node that can stay. */
function patchChildren(live, want) {
  const wanted = [...want.childNodes];
  wanted.forEach((node, index) => {
    const current = live.childNodes[index];
    if (!current) live.append(node);
    else if (!patchNode(current, node)) current.replaceWith(node);
  });
  while (live.childNodes.length > wanted.length) live.lastChild.remove();
}

/** Brings one node up to date in place; false when it must be replaced. */
function patchNode(live, want) {
  if (live.nodeType !== want.nodeType || live.nodeName !== want.nodeName) return false;
  if (live.nodeType !== Node.ELEMENT_NODE) {
    if (live.nodeValue !== want.nodeValue) live.nodeValue = want.nodeValue;
    return true;
  }
  // Something set by script on a node (its own setHtml cache) belongs to another renderer: replace it.
  if (live.__html !== undefined) return false;
  for (const { name } of [...live.attributes]) {
    if (!want.hasAttribute(name) && !(name === 'open' && live.nodeName === 'DETAILS')) live.removeAttribute(name);
  }
  for (const { name, value } of [...want.attributes]) if (live.getAttribute(name) !== value) live.setAttribute(name, value);
  // What the user is typing stays as it is.
  if ((live.nodeName === 'TEXTAREA' || live.nodeName === 'INPUT' || live.nodeName === 'SELECT') && live === document.activeElement) return true;
  if (live.nodeName === 'TEXTAREA') {
    if (dictated(live)) return true; // dictation leaves the box without the focus; its text stays too
    if (live.value !== want.value) live.value = want.value;
    return true;
  }
  patchChildren(live, want);
  return true;
}

async function api(path, body) {
  const response = await fetch(path, {
    method: 'POST',
    headers: { 'x-deck-token': TOKEN, 'content-type': 'application/json' },
    body: JSON.stringify(body),
  });
  // A restarted server has a new token; loading the page again picks it up.
  // (Dictation answers 403 when it is switched off; its note says so, and the page stays.)
  if (response.status === 403 && path !== '/api/speech') location.reload();
  const data = await response.json().catch(() => ({}));
  if (!response.ok) throw new Error(data.error || `HTTP ${response.status}`);
  return data;
}

async function act(type, payload, doneMessage) {
  try {
    const { result } = await api('/api/action', { type, ...payload });
    if (doneMessage) toast(doneMessage);
    return result || true;
  } catch (error) {
    toast(error.message, true);
    return false;
  }
}

function toast(message, bad = false) {
  const element = document.createElement('div');
  element.className = `toast${bad ? ' bad' : ''}`;
  element.textContent = message;
  $('#toasts').append(element);
  setTimeout(() => element.remove(), bad ? 7000 : 2600);
}

// ---- pull requests ---------------------------------------------------------

// True when none of my comment threads is still waiting: each is resolved or its code changed.
const allAddressed = (pr) => pr.threadStats.open + pr.threadStats.replied === 0;
const is = (status) => (pr) => pr.status === status;

// Each tab is a list of groups: a heading and the test that puts a pull request in it.
// A pull request lands in the first group that matches, reading the tabs left to right.
const PR_TABS = {
  review: {
    label: 'Review',
    groups: [
      ['New, not reviewed by you', is('needs_review')],
      ['Reviewed, all your comments addressed', (pr) => pr.status === 're_review' && allAddressed(pr)],
    ],
  },
  rereview: { label: 'Re-review', groups: [['Changed, but some of your comments are not addressed', is('re_review')]] },
  waiting: { label: 'Waiting on others', groups: [['Changed after you approved', is('approved_stale')], ['Waiting on the author', is('waiting_author')], ['Approved by you', is('approved')]] },
  mine: { label: 'My pull requests', groups: [['Changes requested', is('mine_changes')], ['Approved, ready to merge', is('mine_approved')], ['Waiting for review', is('mine_waiting')]] },
  discarded: { label: 'Discarded', groups: [['Hidden until you restore them', () => true]] },
};
const ALL_GROUPS = Object.entries(PR_TABS).flatMap(([tab, { groups }]) => groups.map(([title, test]) => ({ tab, title, test })));
/** The tab and group heading a pull request belongs to. */
const placeOf = (pr) => (S.discarded.has(pr.key) ? ALL_GROUPS.at(-1) : ALL_GROUPS.find((group) => group.test(pr)));
const tabOf = (pr) => placeOf(pr).tab;
const needsMe = (pr) => ['review', 'rereview'].includes(tabOf(pr));
const PR_DOT = { needs_review: 'attn', re_review: 'attn', mine_changes: 'attn', approved: 'good', mine_approved: 'good' };

const tag = (cls, text, title = '') => `<span class="tag ${cls}"${title ? ` title="${esc(title)}"` : ''}>${esc(text)}</span>`;

/** The facts about a pull request, as tags: CI, comments, resolved threads, what changed. */
function prTags(pr) {
  const tags = [];
  if (pr.approvedByMe) tags.push(tag('good', '✓ Approved by you', `You approved ${when(Date.parse(pr.approvedAt))}`));
  if (pr.checks === 'SUCCESS') tags.push(tag('good', 'CI passing'));
  else if (pr.checks === 'FAILURE' || pr.checks === 'ERROR') tags.push(tag('bad', 'CI failing'));
  else if (pr.checks) tags.push(tag('warn', 'CI running'));
  else tags.push(tag('', 'No CI'));
  tags.push(tag('', plural(pr.commentCount, 'comment'), 'All comments on this pull request, from everyone'));
  const all = pr.allThreads;
  if (all.total) tags.push(tag(all.resolved === all.total ? 'good' : 'warn', `${all.resolved}/${all.total} resolved`, 'Review threads from everyone that are marked resolved'));
  const mine = pr.threadStats;
  if (mine.total) {
    const addressed = mine.resolved + mine.outdated;
    tags.push(tag(addressed === mine.total ? 'good' : 'warn', `yours ${addressed}/${mine.total} addressed`, 'Your comment threads that are resolved or whose code changed'));
  }
  if (mine.replied) tags.push(tag('info', `${mine.replied} ${mine.replied === 1 ? 'reply' : 'replies'} to you`));
  if (pr.commitsSince.length) tags.push(tag('info', `${plural(pr.commitsSince.length, 'new commit')}`, 'Commits since your last review'));
  if (pr.requested && pr.myReview) tags.push(tag('info', 'review re-requested'));
  if (pr.mergeable === 'CONFLICTING') tags.push(tag('bad', 'merge conflicts'));
  if (pr.isDraft) tags.push(tag('', 'draft'));
  return tags.join('');
}

const FIX_WORDS = { conflicts: 'resolve conflicts', ci: 'make CI green', comments: 'address comments' };
/** The fix button's label, from what is wrong: "Resolve conflicts + make CI green". Empty when nothing is. */
function fixLabel(pr) {
  const text = ['conflicts', 'ci', 'comments'].filter((flag) => pr.fix?.[flag]).map((flag) => FIX_WORDS[flag]).join(' + ');
  return text && text[0].toUpperCase() + text.slice(1);
}

const REVIEW_ENDED = {
  fixed: ['good', 'Fixed. Session closed.'],
  unfixed: ['attn', 'The agent stopped with something still to fix. Its session is open; read its report.'],
  posted: ['good', 'Review posted on GitHub. Session closed.'],
  finished: ['good', 'Dry run finished. Nothing was posted; read it in Orca.'],
  stopped: ['attn', 'The agent stopped without posting a review. Its session is still open.'],
  closed: ['', 'The session was closed before the review finished.'],
  nostart: ['attn', 'The agent never started: its terminal did not run the command. The terminal shows:'],
  explained: ['good', 'Explainer written. Session closed.'],
  failed: ['attn', 'The agent stopped without writing the explainer. Its session is still open.'],
};

/** The progress of a review started from this page, shown inside its pull request row. */
function reviewBox(pr) {
  const review = S.reviews.find((item) => item.key === pr.key);
  if (!review) return '';
  const watch = review.agentId ? `<button class="btn" data-focus="${esc(review.agentId)}">Watch in Orca</button>` : '';
  if (review.status !== 'running') {
    const [cls, text] = REVIEW_ENDED[review.status];
    const shell = review.shell ? `<pre class="shell">${esc(review.shell)}</pre>` : '';
    return `<div class="review"><div class="review-head"><span class="dot ${cls}"></span><span>${text} <span class="dim">${ago(review.endedAt)} ago, took ${dur(review.endedAt - review.startedAt)}</span></span>${watch}</div>${shell}</div>`;
  }
  const steps = review.children
    .map((child) => `<div class="leaf"><span class="dot ${child.state === 'working' ? 'working' : 'good'}"></span><span class="leaf-name">${esc(child.name)}</span><span class="dim">${child.state === 'working' ? 'working' : 'done'}${child.tool ? ` · ${esc(child.tool)}` : ''}</span></div>`)
    .join('');
  return `<div class="review">
    <div class="review-head"><span class="dot working pulse"></span><span><b>${review.kind === 'explain' ? 'Explain' : review.kind === 'fix' ? esc(review.needs.map((flag) => FIX_WORDS[flag]).join(' + ').replace(/^./, (letter) => letter.toUpperCase())) : review.dryRun ? 'Dry-run review' : 'Review'} in progress</b>${review.loop ? ` <span class="tag info" title="Started by the review loop">loop${review.model ? ` · ${esc(review.model)}` : ''}</span>` : ''} <span class="dim">· ${ago(review.startedAt)}${review.tool ? ` · running ${esc(review.tool)}` : review.agentId ? '' : ' · starting'}</span></span>${watch}</div>
    ${review.message ? `<div class="review-say">${esc(review.message)}</div>` : ''}
    ${steps}
  </div>`;
}
const reviewRunning = (pr) => S.reviews.some((review) => review.key === pr.key && review.status === 'running');
/** True while an explain runs on the pull request: Review and Fix are then disabled but keep their labels. */
const explainRunning = (pr) => S.reviews.some((review) => review.key === pr.key && review.status === 'running' && review.kind === 'explain');
/** Its place in the review loop's queue, from 1, or 0. */
const queuedAt = (pr, kind) => (S.loop?.queue || []).findIndex((job) => job.key === pr.key && job.kind === kind) + 1;
const loopOn = () => !!S.loop?.settings.enabled;
/** In a review or fix dialog while the loop is on: this joins the queue instead of starting at once. */
const queueNote = () => (loopOn() ? `<p class="plan dim">The review loop is on, so this joins its queue ahead of the loop's own jobs (behind ${plural(S.loop.queue.filter((job) => job.manual).length, 'other job')} you asked for). The pool has ${S.loop.running} of ${S.loop.settings.maxSessions} slots busy and starts it as soon as one is free and no session is active in the pull request's worktree.</p>` : '');

/** The explainer of a listed pull request, { head, at }, or null. */
const explainerOf = (pr) => S.github.explainers?.[pr.key] || null;
const explainerStale = (pr) => !!explainerOf(pr) && explainerOf(pr).head !== pr.head;

/**
 * Explain, or Read explainer once one is written, even when new commits have come since:
 * the explainer then offers to update itself. It stays readable while an update runs or waits in the queue.
 */
function explainButton(pr) {
  const explaining = explainRunning(pr);
  const queued = queuedAt(pr, 'explain');
  if (explainerOf(pr)) {
    const title = explaining ? 'Being updated: this opens the previous one' : queued ? `Update queued #${queued}: this opens the previous one` : explainerStale(pr) ? 'New commits since it was written: open it to read it or update it' : 'Open the explainer';
    return `<button class="btn" data-explainer="${esc(pr.key)}" title="${title}">Read explainer</button>`;
  }
  const label = explaining ? 'Explaining…' : queued ? `Queued #${queued}` : 'Explain';
  return `<button class="btn" data-explain="${esc(pr.key)}"${reviewRunning(pr) || queued ? ' disabled' : ''}>${label}</button>`;
}

/** Explained, and out of date when the pull request has moved on since. Each opens the explainer. */
function explainTags(pr) {
  if (!explainerOf(pr)) return '';
  const open = (cls, text, title) => `<button type="button" class="tag ${cls} tag-btn" data-explainer="${esc(pr.key)}" title="${esc(title)}">${esc(text)}</button>`;
  return open('info', 'Explained', `Explainer written ${ago(explainerOf(pr).at)} ago. Click to read it.`) + (explainerStale(pr) ? open('warn', 'out of date', 'New commits since the explainer was written') : '');
}

function prItem(pr) {
  const key = `pr:${pr.key}`;
  const reviewer = pr.role === 'reviewer';
  const buttons = S.discarded.has(pr.key)
    ? `<button class="btn" data-restore="${esc(pr.key)}">Restore</button>`
    : reviewer
    ? `<button class="btn quiet" data-discard="${esc(pr.key)}" title="Hide this pull request. You can restore it from the Discarded tab.">Discard</button>
       ${pr.myReview ? `<a class="btn" href="${esc(pr.sinceUrl)}" target="_blank" rel="noopener">See changes</a>` : ''}
       ${explainButton(pr)}
       <button class="btn" data-review="${esc(pr.key)}"${reviewRunning(pr) || queuedAt(pr, 'review') ? ' disabled' : ''}>${reviewRunning(pr) && !explainRunning(pr) ? 'Reviewing…' : queuedAt(pr, 'review') ? `Queued #${queuedAt(pr, 'review')}` : pr.myReview ? 'Re-review' : 'Review'}</button>
       ${pr.approvedByMe ? '' : `<button class="btn primary" data-approve="${esc(pr.key)}">Approve</button>`}`
    : `<button class="btn quiet" data-discard="${esc(pr.key)}" title="Hide this pull request. You can restore it from the Discarded tab.">Discard</button>
       <a class="btn" href="${esc(pr.url)}" target="_blank" rel="noopener">Open</a>
       ${explainButton(pr)}
       ${fixLabel(pr) ? `<button class="btn primary" data-fix="${esc(pr.key)}"${reviewRunning(pr) || queuedAt(pr, 'fix') ? ' disabled' : ''}>${reviewRunning(pr) && !explainRunning(pr) ? 'Fixing…' : queuedAt(pr, 'fix') ? `Queued #${queuedAt(pr, 'fix')}` : esc(fixLabel(pr))}</button>` : ''}`;
  return `<div class="item" data-pr="${esc(pr.key)}">
    <div class="item-row" data-toggle="${esc(key)}" tabindex="0" role="button" aria-expanded="${S.open.has(key)}">
      <span class="dot ${PR_DOT[pr.status] || ''}"></span>
      <div class="item-text">
        <div class="item-title">${esc(pr.title)}</div>
        <div class="item-sub">${esc(pr.repo.split('/')[1])} #${pr.number} · ${esc(pr.author)} · updated ${ago(pr.updatedAt)} ago</div>
        <div class="tags">${prTags(pr)}${S.discarded.has(pr.key) ? '' : explainTags(pr)}</div>
      </div>
      <div class="item-acts under">${buttons}</div>
    </div>
    ${reviewBox(pr)}
    ${S.open.has(key) ? prMore(pr) : ''}
  </div>`;
}

const THREAD_WORD = { resolved: ['good', 'Resolved'], outdated: ['good', 'Code changed'], replied: ['attn', 'Replied'], open: ['attn', 'Not addressed'] };

function prMore(pr) {
  let html = `<div class="more"><a href="${esc(pr.url)}" target="_blank" rel="noopener">Open on GitHub</a>`;
  if (pr.myReview) html += ` <span class="dim">· you reviewed ${ago(pr.myReview.at)} ago</span>`;
  if (pr.threads.length) {
    html += `<h4>Your comments</h4><ul>${pr.threads
      .map((thread) => {
        const [cls, word] = THREAD_WORD[thread.state];
        return `<li><span class="word ${cls}">${word}</span> · <a href="${esc(thread.url)}" target="_blank" rel="noopener">${esc((thread.path || 'comment').split('/').pop())}${thread.line ? `:${thread.line}` : ''}</a>
          <div>${esc(thread.body)}</div>${thread.reply ? `<div class="reply">${esc(thread.reply.author)}: ${esc(thread.reply.body)}</div>` : ''}</li>`;
      })
      .join('')}</ul>`;
  }
  if (pr.commitsSince.length) {
    html += `<h4>New commits since your review</h4><ul>${pr.commitsSince
      .map((commit) => `<li><a href="${esc(pr.url)}/commits/${esc(commit.oid)}" target="_blank" rel="noopener">${esc(commit.message)}</a> <span class="dim">· ${ago(commit.at)} ago</span></li>`)
      .join('')}</ul>`;
  }
  if (!pr.threads.length && !pr.commitsSince.length) html += '<p class="dim">Nothing more to show.</p>';
  return `${html}</div>`;
}

/**
 * Your reviews at the top of the pull requests: today, this week (from Monday), this month and a day on
 * average, as tiles like the Agents panel's, with a bar a day for the last 14 days.
 */
function renderPrStats() {
  const list = S.github.reviewed;
  if (!list) return setHtml($('#prStats'), S.github.at ? '<span class="dim">Reading your review history…</span>' : '');
  const DAY = 86_400_000;
  const today = new Date();
  today.setHours(0, 0, 0, 0);
  const week = new Date(today);
  week.setDate(today.getDate() - ((today.getDay() + 6) % 7));
  const month = new Date(today);
  month.setDate(1);
  // A pull request reviewed twice in a period counts once in it.
  const count = (from, to = Infinity) => new Set(list.filter((review) => Date.parse(review.at) >= from && Date.parse(review.at) < to).map((review) => review.url)).size;
  // Each local day from midnight; setDate keeps the days right across a change of clock.
  const dayStart = (back) => {
    const day = new Date(today);
    day.setDate(today.getDate() - back);
    return day;
  };
  const days = Array.from({ length: 30 }, (_, back) => count(dayStart(back).getTime(), dayStart(back - 1).getTime()));
  const average = days.reduce((sum, number) => sum + number, 0) / 30;
  const shown = (number) => (number < 10 && !Number.isInteger(number) ? number.toFixed(1) : String(Math.round(number)));
  const todayCount = days[0];
  const versus = todayCount - average;
  const weekDays = Math.round((today - week) / DAY) + 1;
  const monthDays = today.getDate();
  const monthCount = count(month.getTime());
  const recent = days.slice(0, 14).reverse();
  const most = Math.max(...recent, 1);
  const bars = recent.map((number, index) => {
    const day = dayStart(13 - index);
    const name = day.toLocaleDateString(undefined, { weekday: 'short' });
    return `<div class="day${index === 13 ? ' today' : ''}${[0, 6].includes(day.getDay()) ? ' weekend' : ''}" title="${esc(`${name} ${day.toLocaleDateString()}: ${plural(number, 'pull request')} reviewed`)}"><i style="height:${Math.max(Math.round((number / most) * 100), number ? 4 : 0)}%"></i><small>${esc(name.slice(0, 1))}</small></div>`;
  }).join('');
  setHtml(
    $('#prStats'),
    `<div class="pr-stats-head"><span>Your reviews</span><span class="dim">last 14 days</span></div><div class="usage pr-usage" title="Pull requests you reviewed, read from GitHub every ten minutes. A pull request reviewed more than once in a period counts once in it; your own are not counted.">
      <div class="usage-numbers">
        ${stat(todayCount, 'today', `${versus >= 0 ? '+' : '−'}${shown(Math.abs(versus))} vs avg`)}
        ${stat(count(week.getTime()), 'this week', `${shown(count(week.getTime()) / weekDays)} / day`)}
        ${stat(monthCount, 'this month', `${shown(monthCount / monthDays)} / day`)}
        ${stat(shown(average), 'avg / day', 'last 30 days')}
      </div>
      <div class="usage-days pr-days" aria-hidden="true">${bars}</div>
    </div>`,
  );
}

function renderPrTabs() {
  const count = (tab) => {
    const prs = S.github.prs.filter((pr) => tabOf(pr) === tab);
    const running = prs.filter(reviewRunning).length;
    return `${prs.length}${running ? ` · ${running}\u00a0running` : ''}`; // the number and its word stay on one line
  };
  setHtml(
    $('#prTabs'),
    Object.entries(PR_TABS)
      .map(([id, tab]) => `<button role="tab" data-tab="${id}" aria-selected="${S.prTab === id}">${tab.label} ${S.github.at ? count(id) : ''}</button>`)
      .join(''),
  );
}

function renderPrs() {
  renderPrStats();
  renderPrTabs();
  let html = S.github.error ? `<div class="error">GitHub: ${esc(S.github.error)}</div>` : '';
  if (!S.github.at) html += '<div class="empty">Loading pull requests…</div>';
  else {
    const newest = (a, b) => Date.parse(b.updatedAt) - Date.parse(a.updatedAt);
    const shown = S.github.prs.filter((pr) => tabOf(pr) === S.prTab).sort(newest);
    const sections = PR_TABS[S.prTab].groups.map(([title]) => [title, shown.filter((pr) => placeOf(pr).title === title)]).filter(([, prs]) => prs.length);
    html += sections.map(([title, prs]) => `<h3>${title} (${prs.length})</h3>${prs.map(prItem).join('')}`).join('');
    if (!sections.length && !S.github.error) html += '<div class="empty">Nothing here.</div>';
    html += `<p class="note">Showing open pull requests with activity in the last ${S.github.maxAgeDays ?? 7} days.</p>`;
  }
  setHtml($('#prList'), html);
}

// ---- running now -------------------------------------------------------------
// Every review, fix and explain in progress, above the tabs, so it shows whichever tab is selected.

function renderRunning() {
  const running = S.reviews.filter((review) => review.status === 'running').sort((a, b) => a.startedAt - b.startedAt);
  const rows = running.map((review) => {
    const [repo, number] = review.key.split('#');
    const name = `${repo.split('/')[1]} #${number}`;
    const pr = prByKey(review.key);
    const title = pr?.title || review.title || '';
    const kind = review.kind === 'explain' ? 'Explain' : review.kind === 'fix' ? 'Fix' : review.dryRun ? 'Dry-run review' : 'Review';
    const open = pr
      ? `<button type="button" class="btn" data-show-pr="${esc(review.key)}" aria-label="Show ${esc(name)}">Show</button>`
      : `<a class="btn" href="https://github.com/${esc(repo)}/pull/${esc(number)}" target="_blank" rel="noopener">Open on GitHub</a>`;
    return `<li><b>${kind}</b><span class="rn-pr">${esc(name)}</span><span class="rn-title" title="${esc(title)}">${esc(title)}</span><span class="rn-time" data-since="${esc(review.startedAt)}"></span>${open}</li>`;
  });
  setHtml($('#runningNow'), rows.length ? `<h3>Running now</h3><ul class="rn-list">${rows.join('')}</ul>` : '');
  fillRunningTimes();
}

/** Written apart from the list's HTML, so counting does not rebuild it and Show keeps the keyboard focus. */
function fillRunningTimes() {
  for (const element of document.querySelectorAll('#runningNow [data-since]')) element.textContent = clock(Date.now() - Number(element.dataset.since));
}

// ---- review loop -------------------------------------------------------------
// On a timer the server starts /review-pr agents for pull requests waiting on you.
// This is its status line above the pull request tabs, and its settings dialog.

const LOOP_KINDS = { needs_review: 'New, not reviewed by you', re_review: 'Changed since your review' };
const hhmm = (time) => new Date(time).toLocaleTimeString([], { hour: '2-digit', minute: '2-digit' });
const inMinutes = (time) => (time <= Date.now() ? 'now' : `in ${dur(time - Date.now())} <span class="dim">(${hhmm(time)})</span>`);

function renderLoop() {
  const loop = S.loop;
  if (!loop) return setHtml($('#loopBar'), '');
  const set = loop.settings;
  if (!set.enabled) {
    return setHtml($('#loopBar'), `<div class="rl-bar off">
      <span class="rl-state"><span class="dot"></span><b>Review loop</b> off</span>
      <span class="dim">A queue and a pool of agents: reviews pull requests waiting on you, and fixes conflicts, CI and comments on yours.</span>
      <span class="rl-acts"><button class="btn" data-loop="settings">Set up</button></span>
    </div>`);
  }
  const agent = harnessList().find((item) => item.id === set.agent)?.name || set.agent || 'default agent';
  const models = set.models.length ? set.models.join(', ') : 'default model';
  const facts = [
    `pool <b>${loop.running}/${set.maxSessions}</b> busy`,
    `queue <b>${loop.queue.length}</b>`,
    `pass every <b>${set.intervalMinutes}m</b>`,
    `<b>${esc(agent)}</b> · ${esc(models)}`,
    set.fixMine && !set.dryRun ? `fix mine: <b>${esc(set.fixKinds.join(', '))}</b>` : '',
    set.autoApprove && !set.dryRun ? `<span title="${esc(approveWords(set.approveRules).join('\n'))}">auto-approve <b>on</b></span>` : '',
    set.dryRun ? '<b class="warn">dry run</b>' : '',
    set.repos.length ? `${esc(set.repos.join(', '))}` : '',
  ].filter(Boolean);
  const slots = Array.from({ length: set.maxSessions }, (_, index) => `<i class="${index < loop.running ? 'busy' : ''}"></i>`).join('');
  const full = loop.running >= set.maxSessions;
  const queue = loop.queue.length
    ? `<ol class="rl-queue">${loop.queue
        .map((job, index) => `<li><span class="rl-pos">${index + 1}</span><div class="rl-job"><div class="rl-line"><span class="rl-kind rl-${job.kind}">${job.kind === 'fix' ? `fix ${esc((job.needs || []).join('+'))}` : 'review'}</span>
          <a href="${esc(job.url)}" target="_blank" rel="noopener">${esc(job.key)}</a>${job.manual ? ` <span class="tag info" title="You asked for it; it goes ahead of the loop's own jobs">you${job.model ? ` · ${esc(job.model)}` : ''}${job.dryRun ? ' · dry run' : ''}</span>` : ''} <span class="rl-title">${esc(job.title)}</span></div>
          <div class="rl-wait${job.hold ? ' held' : ''}">${job.hold ? `waits: ${esc(job.hold)}` : full ? 'next free slot' : 'starting'} · queued ${ago(job.queuedAt)} ago</div></div>
          <button class="btn quiet" data-loop-drop="${esc(job.key)}" data-kind="${job.kind}" title="Take it out of the queue. It comes back only when the pull request changes.">✕</button></li>`)
        .join('')}</ol>`
    : '<p class="rl-empty dim">Queue empty.</p>';
  const log = loop.log.length
    ? `<details class="rl-log" data-keep="loop-log"${S.open.has('loop-log') ? ' open' : ''}><summary>activity · ${esc(logText(loop.log[0]))} ${ago(loop.log[0].at)} ago</summary><ol>${loop.log.map(logLine).join('')}</ol></details>`
    : '';
  setHtml($('#loopBar'), `<div class="rl-bar on">
    <span class="rl-state"><span class="dot ${loop.passing ? 'working pulse' : 'good'}"></span><b>Review loop</b> <span class="rl-slots" title="${loop.running} of ${set.maxSessions} pool agents at work">${slots}</span> ${loop.passing ? 'reading GitHub…' : `next pass ${inMinutes(loop.nextAt)}`}</span>
    <span class="rl-facts">${facts.map((fact) => `<span>${fact}</span>`).join('')}</span>
    <span class="rl-acts"><button class="btn" data-loop="run"${loop.passing ? ' disabled' : ''}>Run pass now</button><button class="btn" data-loop="settings">Settings</button></span>
    ${queue}
    ${log}
  </div>`);
}

const jobWhat = (item) => (item.kind === 'fix' ? `fix${item.needs?.length ? ` ${item.needs.join('+')}` : ''}` : item.kind || '');
const logText = (entry) => (entry.type === 'start' ? `started ${jobWhat(entry)} ${entry.key}` : entry.type === 'drop' ? `dropped ${entry.key}` : entry.text);

function logLine(entry) {
  const time = `<span class="dim">${hhmm(entry.at)}</span>`;
  if (entry.type === 'start') return `<li class="good">${time} + ${jobWhat(entry)} ${esc(entry.key)}${entry.model ? ` <span class="dim">(${esc(entry.model)})</span>` : ''} <span class="dim">${esc(entry.text)}</span></li>`;
  if (entry.type === 'drop') return `<li class="dim">${time} − ${jobWhat(entry)} ${esc(entry.key)}: ${esc(entry.text)}</li>`;
  if (entry.type === 'approve') return `<li class="good">${time} ✓ approved ${esc(entry.key)} <span class="dim">${esc(entry.text.replace(/^approved: /, ''))}</span></li>`;
  if (entry.type === 'approve-wait') return `<li>${time} … ${esc(entry.key)}: <span class="dim">${esc(entry.text)}</span></li>`;
  if (entry.type === 'error') return `<li class="bad">${time} ✕ ${entry.key ? `${jobWhat(entry)} ${esc(entry.key)}: ` : ''}${esc(entry.text)}</li>`;
  const added = (entry.added || []).map((item) => `<li class="good">+ queued ${jobWhat(item)} ${esc(item.key)}</li>`).join('');
  const left = (entry.left || []).map((item) => `<li class="dim">− ${item.kind ? `${item.kind} ` : ''}${esc(item.key)}: ${esc(item.why)}</li>`).join('');
  return `<li>${time} pass: ${esc(entry.text)}${added || left ? `<ul>${added}${left}</ul>` : ''}</li>`;
}

/** Model choices for the loop's agent: tick any number; the loop takes them in turn. */
function loopModels(agentId, chosen) {
  const harness = harnessList().find((item) => item.id === agentId) || harnessList().find((item) => item.default);
  const known = (harness?.models || []).filter((model) => model.id !== 'auto');
  const boxes = known.map((model) => `<label class="rl-chip"><input type="checkbox" name="loopModel" value="${esc(model.id)}"${chosen.includes(model.id) ? ' checked' : ''}> ${esc(model.label || model.id)}</label>`).join('');
  const other = chosen.filter((id) => !known.some((model) => model.id === id));
  return `<div class="rl-chips">${boxes || '<span class="dim">No model list for this agent; type ids below.</span>'}</div>
    <input name="loopModelsOther" value="${esc(other.join(', '))}" placeholder="Other model ids, comma separated" autocomplete="off" spellcheck="false">`;
}

function openLoop() {
  const loop = S.loop;
  if (!loop) return toast('The review loop is still loading', true);
  const set = loop.settings;
  const list = harnessList();
  const agentId = set.agent || (list.find((item) => item.default) || list[0]).id;
  dialog.className = 'wide';
  dialog.innerHTML = `<form data-form="review-loop" class="rl-form">
    <h2>Review loop</h2>
    <p class="dim">A queue and a pool of agents. Each pass reads GitHub and queues a <code>/review-pr</code> job for each pull request waiting on your review, and a <code>/fix-pr</code> job for each of yours with conflicts, failing CI or unresolved comments. The pool runs at most <b>Sessions at once</b> of them and starts the next queued job as soon as one is done. A job waits while a session is active in its pull request's worktree. The same commit is not reviewed twice, and the same problems are not fixed twice.</p>
    <label class="rl-switch"><input type="checkbox" name="enabled" role="switch"${set.enabled ? ' checked' : ''}><span class="rl-track" aria-hidden="true"></span><span class="rl-say"><b>Review loop</b><small class="rl-on">On: it fills the queue on a timer and starts agents by itself</small><small class="rl-off">Off: nothing starts by itself; Review and fix start at once</small></span></label>
    <div class="rl-grid">
      <label>Sessions at once (pool size)<input type="number" name="maxSessions" min="1" max="10" step="1" value="${set.maxSessions}" required>
        <small>Its own cap. The deck-wide cap of ${loop.maxAgents} agents and the memory guard still apply.</small></label>
      <label>Minutes between passes (filling the queue)<input type="number" name="intervalMinutes" min="5" max="1440" step="1" value="${set.intervalMinutes}" list="loopEvery" required>
        <small>5 to 1440. The pool does not wait for a pass: it starts the next job as soon as a slot frees.</small></label>
      <datalist id="loopEvery">${[10, 15, 30, 60, 120, 240].map((minutes) => `<option value="${minutes}">`).join('')}</datalist>
    </div>
    <label>Agent<select name="loopAgent">${list.map((item) => `<option value="${esc(item.id)}"${item.id === agentId ? ' selected' : ''}>${esc(item.name)}</option>`).join('')}</select></label>
    <label>Models <span class="dim">· taken in turn, one per session; none ticked means the agent's default</span></label>
    <div id="loopModels">${loopModels(agentId, set.models)}</div>
    <label>Pull requests to review</label>
    <div class="rl-chips">${Object.entries(LOOP_KINDS).map(([id, text]) => `<label class="rl-chip"><input type="checkbox" name="loopStatus" value="${id}"${set.statuses.includes(id) ? ' checked' : ''}> ${text}</label>`).join('')}
      <label class="rl-chip"><input type="checkbox" name="includeDrafts"${set.includeDrafts ? ' checked' : ''}> Drafts too</label></div>
    <label>Your pull requests</label>
    <div class="rl-chips"><label class="rl-chip"><input type="checkbox" name="fixMine"${set.fixMine ? ' checked' : ''}> Fix them</label>
      ${Object.entries(FIX_WORDS).map(([id, text]) => `<label class="rl-chip"><input type="checkbox" name="fixKind" value="${id}"${set.fixKinds.includes(id) ? ' checked' : ''}> ${text}</label>`).join('')}</div>
    <small class="dim">Each pull request is fixed at most 3 times by the loop until nothing is left to fix. Skipped on a dry run, since a fix pushes code.</small>
    ${approveHtml(set)}
    <label>Only these repositories <span class="dim">· owner/repo, comma separated; empty means all</span>
      <input name="repos" value="${esc(set.repos.join(', '))}" placeholder="acme/shop-web, acme/api" autocomplete="off" spellcheck="false"></label>
    <label class="check"><input type="checkbox" name="dryRun"${set.dryRun ? ' checked' : ''}> Dry run: the agent shows its findings in its session and posts nothing</label>
    <p class="plan dim" id="loopPlan"></p>
    <div class="foot"><button type="button" class="btn" data-close>Cancel</button><button class="btn primary">Save</button></div>
  </form>`;
  dialog.showModal();
  loopPlan(dialog.querySelector('form'));
}

/** The auto-approve switch of the settings dialog, with its rules. */
function approveHtml(set) {
  const rules = set.approveRules;
  const chip = (name, on, text) => `<label class="rl-chip"><input type="checkbox" name="${name}"${on ? ' checked' : ''}> ${text}</label>`;
  const text = (name, label, value, placeholder) => `<label>${label}<input name="${name}" value="${esc(value.join(', '))}" placeholder="${placeholder}" autocomplete="off" autocapitalize="off" spellcheck="false"></label>`;
  return `<label class="rl-switch"><input type="checkbox" name="autoApprove" role="switch"${set.autoApprove ? ' checked' : ''}><span class="rl-track" aria-hidden="true"></span><span class="rl-say"><b>Auto-approve</b><small class="rl-on">On: a clean pull request that meets the rules below is approved as you</small><small class="rl-off">Off: every approval is yours to give</small></span></label>
    <fieldset class="rl-rules" id="approveRules">
      <legend>Approval rules</legend>
      <p class="dim"><b>Always:</b> a review from here found nothing on the latest commit, CI is not failing or running, no conflicts, not a draft, your own comments resolved. The rules below only make it stricter.</p>
      <div class="rl-chips">${chip('apNeedCi', rules.needCi, 'CI checks must exist')}${chip('apNoChanges', rules.noChangesRequested, 'Nobody else requested changes')}${chip('apAllThreads', rules.allThreads, "Everyone's threads resolved")}${chip('apSensitive', rules.sensitive, 'Leave sensitive files to me')}</div>
      <small>Sensitive files: CI workflows, sign-in, permissions, billing, secrets, migrations, Docker and .env files.</small>
      <div class="rl-grid">
        <label>Most changed lines<input type="number" name="apMaxLines" min="1" step="1" value="${rules.maxLines ?? ''}" placeholder="no limit"></label>
        <label>Most changed files<input type="number" name="apMaxFiles" min="1" step="1" value="${rules.maxFiles ?? ''}" placeholder="no limit"></label>
        ${text('apAuthors', 'Only these authors', rules.authors, 'anyone')}
        ${text('apSkipAuthors', 'Never these authors', rules.skipAuthors, 'dependabot, renovate')}
      </div>
      ${text('apBases', 'Only into these branches', rules.bases, 'any branch; for example main, release/*')}
      <label>Leave these paths to me <span class="dim">· one per line; * within a folder, ** across folders, a folder ends in /</span>
        <textarea name="apPaths" rows="3" placeholder="infra/&#10;**/*.sql" spellcheck="false">${esc(rules.paths)}</textarea></label>
      <div class="plan" id="approvePlan"></div>
      <small>The approval carries a line saying the review loop gave it. The activity log names the rule that holds one back.</small>
    </fieldset>`;
}

/** The approval rules as a list of plain conditions. Takes them as saved or as typed in the dialog. */
function approveWords(rules) {
  const names = (value) => (Array.isArray(value) ? value : String(value || '').split(/[\s,]+/)).filter(Boolean).join(', ');
  const paths = String(rules.paths || '').split('\n').map((line) => line.trim()).filter((line) => line && !line.startsWith('#'));
  const left = [rules.sensitive ? 'sensitive files' : '', ...paths].filter(Boolean).join(', ');
  return [
    'a review from here found nothing on its latest commit',
    `CI is green${rules.needCi ? '' : ', or the repository has none'}`,
    'it has no conflicts and is not a draft',
    rules.allThreads ? 'every review thread is resolved' : 'your comments are resolved',
    rules.noChangesRequested ? 'nobody else requested changes' : '',
    rules.maxLines ? `it changes at most ${rules.maxLines} lines` : '',
    rules.maxFiles ? `it changes at most ${rules.maxFiles} files` : '',
    names(rules.authors) ? `its author is one of: ${names(rules.authors)}` : '',
    names(rules.skipAuthors) ? `its author is not: ${names(rules.skipAuthors)}` : '',
    names(rules.bases) ? `it goes into: ${names(rules.bases)}` : '',
    left ? `it does not touch: ${left}` : '',
  ].filter(Boolean);
}

/** Reads the settings dialog. */
function loopSettingsOf(form) {
  const ticked = (name) => [...form.querySelectorAll(`[name="${name}"]:checked`)].map((box) => box.value);
  const other = form.loopModelsOther.value.split(/[\s,]+/).map((id) => id.trim()).filter(Boolean);
  return {
    enabled: form.enabled.checked,
    maxSessions: Number(form.maxSessions.value),
    intervalMinutes: Number(form.intervalMinutes.value),
    agent: form.loopAgent.value,
    models: [...ticked('loopModel'), ...other],
    statuses: ticked('loopStatus'),
    includeDrafts: form.includeDrafts.checked,
    repos: form.repos.value,
    dryRun: form.dryRun.checked,
    fixMine: form.fixMine.checked,
    fixKinds: ticked('fixKind'),
    autoApprove: form.autoApprove.checked,
    approveRules: {
      needCi: form.apNeedCi.checked,
      allThreads: form.apAllThreads.checked,
      noChangesRequested: form.apNoChanges.checked,
      sensitive: form.apSensitive.checked,
      maxLines: form.apMaxLines.value,
      maxFiles: form.apMaxFiles.value,
      authors: form.apAuthors.value,
      skipAuthors: form.apSkipAuthors.value,
      bases: form.apBases.value,
      paths: form.apPaths.value,
    },
  };
}

/** What a pass would do with the settings in the dialog, as the command each agent runs. */
function loopPlan(form) {
  const set = loopSettingsOf(form);
  // A disabled field is not checked by the browser, so a bad number in the closed rules cannot block Save.
  $('#approveRules').disabled = !set.autoApprove;
  $('#approveRules').hidden = !set.autoApprove;
  $('#approvePlan').innerHTML = `${!set.enabled ? '<b class="warn">The review loop is off, so nothing is approved until you switch it on.</b> ' : set.dryRun ? '<b class="warn">Dry run: nothing is approved.</b> ' : ''}A pull request is approved when:<ul>${approveWords(set.approveRules).map((words) => `<li>${esc(words)}</li>`).join('')}</ul>`;
  const first = set.models[0] ? ` --model ${set.models[0]}` : '';
  $('#loopPlan').innerHTML = set.enabled
    ? `Every <b>${set.intervalMinutes || '?'} min</b> a pass fills the queue; a pool of <b>${set.maxSessions || '?'}</b> works through it, each job once no session is active in its pull request's worktree:<br><code>orca agent launch --agent ${esc(set.agent)}${esc(first)} … /review-pr &lt;pr url&gt; --repo &lt;owner/repo&gt;${set.dryRun ? ' --dry-run' : ''}</code>${set.fixMine && !set.dryRun && set.fixKinds.length ? `<br><code>orca agent launch --agent ${esc(set.agent)}${esc(first)} --worktree &lt;your pr's branch&gt; … /fix-pr &lt;pr url&gt; ${set.fixKinds.map((kind) => `--${kind}`).join(' ')}</code>` : ''}`
    : 'The loop is off. Nothing starts on its own; the Review buttons still work.';
}

// ---- agents ----------------------------------------------------------------

const needsYou = (agent) => agent.state === 'blocked' || agent.state === 'waiting' || !!agent.wait;
/** Dot colour and wording for an agent. */
const stateOf = (item) => (needsYou(item) ? ['attn', 'Needs you'] : item.state === 'working' ? ['working', 'Working'] : ['good', 'Idle']);

/** 1234567 -> "1.2M". */
function short(count) {
  if (count == null) return '–';
  if (count >= 1e9) return `${(count / 1e9).toFixed(1)}B`;
  if (count >= 1e6) return `${(count / 1e6).toFixed(1)}M`;
  if (count >= 1e3) return `${Math.round(count / 1e3)}k`;
  return String(count);
}
const bytes = (count) => (count == null ? '–' : count >= 2 ** 30 ? `${(count / 2 ** 30).toFixed(1)} GB` : `${Math.round(count / 2 ** 20)} MB`);
const percent = (value) => (value == null ? '–' : `${value >= 10 ? Math.round(value) : value.toFixed(1)}%`);
const stat = (value, label, note = '', title = '') => `<div class="stat"${title ? ` title="${esc(title)}"` : ''}><b>${esc(value)}</b><span>${esc(label)}</span>${note ? `<small>${esc(note)}</small>` : ''}</div>`;

/** "claude-opus-5-5" -> "opus-5-5". */
const modelName = (model) => String(model).replace(/^claude-/, '');

function agentRow(agent) {
  const [dot, word] = stateOf(agent);
  const numbers = S.orca.stats?.agents[agent.id];
  const worktree = S.orca.worktrees.find((item) => item.id === agent.worktreeId);
  const doing = agent.state === 'working' && agent.tool ? ` · ${agent.tool}` : '';
  const tokenTitle = numbers?.tokens != null ? `${short(numbers.output)} written by the agent · ${short(numbers.cacheRead)} re-read from cache · context now ${short(numbers.context)}${numbers.model ? ` · ${numbers.model}` : ''}` : 'No token count: this session’s file was not found';
  return `<tr>
    <td class="agent-name"><span class="dot ${dot} ${dot === 'working' ? 'pulse' : ''}"></span><button class="link" data-focus="${esc(agent.id)}" title="Open in Orca">${esc(agent.title)}</button>
      <div class="dim">${esc(worktree?.name || '')} · ${word}${esc(doing)} · ${ago(agent.stateStartedAt)}${numbers?.model ? ` · ${esc(modelName(numbers.model))}` : ''}</div></td>
    <td title="${esc(tokenTitle)}">${short(numbers?.tokens)}</td>
    <td>${bytes(numbers?.memory)}</td>
    <td>${percent(numbers?.cpu)}</td>
  </tr>`;
}

/** Token use today, over the week and on average, with one bar per day. */
/** 12.345 -> "$12.35", 0.004 -> "<$0.01", 1234 -> "$1,234". */
function money(dollars) {
  if (dollars == null) return '–';
  if (dollars > 0 && dollars < 0.01) return '<$0.01';
  return `$${dollars.toLocaleString(undefined, { minimumFractionDigits: dollars >= 1000 ? 0 : 2, maximumFractionDigits: dollars >= 1000 ? 0 : 2 })}`;
}

function usageHtml(usage) {
  if (!usage) return '';
  const most = Math.max(...usage.days.map((day) => day.tokens), 1);
  const name = (day) => new Date(`${day}T12:00:00`).toLocaleDateString(undefined, { weekday: 'short' });
  const bars = usage.days.map((day, index) => `<div class="day${index === usage.days.length - 1 ? ' today' : ''}" title="${esc(`${name(day.day)} ${day.day}: ${short(day.tokens)} tokens, ${short(day.output)} written, ${short(day.cacheRead)} re-read from cache, ${money(day.cost)} at API prices`)}"><i style="height:${Math.max(Math.round((day.tokens / most) * 100), day.tokens ? 4 : 0)}%"></i><small>${esc(name(day.day).slice(0, 2))}</small></div>`).join('');
  const note = 'Claude Code on this machine, in every project, counted by day. Tokens are those sent and written; text re-read from the cache is not counted in them. The price is what the same use would cost at Anthropic’s Claude API list prices, cache reads and writes included; a subscription is not billed per token.';
  const tokens = (count, extra = '') => `${short(count)} tokens${extra}`;
  const month = usage.month || { tokens: 0, cost: 0, days: 0 };
  return `<div class="usage" title="${esc(note)}">
    <div class="usage-numbers">
      ${stat(money(usage.todayCost), 'today', tokens(usage.today))}
      ${stat(money(usage.weekCost), 'last 7 days', tokens(usage.week))}
      ${stat(money(usage.averageCost), 'a day, on average', tokens(usage.average, usage.averagedOver && usage.averagedOver < 7 ? ` · over ${plural(usage.averagedOver, 'day')}` : ''))}
      ${stat(money(month.cost), 'this month', tokens(month.tokens, month.days ? ` · ${money(month.cost / month.days)} a day` : ''))}
    </div>
    <div class="usage-days" aria-hidden="true">${bars}</div>
    ${usage.complete ? '' : '<small class="dim">Still reading older sessions; the numbers will rise.</small>'}
  </div>`;
}

function renderAgents() {
  let html = S.orca.error ? `<div class="error">Orca: ${esc(S.orca.error)}</div>` : '';
  if (!S.orca.at) html += '<div class="empty">Loading agents…</div>';
  else if (!S.orca.agents.length && !S.orca.error) html += '<div class="empty">No agents are open in Orca.</div>';
  else {
    const agents = S.orca.agents;
    const working = agents.filter((agent) => agent.state === 'working' && !needsYou(agent));
    const waiting = agents.filter(needsYou);
    const idle = agents.filter((agent) => agent.state !== 'working' && !needsYou(agent));
    const stats = S.orca.stats;
    html += `<div class="stats">
      ${stat(working.length, 'working', `of ${agents.length} open`)}
      ${stat(waiting.length, 'need you')}
      ${stat(short(stats?.total.tokens), 'tokens', stats ? `${short(stats.total.output)} written` : '', 'Sent and written by every open agent since its session began. Text re-read from the cache is not counted here.')}
      ${stat(bytes(stats?.total.memory), 'memory', stats?.host.memory ? `machine ${percent(stats.host.memoryUsedPercent)} of ${bytes(stats.host.memory)}` : '', 'Memory of the agents’ terminals and everything they started')}
      ${stat(percent(stats?.total.cpu), 'CPU', stats?.host.cores ? `${stats.host.cores} cores · load ${stats.host.load?.toFixed(1)}` : '', '100% is one core fully busy')}
    </div>`;
    html += usageHtml(stats?.usage);
    const table = (list) => `<table class="agents"><thead><tr><th>Agent</th><th>Tokens</th><th>Memory</th><th>CPU</th></tr></thead><tbody>${list.map(agentRow).join('')}</tbody></table>`;
    const active = [...waiting, ...working];
    html += active.length ? table(active) : '<div class="empty">No agent is working.</div>';
    if (idle.length) {
      html += `<details class="idle"${S.open.has('idle') ? ' open' : ''} data-keep="idle"><summary>${plural(idle.length, 'idle agent')}</summary>${table(idle.sort((a, b) => b.stateStartedAt - a.stateStartedAt))}</details>`;
    }
  }
  setHtml($('#agentList'), html);
}

// ---- jira ------------------------------------------------------------------

const JIRA_STATUS = { new: '', indeterminate: 'warn', done: 'good' };
const wfEnded = (run) => ['done', 'cancelled', 'failed'].includes(run.stage);
/**
 * The workflow run that belongs to a ticket: started from it here, or started by
 * hand with the ticket's key or link in the task. A run still going wins over a finished one.
 */
function runOfTicket(key) {
  const mentions = new RegExp(`(^|[^A-Za-z0-9])${key}([^0-9]|$)`);
  const runs = S.workflows.filter((run) => run.ticket?.key === key || mentions.test(`${run.title}\n${run.task}`));
  return runs.find((run) => !wfEnded(run)) || runs[0];
}

function ticketItem(ticket) {
  const key = `jira:${ticket.key}`;
  const run = runOfTicket(ticket.key);
  const urgent = /immediate|highest|high|critical|blocker/i.test(ticket.priority || '');
  return `<div class="item">
    <div class="item-row" data-toggle="${esc(key)}" tabindex="0" role="button" aria-expanded="${S.open.has(key)}">
      <span class="dot ${ticket.statusKind === 'done' ? 'good' : ticket.statusKind === 'indeterminate' ? 'working' : ''}"></span>
      <div class="item-text">
        <div class="item-title">${esc(ticket.title)}</div>
        <div class="item-sub">${esc(ticket.key)} · ${esc(ticket.type)} · updated ${ago(ticket.updatedAt)} ago</div>
        <div class="tags">${tag(JIRA_STATUS[ticket.statusKind] ?? '', ticket.status)}${ticket.priority ? tag(urgent ? 'bad' : '', ticket.priority) : ''}${ticket.parent ? tag('', ticket.parent.key, ticket.parent.title) : ''}${ticket.due ? tag('info', `due ${ticket.due}`) : ''}${run ? tag(run.stage === 'done' ? 'good' : 'info', run.stage === 'done' ? 'workflow finished' : wfEnded(run) ? `workflow ${run.stage}` : 'workflow running') : ''}</div>
      </div>
      <div class="item-acts under">
        <a class="btn" href="${esc(ticket.url)}" target="_blank" rel="noopener">Open</a>
        ${run ? `<button class="btn" data-show-run="${esc(run.id)}">View workflow</button>` : ''}
        ${ticket.statusKind === 'done' || (run && !wfEnded(run)) ? '' : `<button class="btn primary" data-ticket="${esc(ticket.key)}">${run ? 'Start again' : 'Start workflow'}</button>`}
      </div>
    </div>
    ${S.open.has(key) ? `<div class="more"><pre class="ticket-text">${esc(ticket.description || 'No description.')}</pre></div>` : ''}
  </div>`;
}

function renderJira() {
  let html = S.jira.error ? `<div class="error">Jira: ${esc(S.jira.error)}</div>` : '';
  if (!S.jira.at) html += '<div class="empty">Loading tickets…</div>';
  else if (!S.jira.tickets.length && !S.jira.error) html += `<div class="empty">${S.jiraRange === 'week' ? 'No ticket assigned to you changed in the last 7 days.' : 'No open ticket is assigned to you.'}</div>`;
  else html += S.jira.tickets.map(ticketItem).join('');
  if (S.jira.at && !S.jira.error) html += `<p class="dim foot-note">Tickets assigned to you${S.jiraRange === 'week' ? ', updated in the last 7 days' : ', not done'}.</p>`;
  setHtml($('#jiraList'), html);
}

// ---- which agent program (harness) and model does the work -------------------
// One choice per piece of work: every step of a workflow run uses the same two.

const savedRunner = () => {
  try {
    return JSON.parse(localStorage.getItem('deck-runner')) || {};
  } catch {
    return {};
  }
};
const harnessList = () => (S.orca.harnesses?.length ? S.orca.harnesses : [{ id: 'claude', name: 'Claude', default: true, models: [] }]);

/** Suggestions for the model field: the id is what gets typed, the label and note are shown beside it. */
const modelOptions = (harness) => (harness?.models || []).map((model) => `<option value="${esc(model.id)}"${model.label ? ` label="${esc([model.label, model.note].filter(Boolean).join(' · '))}"` : ''}>`).join('');

/** The two fields. `what` says what the choice applies to. */
function runnerFields(what) {
  const saved = savedRunner();
  const list = harnessList();
  const chosen = list.find((item) => item.id === saved.agent) || list.find((item) => item.default) || list[0];
  const model = saved.models?.[chosen.id] || '';
  return `<div class="runner">
    <label>Agent<select name="agent">${list.map((item) => `<option value="${esc(item.id)}"${item.id === chosen.id ? ' selected' : ''}>${esc(item.name)}</option>`).join('')}</select></label>
    <label>Model<input name="model" list="runnerModels" value="${esc(model)}" placeholder="Default (recommended)" autocomplete="off" spellcheck="false"></label>
    <datalist id="runnerModels">${modelOptions(chosen)}</datalist>
    <span class="dim">Used for ${esc(what)}.</span>
  </div>`;
}

/** Reads the choice from a form and remembers it for next time. */
function runnerOf(form) {
  const agent = form.agent.value;
  const model = form.model.value.trim();
  const saved = savedRunner();
  localStorage.setItem('deck-runner', JSON.stringify({ agent, models: { ...saved.models, [agent]: model } }));
  return { agent, model };
}

// ---- the prompt translator ---------------------------------------------------
// Turns the rough task description in the New task form into a clear brief, read against the
// project's CLAUDE.md / AGENTS.md. The user edits the brief or asks for changes, then uses it.

const tr = { open: false, busy: false, error: '', draft: '', changes: [], questions: [], original: null, asked: '' };

function renderTr() {
  const box = $('#wfTr');
  if (!box) return;
  box.hidden = !tr.open;
  $('[data-tr="undo"]').hidden = tr.original === null || tr.open;
  $('[data-tr="go"]').disabled = tr.busy;
  if (!tr.open) return (box.innerHTML = '');
  const list = (title, items, note = '') => (items.length ? `<div class="tr-list"><b>${title}</b>${note ? ` <span class="dim">${note}</span>` : ''}<ul>${items.map((item) => `<li>${esc(item)}</li>`).join('')}</ul></div>` : '');
  const busyLine = `<p class="tr-busy"><i class="spin"></i> ${tr.draft ? `Changing the prompt: ${esc(tr.asked)}` : 'Reading CLAUDE.md / AGENTS.md and the code, then writing the prompt'}. This takes up to a minute.</p>`;
  box.innerHTML = `<div class="tr-head"><b>Suggested prompt</b><span class="dim">Edit it here, or ask for changes below.</span></div>
    ${tr.error ? `<p class="ask-err">${esc(tr.error)}</p>` : ''}
    ${tr.draft ? `<textarea id="wfTrDraft" rows="14" spellcheck="true"${tr.busy ? ' readonly' : ''}>${esc(tr.draft)}</textarea>` : ''}
    ${tr.busy ? busyLine : ''}
    ${tr.draft && !tr.busy ? list('Added or assumed', tr.changes) + list('Open questions', tr.questions, 'Answer them in the prompt, or leave them for the agent to ask.') : ''}
    ${tr.draft ? `<div class="tr-ask"><input id="wfTrChange" placeholder="Ask for changes, e.g. &quot;leave out the admin page&quot; or &quot;it should also work offline&quot;"${tr.busy ? ' disabled' : ''}><button type="button" class="btn" data-tr="change"${tr.busy ? ' disabled' : ''}>Change</button></div>` : ''}
    <div class="foot"><button type="button" class="btn" data-tr="close">Discard</button>${tr.draft ? `<button type="button" class="btn primary" data-tr="use"${tr.busy ? ' disabled' : ''}>Use this prompt</button>` : ''}</div>`;
}

async function translateTask(change = '') {
  const form = $('#wfNew');
  const task = tr.original ?? form.task.value;
  if (!task.trim()) {
    form.task.focus();
    return toast('Describe the task first', true);
  }
  if (tr.draft) tr.draft = $('#wfTrDraft')?.value ?? tr.draft; // keep the user's edits
  Object.assign(tr, { open: true, busy: true, error: '', asked: change });
  renderTr();
  try {
    const answer = await api('/api/translate', { task, draft: tr.draft, change, project: form.project?.value || null, pictures: (shots.get('task') || []).map((shot) => shot.path) });
    Object.assign(tr, { draft: answer.prompt, changes: answer.changes, questions: answer.questions });
  } catch (error) {
    tr.error = error.message;
  }
  tr.busy = false;
  renderTr();
  if (change && !tr.error) $('#wfTrChange')?.focus();
}

function resetTr() {
  Object.assign(tr, { open: false, busy: false, error: '', draft: '', changes: [], questions: [], original: null, asked: '' });
  renderTr();
}

document.addEventListener('click', (event) => {
  const button = event.target.closest?.('[data-tr]');
  if (!button || button.disabled) return;
  const form = $('#wfNew');
  const what = button.dataset.tr;
  if (what === 'go') {
    // A new translation starts from what is in the task box now.
    Object.assign(tr, { draft: '', changes: [], questions: [], original: form.task.value });
    translateTask();
  } else if (what === 'change') {
    const field = $('#wfTrChange');
    if (!field.value.trim()) return field.focus();
    translateTask(field.value.trim());
  } else if (what === 'use') {
    form.task.value = $('#wfTrDraft').value;
    tr.open = false;
    renderTr();
    form.task.focus();
  } else if (what === 'close') {
    const keep = tr.original !== null && form.task.value !== tr.original;
    Object.assign(tr, { open: false, draft: '', changes: [], questions: [], error: '' });
    if (!keep) tr.original = null;
    renderTr();
  } else if (what === 'undo') {
    form.task.value = tr.original;
    resetTr();
    form.task.focus();
  }
});
// Enter in the change box asks for the change instead of starting the run.
document.addEventListener('keydown', (event) => {
  if (event.target.id !== 'wfTrChange' || event.key !== 'Enter' || event.isComposing) return;
  event.preventDefault();
  $('[data-tr="change"]')?.click();
});

// ---- which Orca project a workflow runs in ------------------------------------
// Only the task workflow uses this; pull requests, agents and Jira show everything.

/** True when the user saved settings for this project. */
const isSetUp = (project) => Object.keys(project?.settings || {}).some((key) => key !== 'updatedAt');

/** The project picker. A ticket's project is the one that lists its Jira key, when one does. */
function projectField(ticketKey = '') {
  const list = S.orca.projects || [];
  if (!list.length) return '<p class="error">Orca has no project a workflow can run in: it needs a git repository with a GitHub remote and a main checkout.</p>';
  const saved = localStorage.getItem('deck-project');
  const prefix = ticketKey.split('-')[0];
  const chosen = (prefix && list.find((item) => item.settings?.jiraKeys?.includes(prefix))) || list.find((item) => item.id === saved) || list.find((item) => item.default) || list[0];
  return `<div class="runner"><label>Project<select name="project">${list.map((item) => `<option value="${esc(item.id)}"${item.id === chosen.id ? ' selected' : ''}>${esc(item.name)}${isSetUp(item) ? '' : ' (not set up)'}</option>`).join('')}</select></label>
    <button type="button" class="btn quiet" data-project-edit-chosen title="How to start the app, how to test, how the agents check their work">Project settings</button>
    <span class="dim">The Orca project this run works in: its worktree, branch and pull request. The agents get what its settings say.</span></div>`;
}

/** A project's own defaults for the run options, put into the form when the project is chosen. */
function applyProjectDefaults(form) {
  const project = (S.orca.projects || []).find((item) => item.id === form?.project?.value);
  if (!project || !isSetUp(project)) return;
  if (form.askBeforePr) form.askBeforePr.checked = !!project.settings.askBeforePr;
  if (form.skipManual) form.skipManual.checked = !!project.settings.skipManual;
  if (form.approvePlan) form.approvePlan.checked = !!project.settings.approvePlan;
}
document.addEventListener('change', (event) => {
  if (event.target.name === 'project') applyProjectDefaults(event.target.form);
});

// ---- project settings ----------------------------------------------------------
// What the workflow's agents are told about a project. Empty fields mean the agents work it out.

const CHECK_WORDS = { ui: 'Through the UI, the way a user would', terminal: 'In the terminal, by running the commands', api: 'By calling the API or service' };
const SHOT_WORDS = { both: 'Screenshots in light and dark mode', light: 'Screenshots', none: 'No screenshots' };

function openProjects() {
  const list = S.orca.projects || [];
  dialog.innerHTML = `<div class="pj">
    <h2>Projects</h2>
    <p class="dim">Each Orca project with a GitHub remote can run workflows. Its settings tell every agent of its runs how to start the app, how to test, and how to check the work. A project with no settings still works: the agents work these out from the repository.</p>
    <ul class="pj-list">${list.map((item) => `<li>
      <div><b>${esc(item.name)}</b>${item.default ? ' <span class="tag info">default</span>' : ''}${isSetUp(item) ? '' : ' <span class="tag warn">not set up</span>'}
        <div class="dim pj-sub">${esc(item.remote)}${item.settings?.jiraKeys?.length ? ` · Jira ${esc(item.settings.jiraKeys.join(', '))}` : ''} · ${plural(S.workflows.filter((run) => run.project?.remote === item.remote && !run.parent).length, 'workflow')}</div></div>
      <button type="button" class="btn${isSetUp(item) ? '' : ' primary'}" data-project-edit="${esc(item.remote)}">${isSetUp(item) ? 'Edit' : 'Set up'}</button></li>`).join('') || '<li class="dim">Orca has no project with a GitHub remote and a main checkout.</li>'}</ul>
    ${gitHostsSection()}
    <div class="foot"><button type="button" class="btn" data-close>Close</button></div>
  </div>`;
  if (!dialog.open) dialog.showModal();
}

/**
 * Git hosts: an Orca project whose remote uses an SSH host alias from ~/.ssh/config
 * (git@github-work:acme/shop.git, for a second GitHub account) is matched to its pull requests
 * through the alias's real host. ~/.ssh/config says which one; here you can pick it yourself.
 */
function gitHostsSection() {
  const repos = (S.orca.repos || []).filter((repo) => repo.ssh && repo.host && repo.host !== 'github.com');
  const aliases = [...new Map(repos.map((repo) => [repo.host, repo])).values()];
  if (!aliases.length) return '';
  const chosen = (alias) => (aliases.find((repo) => repo.host === alias)?.via === 'settings' ? aliases.find((repo) => repo.host === alias).remote.split('/')[0] : '');
  const rows = aliases.map((repo) => {
    const pick = chosen(repo.host);
    const names = repos.filter((item) => item.host === repo.host).map((item) => item.name).join(', ');
    const fromSsh = repo.sshHost ? `From ~/.ssh/config: ${repo.sshHost}` : 'From ~/.ssh/config: not found';
    const options = [['', fromSsh], ['github.com', 'github.com'], [repo.host, `${repo.host} (as it is)`]];
    if (pick && !options.some(([value]) => value === pick)) options.push([pick, pick]);
    return `<li><div><b>${esc(repo.host)}</b><div class="dim pj-sub">${esc(names)} · now matched as ${esc(repo.remote.split('/')[0])}</div></div>
      <select name="${esc(repo.host)}">${options.map(([value, words]) => `<option value="${esc(value)}"${value === pick ? ' selected' : ''}>${esc(words)}</option>`).join('')}</select></li>`;
  }).join('');
  return `<form data-form="git-hosts">
    <h3 class="pj-h3">Git hosts</h3>
    <p class="dim">These projects' remotes use an SSH host alias, as with a second GitHub account. Pick the host each alias stands for, so their pull requests find their project.</p>
    <ul class="pj-list pj-hosts">${rows}</ul>
    <div class="foot"><button class="btn primary">Save hosts</button></div>
  </form>`;
}

function openProjectSettings(remote) {
  const project = (S.orca.projects || []).find((item) => item.remote === remote);
  if (!project) return toast('Orca has no such project', true);
  const set = project.settings || {};
  const text = (name, label, hint, placeholder, rows = 3) => `<label for="pj-${name}">${label}</label>${hint ? `<p class="dim pj-hint">${hint}</p>` : ''}<textarea id="pj-${name}" name="${name}" rows="${rows}" placeholder="${esc(placeholder)}">${esc(set[name] || '')}</textarea>`;
  dialog.innerHTML = `<form data-form="project" data-remote="${esc(remote)}">
    <h2>${esc(project.name)}</h2>
    <p class="dim">${esc(remote)}. Every agent of this project's workflows gets these, at every step. Leave a field empty and the agents work it out from the repository.</p>
    <label class="check"><input type="checkbox" name="default"${set.default ? ' checked' : ''}> The default project for new tasks</label>
    ${text('about', 'About the project', 'What it is, how it is organised, rules for working in it that AGENTS.md / CLAUDE.md does not already say.', 'A desktop app (Electron + Python backend). Backend code is in backend/, the UI in app/.', 4)}
    ${text('run', 'How to start the app for testing', 'The command, and which profile or data folder to use.', 'make dev PROFILE=beta. Use the beta dev profile, never the everyday one.')}
    ${text('tests', 'Tests', 'How to run the tests for a change, and what never to run locally.', 'Run only the tests for what changed (pytest path/to/test.py). Never the full suite: no full make check.')}
    <div class="runner">
      <label>How agents check their work<select name="check">${Object.entries(CHECK_WORDS).map(([key, words]) => `<option value="${key}"${(set.check || 'ui') === key ? ' selected' : ''}>${words}</option>`).join('')}</select></label>
      <label>Pictures in the pull request<select name="screenshots">${Object.entries(SHOT_WORDS).map(([key, words]) => `<option value="${key}"${(set.screenshots || 'light') === key ? ' selected' : ''}>${words}</option>`).join('')}</select></label>
    </div>
    ${text('browser', 'Browser', 'Which browser the agents may drive, and how.', 'Open a new window with its own temporary profile; never touch my windows.', 2)}
    ${text('skills', 'Skills and tools', 'Skills, scripts or tools the agents should use in this project.', 'For a change to the checkout, use the checkout-e2e skill.', 2)}
    ${text('review', 'What the bug hunter looks at', 'Things a review of this project must check.', 'Event-loop stalls, migrations, both light and dark mode.', 2)}
    <div class="runner">
      <label>Branch prefix<input name="branchPrefix" value="${esc(set.branchPrefix || '')}" placeholder="naim/" autocomplete="off"></label>
      <label>Jira project keys<input name="jiraKeys" value="${esc((set.jiraKeys || []).join(', '))}" placeholder="SHOP, WEB" autocomplete="off"></label>
      <span class="dim">A ticket whose key starts with one of these starts in this project.</span>
    </div>
    <label class="check"><input type="checkbox" name="askBeforePr"${set.askBeforePr ? ' checked' : ''}> New tasks ask before the pull request is created</label>
    <label class="check"><input type="checkbox" name="skipManual"${set.skipManual ? ' checked' : ''}> New tasks skip manual testing</label>
    <label class="check"><input type="checkbox" name="approvePlan"${set.approvePlan ? ' checked' : ''}> New tasks show me the plan before anything is built</label>
    ${pipelineSettings(set)}
    ${text('sensitivePaths', 'Sensitive paths', 'A change that touches one of these is high risk and should get two approvals. One per line: <code>src/auth/</code> for a folder, <code>**/*.sql</code> for a pattern. CI workflows, authentication, billing and migrations always count.', 'src/payments/\ninfra/**', 2)}
    <div class="foot"><button type="button" class="btn" data-projects>Back</button><button class="btn primary">Save</button></div>
  </form>`;
  if (!dialog.open) dialog.showModal();
}

/** What a project settings form holds, as project.save takes it. */
function projectSettingsOf(form) {
  const settings = {};
  for (const name of ['about', 'run', 'tests', 'browser', 'skills', 'review', 'sensitivePaths', 'branchPrefix', 'jiraKeys', 'check', 'screenshots']) settings[name] = form[name].value;
  for (const name of ['default', 'askBeforePr', 'skipManual', 'approvePlan']) settings[name] = form[name].checked;
  return { ...settings, ...pipelineSettingsOf(form) };
}

document.addEventListener('click', (event) => {
  const button = event.target.closest('[data-projects], [data-project-edit], [data-project-edit-chosen]');
  if (!button) return;
  if (button.dataset.projectEdit) return openProjectSettings(button.dataset.projectEdit);
  if (button.hasAttribute('data-project-edit-chosen')) {
    const id = button.closest('form')?.project?.value;
    const project = (S.orca.projects || []).find((item) => item.id === id);
    return project && openProjectSettings(project.remote);
  }
  openProjects();
});

/** Reads the chosen project from a form and remembers it for next time. */
function projectOf(form) {
  const id = form.project?.value || null;
  if (id) localStorage.setItem('deck-project', id);
  return id;
}

/** Fills the placeholders that are still empty (the list of harnesses arrives after the page). */
function drawRunners() {
  if (S.orca.projects) for (const place of document.querySelectorAll('[data-project]:empty')) place.innerHTML = projectField();
  if (!S.orca.harnesses?.length) return;
  for (const place of document.querySelectorAll('[data-runner]:empty')) place.innerHTML = runnerFields(place.dataset.runner);
}

// Another harness has other models: swap the suggestions and the remembered model.
document.addEventListener('change', (event) => {
  if (event.target.name !== 'agent' || !event.target.closest('.runner')) return;
  const box = event.target.closest('.runner');
  const harness = harnessList().find((item) => item.id === event.target.value);
  box.querySelector('datalist').innerHTML = modelOptions(harness);
  box.querySelector('[name=model]').value = savedRunner().models?.[event.target.value] || '';
});

function openTicketWorkflow(ticket) {
  dialog.innerHTML = `<form data-form="ticket" data-key="${esc(ticket.key)}">
    <h2>Start a workflow for ${esc(ticket.key)}?</h2>
    <p>${esc(ticket.title)}</p>
    <div class="plan">A new run of its own, with its own worktree, branch and agents. The ticket's title and description are the task; the first agent asks you questions before anything is built.</div>
    ${projectField(ticket.key)}
    ${runnerFields('every step of this run')}
    <label class="check"><input type="checkbox" name="askBeforePr" checked> Ask me before the pull request is created</label>
    <label class="check"><input type="checkbox" name="skipManual"> Skip manual testing: open the pull request after the agent's own test</label>
    <label class="check"><input type="checkbox" name="approvePlan"> Show me the plan before anything is built</label>
    <label class="check"><input type="checkbox" name="skipPermissions"> Let the agents run tools without asking me each time</label>
    <div class="runner"><label>Priority<select name="priority"><option value="">From the task</option><option value="incident">Incident: goes first</option><option value="bug">Bug</option><option value="feature">Feature</option><option value="chore">Chore</option></select></label><label>Autonomy for this run<select name="autonomyLevel"><option value="">The project's</option><option value="1">1. Assisted</option><option value="2">2. Routine</option><option value="3">3. Ordinary code</option><option value="4">4. Proof</option><option value="5">5. Hands-off</option></select></label></div>
    <div class="foot"><button type="button" class="btn" data-close>Cancel</button><button class="btn primary">Start</button></div>
  </form>`;
  dialog.showModal();
  applyProjectDefaults(dialog.querySelector('form'));
}


// ---- run records ---------------------------------------------------------------
// Each run keeps a folder of files on disk: a markdown file per step, the bug hunt rounds, and each
// agent's transcript. Shown here like a drawer: files on the left by group, the chosen one on the right.

const REC_GROUPS = [
  ['Run', (path) => !path.startsWith('round-') && !path.startsWith('sessions/')],
  ['Bug hunt', (path) => path.startsWith('round-')],
  ['Agents', (path) => path.startsWith('sessions/')],
];

/** A file's name in the list: "03 Build", "Round 2 · review", "Builder · transcript". */
function recLabel(path) {
  if (path === 'README.md') return 'Summary';
  if (path === 'run.json') return 'run.json (raw)';
  if (path === 'history.md') return 'History';
  if (path === 'round-reconsider.md') return 'Reconsider';
  let match;
  if ((match = path.match(/^(\d+)-(.+)\.md$/))) return `${match[1]} ${match[2].replace(/-/g, ' ').replace(/^./, (c) => c.toUpperCase()).replace('Selftest', 'Self-test').replace('Pr', 'Pull request')}`;
  if ((match = path.match(/^round-(\d+)\/(\w+)\.md$/))) return `Round ${match[1]} · ${match[2] === 'review' ? 'findings' : 'fixes'}`;
  if ((match = path.match(/^sessions\/([\w]+?)(?:-(\d+))?\.(md|jsonl)$/))) {
    const who = { orchestrator: 'Orchestrator', understand: 'First agent', builder: 'Builder', reviewer: 'Bug hunter', fixer: 'Fixer', finisher: 'Finisher', prfixer: 'PR fixer' }[match[1]] || match[1];
    return `${who}${match[2] ? ` ${match[2]}` : ''} · ${match[3] === 'md' ? 'summary' : 'transcript'}`;
  }
  return path;
}

/** The result on a file's first line as a coloured word. */
function recChip(first) {
  const word = String(first || '').replace(/^(STATUS|VERDICT|RESULT):\s*/, '');
  if (!word || word === first) return '';
  const tone = /^(PASS|DONE|MERGED|UNDERSTOOD|BUILT|TESTED|PASSED|OPENED|FIXED|READY|APPROVED|DECIDED)$/.test(word) ? 'good' : /CHANGES|FAILED|CLOSED|CANCELLED/.test(word) ? 'bad' : /WAITING/.test(word) ? 'warn' : /IN PROGRESS|RUNNING/.test(word) ? 'info' : '';
  return `<span class="tag ${tone}">${esc(word.toLowerCase())}</span>`;
}

async function openRecord(id, path = 'README.md') {
  const [files, file] = await Promise.all([act('record.files', { id }), act('record.read', { id, path })]);
  if (!files || !file) return;
  const run = S.workflows.find((item) => item.id === id);
  const title = run?.title || recTitles.get(id) || id;
  const groups = REC_GROUPS.map(([name, test]) => [name, files.filter((item) => test(item.path))]).filter(([, items]) => items.length);
  const body = path.endsWith('.json') ? `<pre class="rec-raw"><code>${esc(file.text)}</code></pre>` : renderMarkdown(path.endsWith('.md') ? file.text.replace(/^(STATUS|VERDICT|RESULT):.*\n+/, '') : file.text);
  dialog.className = 'wide record';
  dialog.innerHTML = `<div class="rec" data-rec="${esc(id)}">
    <h2>${esc(title)} <span class="dim">record</span></h2>
    <div class="rec-body">
      <nav class="rec-nav">${groups.map(([name, items]) => `<div class="rec-group">${esc(name)}</div>${items.map((item) => `<button type="button" class="rec-file${item.path === path ? ' on' : ''}" data-rec-file="${esc(item.path)}"><span>${esc(recLabel(item.path))}</span>${recChip(item.first)}</button>`).join('')}`).join('')}</nav>
      <article class="md rec-view">${path.endsWith('.jsonl') ? `<p class="dim">The agent's transcript, without tool output (${file.size < 2 ** 20 ? `${Math.max(1, Math.round(file.size / 1024))} KB` : bytes(file.size)} on disk).</p>` : ''}${body}</article>
    </div>
    <div class="foot"><span class="dim">Kept in the data folder under runs/${esc(id)}/</span><button type="button" class="btn" data-records>All records</button><button type="button" class="btn" data-close>Close</button></div>
  </div>`;
  if (!dialog.open) dialog.showModal();
  dialog.querySelector('.rec-view').scrollTop = 0;
}

const recTitles = new Map();
async function openRecords() {
  const list = await act('record.list', {});
  if (!list) return;
  for (const item of list) recTitles.set(item.id, item.title);
  const listed = new Set(S.workflows.map((run) => run.id));
  const word = (item) => (item.merged ? ['good', 'merged'] : { done: ['good', 'done'], cancelled: ['', 'cancelled'], failed: ['bad', 'failed'] }[item.stage] || ['info', 'running']);
  dialog.className = 'wide';
  dialog.innerHTML = `<div class="recs">
    <h2>Records</h2>
    <p class="dim">Every run keeps a record: a file per step, the bug hunt rounds and each agent's transcript. Removing a run from the list keeps its record.</p>
    <ul class="recs-list">${list.map((item) => `<li><button type="button" class="recs-row" data-record="${esc(item.id)}">
      <span class="recs-title">${esc(item.title || item.id)}${item.parent ? ' <span class="dim">(piece)</span>' : ''}</span>
      <span class="tag ${word(item)[0]}">${word(item)[1]}</span>${item.project ? `<span class="tag">${esc(item.project)}</span>` : ''}${listed.has(item.id) ? '' : '<span class="tag" title="Removed from the list; the record is kept">removed</span>'}
      <span class="dim">${esc(when(item.createdAt))}</span></button></li>`).join('') || '<li class="dim">No records yet.</li>'}</ul>
    <div class="foot"><button type="button" class="btn" data-close>Close</button></div>
  </div>`;
  if (!dialog.open) dialog.showModal();
}

document.addEventListener('click', (event) => {
  const button = event.target.closest('[data-record], [data-records], [data-rec-file]');
  if (!button) return;
  event.stopPropagation();
  if (button.dataset.record) return openRecord(button.dataset.record);
  if (button.dataset.recFile) return openRecord(button.closest('[data-rec]').dataset.rec, button.dataset.recFile);
  return openRecords();
}, true);

// ---- delivery pipeline (report only) -----------------------------------------
// When a run's pull request is ready for review, the classifier picks the lane it would take if merging
// were automatic (lib/delivery.mjs). People still merge; this shows what the pipeline would do and why.

const LANE_WORDS = {
  auto: ['good', 'Would merge by itself', 'An ordinary change that can be reversed, and every check passed.'],
  proof: ['good', 'Would merge with proof', 'A sensitive change whose proof passed.'],
  person: ['warn', 'Needs a person', 'The settings ask for a person, or something could not be checked.'],
  back: ['bad', 'Back to the builder', 'A check failed.'],
  waiting: ['info', 'Waiting for checks', 'The required checks are still running.'],
};
/** A lane in words, for a run whose pipeline is on: "Merge by itself". */
const laneName = (lane) => (LANE_WORDS[lane]?.[1] || String(lane)).replace(/^Would /, '').replace(/^./, (c) => c.toUpperCase());
const CHECK_MARK = { pass: ['good', '✓'], fail: ['bad', '✗'], pending: ['info', '…'], unavailable: ['warn', '?'], 'not set up': ['', '–'] };
const LANE_TYPES = { docs: 'Docs', tests: 'Tests', code: 'Ordinary code', depUpdate: 'Dependency update', newDep: 'New dependency', database: 'Database change', ci: 'CI change', deploy: 'Deployment files', infra: 'Infrastructure', contract: 'Domain contract', access: 'Access control', sensitive: 'Your sensitive paths', agentRules: 'Agent instructions' };
const LEVEL_WORDS = { 1: 'Assisted: nothing merges without a person', 2: 'Routine: docs, tests and small dependency updates', 3: "Ordinary code: anything that isn't sensitive", 4: 'Proof (recommended): sensitive changes too, once proven', 5: 'Hands-off: everything, with proof' };

/** The classifier's lane for a run, its checks and reasons; '' when the run was not classified. */
function laneBox(run) {
  const d = run.delivery;
  const r = d?.result;
  if (!r) return '';
  const [tone, word, about] = LANE_WORDS[r.lane] || ['', r.lane, ''];
  const checks = r.checks.map((check) => {
    const [ctone, mark] = CHECK_MARK[check.status] || ['', '·'];
    return `<li class="dl-check"><span class="dl-mark ${ctone}">${mark}</span><b>${esc(check.name)}</b> <span class="dim">${esc(check.detail)}</span></li>`;
  }).join('');
  const proof = r.proof?.length ? `<p class="dl-sub">Proof</p><ul class="dl-checks">${r.proof.map((item) => `<li class="dl-check"><span class="dl-mark ${item.passed ? 'good' : 'warn'}">${item.passed ? '✓' : '?'}</span><b>${esc(LANE_TYPES[item.type] || item.type)}</b> <span class="dim">${esc(item.needs)}${item.passed ? '' : `: ${esc(item.missing)}`}</span></li>`).join('')}</ul>` : '';
  const types = (r.types || []).map((item) => `<span class="tag" title="${esc(`${item.files} file${item.files === 1 ? '' : 's'}; ${item.decision}`)}">${esc(LANE_TYPES[item.type] || item.type)}</span>`).join('');
  const after = run.stage === 'done' && run.pr?.state === 'MERGED';
  const verdict = d.escape ? `<p class="error">Marked as an escape${d.escape.note ? `: ${esc(d.escape.note.replace(/[.\s]+$/, ''))}` : ''}. Turn it into a test or a rule, and a task to fix the cause.</p>`
    : d.spotCheck && !d.spotChecked ? `<p class="dl-spot">Spot check: one in twenty changes rated safe is looked at by a person. Was this one fine?</p>` : '';
  const revertable = after && run.options?.pipeline && !run.release?.revert && run.stage !== 'release';
  const buttons = after && !d.escape ? `<div class="foot">${d.spotCheck && !d.spotChecked ? `<button class="btn" data-dl="spot" data-id="${esc(run.id)}">Looked at it, fine</button>` : ''}<button class="btn" data-dl="escape" data-id="${esc(run.id)}" title="A bad change that merged without anyone noticing">Mark as escape</button>${revertable ? `<button class="btn danger" data-dl="revert" data-id="${esc(run.id)}">Revert it</button>` : ''}</div>` : '';
  const merged = d.merge ? `<p class="${d.merge.outcome === 'failed' ? 'error' : 'dim'}">${d.merge.outcome === 'failed' ? `Could not go to the merge queue: ${esc(d.merge.error || '')}` : `Sent to the merge queue ${ago(d.merge.at)} ago (${esc(d.merge.method)}, commit ${esc(String(d.merge.commit).slice(0, 9))})`}</p>` : '';
  const handed = d.handoff ? `<p class="dim">Handed to ${esc(d.handoff.owner)} ${ago(d.handoff.at)} ago${d.handoff.backupAt ? `; the backup owner was asked ${ago(d.handoff.backupAt)} ago` : ''}.</p>` : '';
  const gated = d.gateNote && !d.merge ? `<p class="dim">Not merged by itself yet: ${esc(d.gateNote)}.</p>` : '';
  return `<details class="dl-box dl-${esc(r.lane)}"${after ? '' : ' open'}>
    <summary><span class="tag ${tone}">${esc(word)}</span> <span class="dim">Pipeline${run.options?.pipeline ? '' : ', report only'}${r.commit ? ` · ${esc(r.commit.slice(0, 9))}` : ''} · rules ${esc(r.ruleVersion)} · level ${esc(r.level)}</span></summary>
    <p class="dim">${esc(about)} ${run.options?.pipeline ? '' : 'Nothing merges by itself yet: this is what the pipeline would do.'}</p>${merged}${handed}${gated}
    ${r.lane === 'auto' ? '' : `<ul class="dl-reasons">${r.reasons.map((reason) => `<li>${esc(reason)}</li>`).join('')}</ul>`}
    ${types ? `<div class="tags">${types}</div>` : ''}
    <ul class="dl-checks">${checks}</ul>${proof}
    ${r.reported?.length ? `<p class="dim">Rules tried in report-only mode: ${esc(r.reported.join('; '))}</p>` : ''}
    <p class="dim">Deciding rule: ${esc(r.deciding)}. To undo after a merge: ${esc(r.undo)}.</p>
    ${verdict}${buttons}
  </details>`;
}

const pct = (share) => (share == null ? '–' : `${Math.round(share * 100)}%`);

function measureRows(m) {
  return `<div class="dl-measures">
    <div><b>${pct(m.automaticShare)}</b><span>merged without a person would have been possible (${m.automatic} of ${m.merged} merged)</span></div>
    <div><b>${m.escapesPer100 == null ? '–' : m.escapesPer100.toFixed(1)}</b><span>escapes per 100 of those (${m.escapes}); the target is under 2</span></div>
    <div><b>${m.safe} / ${m.phaseGoal}</b><span>changes rated safe to merge${m.misses ? `, <b class="dl-bad">${m.misses} later found bad</b>` : ', none found bad'}; ${m.phaseGoal} with no serious miss lets automatic merging start</span></div>
    <div><b>${m.medianWaitMs == null ? '–' : dur(m.medianWaitMs)}</b><span>from ready for review to merged (median)</span></div>
  </div>
  <p class="dim">Lanes so far: ${Object.entries(m.lanes).map(([lane, count]) => `${esc(LANE_WORDS[lane]?.[1] || lane)} ${count}`).join(' · ')}</p>`;
}

async function openPipeline() {
  const st = await act('delivery.status', {});
  if (!st) return;
  const tightened = Object.entries(st.tightened || {}).flatMap(([remote, types]) => Object.keys(types).map((type) => ({ remote, type })));
  dialog.className = 'wide';
  dialog.innerHTML = `<div class="dl-page">
    <h2>Delivery pipeline ${st.gates.some((item) => item.autoMerge) ? '<span class="tag good">merging by itself</span>' : st.gates.some((item) => item.enabled) ? '<span class="tag info">on, people merge</span>' : '<span class="tag info">report only</span>'}</h2>
    <p class="dim">When a task's pull request is ready for review, a classifier runs its own checks on the exact commit and picks its lane: merge by itself, merge with proof, a person, or back to the builder. Projects with the whole pipeline on also get acceptance criteria, hidden acceptance tests, scheduling, limits, hand-off to owners, release and watch. Merging by itself is earned: 300 changes rated safe with no serious miss first.</p>
    <div class="dl-stop ${st.stopped ? 'on' : ''}">
      <div><b>${st.stopped ? 'All automatic merging and approving is stopped.' : 'Automatic approving is allowed.'}</b>
      <p class="dim">${st.stopped ? 'The review loop approves nothing, and every change is rated as needing a person.' : 'Stop it to halt the review loop’s automatic approvals at once and rate every change as needing a person.'}</p></div>
      <button class="btn ${st.stopped ? 'primary' : 'danger'}" data-dl="stop" data-stopped="${st.stopped ? '' : '1'}">${st.stopped ? 'Resume' : 'Stop all merging'}</button>
    </div>
    ${st.pending.length ? `<h3>Waiting for a second admin</h3><ul class="dl-list">${st.pending.map((item) => `<li><b>${esc(item.scope === 'org' ? 'Organisation' : item.scope)}</b>: looser settings proposed by ${esc(item.by)} ${ago(item.at)} ago <span class="dim">(level ${esc(item.settings.autonomyLevel || '–')}${item.settings.pipeline?.autoMerge ? ', merges by itself' : ''})</span>
      <form class="dl-approve" data-dl-form="approve" data-id="${esc(item.id)}"><input name="approver" placeholder="Second admin's name" required><button class="btn primary">Approve</button><button type="button" class="btn" data-dl="reject" data-id="${esc(item.id)}">Reject</button></form></li>`).join('')}</ul><p class="dim">A local dashboard can't check who is at the keyboard; the name is recorded with the change.</p>` : ''}
    <h3>Measures</h3>
    ${measureRows(st.overall)}
    <p class="dim">Cost per merged change: ${st.cost.perMerged == null ? '–' : `about $${st.cost.perMerged.toFixed(2)}`} (${st.cost.merged} merged) · tasks queued because another task edited the same files: ${st.collisions}</p>
    ${st.gates.length ? `<h3>Projects</h3><ul class="dl-list">${st.gates.map((item) => `<li><b>${esc(item.remote)}</b> ${item.enabled ? '<span class="tag good">pipeline on</span>' : '<span class="tag">report only</span>'}${item.autoMerge ? ' <span class="tag info">merges by itself</span>' : ''}<br><span class="dim">Merge by itself: ${item.auto.open ? 'allowed' : esc(item.auto.why)}. With proof: ${item.proof.open ? 'allowed' : esc(item.proof.why)}. This month about $${item.month.toFixed(2)}${item.monthLimit ? ` of $${item.monthLimit}` : ''}.</span></li>`).join('')}</ul>` : ''}
    ${st.queued.length || st.held.length || st.merging.length || st.releases.length ? `<h3>In the pipeline</h3><ul class="dl-list">
      ${st.queued.map((item) => `<li><span class="tag">queued</span> <a href="#" data-dl="show" data-id="${esc(item.id)}">${esc(item.title)}</a> <span class="dim">${esc(item.priority || '')} · ${esc(item.reason || '')}</span></li>`).join('')}
      ${st.held.map((item) => `<li><span class="tag warn">stopped</span> <a href="#" data-dl="show" data-id="${esc(item.id)}">${esc(item.title)}</a> <span class="dim">${esc(item.why)}</span></li>`).join('')}
      ${st.merging.map((item) => `<li><span class="tag ${item.outcome === 'failed' ? 'bad' : 'info'}">merge queue</span> <a href="#" data-dl="show" data-id="${esc(item.id)}">${esc(item.title)}</a> <span class="dim">${esc(item.outcome)}${item.error ? `: ${esc(item.error)}` : ''}</span></li>`).join('')}
      ${st.releases.map((item) => `<li><span class="tag ${item.state === 'released' ? 'good' : ['regressed', 'failed'].includes(item.state) ? 'bad' : 'info'}">${esc(item.state)}</span> <a href="#" data-dl="show" data-id="${esc(item.id)}">${esc(item.title)}</a>${item.revert ? ` <a class="dim" href="${esc(item.revert.pr)}" target="_blank" rel="noopener">revert ↗</a>` : ''}</li>`).join('')}
    </ul>` : ''}
    ${st.projects.length > 1 ? st.projects.map((item) => `<details><summary>${esc(item.remote)}</summary>${measureRows(item.measures)}</details>`).join('') : ''}
    ${st.spotChecks.length ? `<h3>Spot checks waiting</h3><ul class="dl-list">${st.spotChecks.map((item) => `<li><a href="#" data-dl="show" data-id="${esc(item.id)}">${esc(item.title)}</a>${item.pr ? ` <a href="${esc(item.pr)}" target="_blank" rel="noopener" class="dim">pull request ↗</a>` : ''}</li>`).join('')}</ul>` : ''}
    <h3>Escapes</h3>
    ${st.escapes.length ? `<ul class="dl-list">${st.escapes.map((item) => `<li><b>${esc(item.title)}</b> <span class="dim">${esc(when(item.at))}, rated “${esc((LANE_WORDS[item.lane]?.[1] || item.lane).toLowerCase())}”</span>${item.note ? `<br>${esc(item.note)}` : ''}</li>`).join('')}</ul>` : '<p class="dim">None marked. Mark a merged change as an escape from its run when it turns out bad.</p>'}
    ${tightened.length ? `<h3>Made stricter after escapes</h3><ul class="dl-list">${tightened.map((item) => `<li>${esc(LANE_TYPES[item.type] || item.type)} in ${esc(item.remote)} <button class="btn" data-dl="untighten" data-remote="${esc(item.remote)}" data-type="${esc(item.type)}">Move back</button></li>`).join('')}</ul>` : ''}
    ${st.log.length ? `<details><summary>Pipeline log</summary><ul class="dl-list">${st.log.map((entry) => `<li><span class="dim">${esc(when(entry.at))}</span> ${esc(entry.text)}</li>`).join('')}</ul></details>` : ''}
    <h3>Work board</h3>
    ${st.board.length ? `<ul class="dl-list dl-board">${st.board.map((note) => `<li><span class="tag ${note.type === 'finding' ? 'warn' : note.type === 'blocked' ? 'bad' : 'info'}">${esc({ claim: 'Claim', contract: 'Contract change', finding: 'Finding', blocked: 'Blocked', handoff: 'Hand-off' }[note.type])}</span>${note.domain ? ` <span class="tag">${esc(note.domain)}</span>` : ''} ${esc(note.content)} <span class="dim">${esc(note.author)}, ${ago(note.at)} ago${note.expires && !note.confirmed ? `, expires in ${dur(Math.max(0, note.expires - Date.now()))}` : ''}</span>${note.type === 'finding' && !note.confirmed ? ` <button class="btn" data-dl="confirm" data-note="${esc(note.id)}">Confirm</button>` : ''} <button class="btn" data-dl="closeNote" data-note="${esc(note.id)}">Close</button></li>`).join('')}</ul>` : '<p class="dim">No notes. Tasks claim their files here, and post findings, contract changes, hand-offs and what blocks them. Notes are information only.</p>'}
    <h3>Organisation settings</h3>
    <form class="dl-org" data-dl-form="org">
      <p class="dim">The default for every project. A project or a run may be stricter; looser only if allowed below.</p>
      <label>Level<select name="autonomyLevel"><option value="">None (each project's own)</option>${Object.entries(LEVEL_WORDS).map(([key, words]) => `<option value="${key}"${Number(key) === Number(st.org.autonomyLevel) ? ' selected' : ''}>${key}. ${esc(words)}</option>`).join('')}</select></label>
      <label>Rules for every project<textarea name="rules" rows="2" placeholder="lane person: **/migrations/** # owner=platform, reason=data, review=2027-06-01">${esc(st.org.rules || '')}</textarea></label>
      <label class="check"><input type="checkbox" name="allowLooser"${st.org.allowLooser ? ' checked' : ''}> Projects and runs may be looser than this</label>
      <div class="foot"><button class="btn primary">Save organisation settings</button></div>
    </form>
    <p class="dim">The autonomy level, per-type lanes, rules and the whole pipeline are set per project in Projects.</p>
    <div class="foot"><button type="button" class="btn" data-projects>Projects</button><button type="button" class="btn" data-close>Close</button></div>
  </div>`;
  if (!dialog.open) dialog.showModal();
}

/** The project settings' pipeline part: level, a lane per type of change, rules, and a preview on past changes. */
function pipelineSettings(set) {
  const level = set.autonomyLevel || 4;
  const over = set.laneOverrides || {};
  return `<fieldset class="dl-settings"><legend>Delivery pipeline</legend>
    <p class="dim pj-hint">What may merge without a person. Every pull request is rated by these settings; nothing merges by itself until "Merge by itself" is on below and the project's record allows it.</p>
    <label>Autonomy level<select name="autonomyLevel">${Object.entries(LEVEL_WORDS).map(([key, words]) => `<option value="${key}"${Number(key) === level ? ' selected' : ''}>${key}. ${esc(words)}</option>`).join('')}</select></label>
    <details><summary>A lane per type of change</summary>
      <div class="dl-types">${Object.entries(LANE_TYPES).map(([type, words]) => `<label>${esc(words)}<select name="lane-${type}"><option value="">From the level</option>${['auto', 'proof', 'person'].map((lane) => `<option value="${lane}"${over[type] === lane ? ' selected' : ''}>${{ auto: 'Merges by itself', proof: 'Needs proof', person: 'A person approves' }[lane]}</option>`).join('')}</select></label>`).join('')}</div>
      <p class="dim">Changes to <code>.quarterdeck/</code> (the pipeline's own rules) always go to a person.</p>
    </details>
    <label for="pj-rules">Rules</label>
    <p class="dim pj-hint">One per line. <code>lane person: src/payments/**</code> or <code>lane proof: api/**</code> picks a stricter lane, <code>limit 300: src/legacy/</code> caps the size, <code>judgement: …</code> tells the bug hunter what to check, <code>guidance: …</code> tells the builder. Put <code>report</code> in front to try a rule without applying it. After <code>#</code>: <code>owner=…, reason=…, review=2027-06-01</code>. The repository's <code>.quarterdeck/rules</code> on the main branch is read too.</p>
    <textarea id="pj-rules" name="rules" rows="4" placeholder="lane person: src/payments/** # owner=payments, reason=money moves, review=2027-06-01">${esc(set.rules || '')}</textarea>
    <div class="dl-preview-row"><button type="button" class="btn" data-dl="preview">Show the effect on past changes</button><span class="dl-preview dim"></span></div>
    ${pipelineFields(set.pipeline || {})}
  </fieldset>`;
}

/** The whole pipeline: on or off, what it may do outside the dashboard, owners, domains, commands and limits. */
function pipelineFields(p) {
  const input = (name, label, hint, placeholder = '', type = 'text') => `<label>${label}<input name="pl-${name}" type="${type}" value="${esc(p[name] ?? '')}" placeholder="${esc(placeholder)}" autocomplete="off">${hint ? `<span class="dim">${hint}</span>` : ''}</label>`;
  const check = (name, words) => `<label class="check"><input type="checkbox" name="pl-${name}"${p[name] ? ' checked' : ''}> ${words}</label>`;
  return `<details class="dl-full"${p.enabled ? ' open' : ''}><summary>The whole pipeline${p.enabled ? ' <span class="tag good">on</span>' : ''}</summary>
    ${check('enabled', 'Turn on the pipeline for new tasks: acceptance criteria, a person approves specs for new behaviour, hidden acceptance tests, scheduling, limits and the work board')}
    ${check('autoMerge', 'Merge by itself: changes rated safe go to the merge queue once the record allows (looser: a second admin approves)')}
    ${check('notifyOwners', 'Hand changes that need a person to their owner: a one-page summary on the pull request and a review request')}
    ${check('skipGates', "Skip the phase gates (merge by itself before 300 changes are rated safe; looser: a second admin approves)")}
    <div class="dl-grid">
      ${input('owner', 'Owner', 'GitHub login asked when a change needs a person', 'alice')}
      ${input('backupOwner', 'Backup owner', `asked after ${4} working hours`, 'bob')}
      <label>Merge method<select name="pl-mergeMethod">${['squash', 'merge', 'rebase'].map((key) => `<option${(p.mergeMethod || 'squash') === key ? ' selected' : ''}>${key}</option>`).join('')}</select></label>
      <label>Bug hunter's model<select name="pl-reviewerModel"><option value="">Same as the builder</option>${['sonnet', 'opus', 'haiku', 'fable'].map((key) => `<option${p.reviewerModel === key ? ' selected' : ''}>${key}</option>`).join('')}</select></label>
    </div>
    <label for="pl-domains">Domains</label>
    <p class="dim pj-hint">One per line: <code>checkout: src/checkout/**, test/checkout/** # owner=alice, backup=bob</code>. A change should stay inside one; its owner is asked first.</p>
    <textarea id="pl-domains" name="pl-domains" rows="2" placeholder="checkout: src/checkout/** # owner=alice, backup=bob">${esc(p.domains || '')}</textarea>
    <div class="dl-grid">
      ${input('testCommand', 'Acceptance test command', '<code>{files}</code> is replaced by the hidden test files', 'npx vitest run {files}')}
      ${input('coverageCommand', 'Coverage command', 'prints the % of changed lines covered; gets ORCA_CHANGED_FILES', 'npm run coverage:changed')}
      ${input('mutationCommand', 'Mutation test command', 'exit 0 when breaking a changed line makes a test fail', 'npx stryker run --incremental')}
      ${input('releaseCommand', 'Release to a small group', 'gets ORCA_COMMIT; empty: merged means done', './deploy.sh canary $ORCA_COMMIT')}
      ${input('promoteCommand', 'Release to everyone', 'after the healthy period', './deploy.sh all $ORCA_COMMIT')}
      ${input('watchCommand', 'Watch command', 'prints {"errors":0,"crashes":0,"latency":120}; exit 2 means regression', './health.sh $ORCA_COMMIT')}
      ${input('healthyDays', 'Healthy period, days', '', '3', 'number')}
      ${input('regression', 'Regression threshold', 'a rise of this share is a clear regression', '0.2', 'number')}
      ${input('maxParallel', 'Tasks at once in this project', '', 'no limit', 'number')}
      ${input('maxPerDomain', 'Tasks at once per domain', '', 'no limit', 'number')}
      ${input('costLimitTask', 'Cost limit per task, $', 'a task over it stops and waits for you', 'none', 'number')}
      ${input('costLimitMonth', 'Cost limit per month, $', 'no new build starts once reached', 'none', 'number')}
    </div>
  </details>`;
}

/** The pipeline fields of a project settings form, as project.save takes them. */
function pipelineSettingsOf(form) {
  const laneOverrides = {};
  for (const type of Object.keys(LANE_TYPES)) if (form[`lane-${type}`]?.value) laneOverrides[type] = form[`lane-${type}`].value;
  const pipeline = {};
  for (const element of form.querySelectorAll('[name^="pl-"]')) pipeline[element.name.slice(3)] = element.type === 'checkbox' ? element.checked : element.value;
  return { autonomyLevel: Number(form.autonomyLevel.value), laneOverrides, rules: form.rules.value, pipeline };
}

document.addEventListener('click', async (event) => {
  const button = event.target.closest('[data-dl], [data-pipeline]');
  if (!button) return;
  event.preventDefault();
  const kind = button.dataset.dl;
  if (button.hasAttribute('data-pipeline')) return openPipeline();
  if (kind === 'stop') {
    const stopping = !!button.dataset.stopped;
    if (stopping && !confirm('Stop all automatic merging and approving now?')) return;
    if (await act('delivery.stop', { stopped: stopping }, stopping ? 'Stopped' : 'Resumed')) {
      S.deliveryStopped = stopping;
      render();
      return openPipeline();
    }
  }
  if (kind === 'untighten' && confirm('Move this type of change back to its setting?') && (await act('delivery.untighten', { remote: button.dataset.remote, type: button.dataset.type }, 'Moved back'))) return openPipeline();
  if (kind === 'spot' && (await act('delivery.spotChecked', { id: button.dataset.id }, 'Thanks'))) return readLive();
  if (kind === 'escape') {
    const note = prompt('What went wrong? It becomes a test or a rule, and a task to fix the cause.');
    if (note === null) return;
    if (await act('delivery.escape', { id: button.dataset.id, note }, 'Marked as an escape')) return readLive();
  }
  if (kind === 'spec') {
    const run = S.workflows.find((item) => item.id === button.dataset.id);
    const spec = prompt('The new spec (the agent at work gets it, and the change is classified again):', run?.spec || '');
    if (spec && (await act('workflow.changeSpec', { id: button.dataset.id, spec }, 'Spec changed'))) return readLive();
    return;
  }
  if (kind === 'revert') {
    const why = prompt('Why revert it? A revert pull request is opened, after reverting what depends on it.');
    if (why === null) return;
    if (await act('delivery.revert', { id: button.dataset.id, why }, 'Reverting')) return readLive();
    return;
  }
  if (kind === 'cleanup') {
    if (!confirm('Cancel this request? Open pieces stop, and each merged piece gets a revert pull request, newest first.')) return;
    if (await act('delivery.cleanup', { id: button.dataset.id }, 'Cleaning up')) return readLive();
    return;
  }
  if (kind === 'reject' && (await act('delivery.reject', { id: button.dataset.id }, 'Rejected'))) return openPipeline();
  if (kind === 'confirm' && (await act('delivery.noteConfirm', { id: button.dataset.note }, 'Confirmed'))) return openPipeline();
  if (kind === 'closeNote' && (await act('delivery.noteClose', { id: button.dataset.note }, 'Closed'))) return openPipeline();
  if (kind === 'show') {
    dialog.close();
    return showRun(button.dataset.id);
  }
  if (kind === 'preview') {
    const form = button.closest('form');
    const out = form.querySelector('.dl-preview');
    out.textContent = 'Working it out…';
    const result = await act('delivery.preview', { remote: form.dataset.remote, settings: pipelineSettingsOf(form) });
    if (!result) return (out.textContent = '');
    if (!result.total) return (out.textContent = 'No past change of this project was classified yet.');
    const line = (lanes) => ['auto', 'proof', 'person', 'back'].map((lane) => `${LANE_WORDS[lane][1].toLowerCase()} ${lanes[lane]}`).join(', ');
    out.innerHTML = `Of ${result.total} past changes: now ${esc(line(result.before))}; with these settings ${esc(line(result.after))}.${result.changed.length ? `<br>Would change: ${result.changed.map((item) => `${esc(item.title)} (${esc(item.from)} → ${esc(item.to)})`).join('; ')}` : ' No change would move.'}`;
  }
}, true);

// Forms of the pipeline: resume a stopped run, approve looser settings, the organisation's settings.
document.addEventListener('submit', async (event) => {
  const form = event.target.closest('[data-dl-form]');
  if (!form) return;
  event.preventDefault();
  event.stopImmediatePropagation();
  const kind = form.dataset.dlForm;
  if (kind === 'resume' && (await act('workflow.resume', { id: form.dataset.id, more: Number(form.more.value) || null }, 'Resumed'))) return readLive();
  if (kind === 'approve' && (await act('delivery.approve', { id: form.dataset.id, approver: form.approver.value }, 'Approved'))) return openPipeline();
  if (kind === 'org') {
    const result = await act('delivery.org', { settings: { autonomyLevel: Number(form.autonomyLevel.value) || null, rules: form.rules.value, allowLooser: form.allowLooser.checked } }, 'Saved');
    if (result?.pending) toast('Looser organisation settings wait for a second admin');
    if (result) return openPipeline();
  }
}, true);

// ---- task workflow ----------------------------------------------------------

const WF_DOING = {
  understand: () => 'Reading the code to understand the task',
  acceptance: () => 'Writing the hidden acceptance tests from the spec (the builder will not see them)',
  setup: () => 'Creating the worktree and branch from the latest main',
  build: (run) => (run.problem ? 'Working on what you sent back' : 'Building'),
  selftest: () => 'Testing end to end',
  pr: () => 'Opening the draft pull request',
  review: (run) => `Hunting for bugs, round ${run.round} of 3`,
  fix: (run) => `Fixing ${plural(run.bugs.at(-1)?.length || 0, 'bug')}, round ${run.round} of 3`,
  finish: () => 'Making the pull request ready for review',
  prfix: (run) => `Fixing what the pull request needs, round ${run.merge?.fixes || 1}`,
};

// The graph: one node per step, in the order they run. Bug hunt and Fix bugs form the loop.
const WF_NODES = [
  ['Understand', ['understand', 'questions', 'plan'], 'understand'],
  ['Set up', ['acceptance', 'queued', 'setup'], 'tester'],
  ['Build', ['build'], 'builder'],
  ['Self-test', ['selftest'], 'builder'],
  ['Manual test', ['manual'], null],
  ['Draft PR', ['pr'], 'builder'],
  ['Bug hunt', ['review'], 'reviewer'],
  ['Fix bugs', ['fix', 'reconsider'], 'fixer'],
  ['Ready for review', ['finish'], 'finisher'],
  ['Review & merge', ['merge', 'prfix', 'release'], 'prfixer'],
];
const WF_ROUNDS = 3;
// Stages where the run waits for the user, not an agent.
const WF_YOU = ['questions', 'plan', 'manual', 'reconsider'];
const WF_ICON = { done: '✓', failed: '✕', skipped: '–', you: '!', running: '', pending: '' };
const WF_STATE_WORD = { done: 'Done', failed: 'Failed', skipped: 'Skipped', you: 'Waiting for you', running: 'Running', pending: 'Not started', cancelled: 'Cancelled' };

const QUIET_MS = 10 * 60_000; // a working agent that has done nothing for this long is flagged
const MORE_MINUTES = 30; // what "Give it more time" adds; the server says the same

/** How far the whole run is: a bar, the step number out of 8, and the time since it started. The loop counts as one step. */
/** How long a run has been in the given steps, from its record of step changes. */
function wfSpent(run, stages) {
  const timeline = run.timeline || [];
  return timeline.reduce((sum, entry, index) => (stages.includes(entry.stage) ? sum + ((timeline[index + 1]?.at ?? (stages.includes(run.stage) ? Date.now() : entry.at)) - entry.at) : sum), 0);
}

function wfProgress(run) {
  if (run.options?.pipeline) return pipeProgressHtml(run);
  const ended = ['cancelled', 'failed'].includes(run.stage);
  const stage = ended ? run.lastStage : run.stage;
  const total = WF_NODES.length - 1; // Bug hunt and Fix bugs count as one step
  const node = WF_NODES.findIndex(([, stages]) => stages.includes(stage));
  const step = stage === 'done' ? total : Math.min(Math.max(node, 0), 8) - (node >= 7 ? 1 : 0); // Bug hunt and Fix bugs share step 7
  // Inside the loop each round is a third of the step, and fixing is the second half of a round.
  const inLoop = ['review', 'fix', 'reconsider'].includes(stage) ? Math.min((Math.max(run.round, 1) - 1 + (stage === 'review' ? 0 : 0.5)) / WF_ROUNDS, 1) : 0;
  const percent = Math.round(((step + inLoop) / total) * 100);
  const label = stage === 'done' ? `All ${total} steps done` : `Step ${step + 1} of ${total}: ${WF_NODES[Math.max(node, 0)][0]}${['review', 'fix'].includes(stage) ? `, round ${run.round} of ${WF_ROUNDS}` : ''}`;
  const lost = !run.live && !run.held && !['done', 'failed', 'cancelled', 'setup', 'merge', 'queued', 'release', ...WF_YOU].includes(run.stage);
  const idle = !lost && run.live && run.live.state !== 'working' && !['done', 'failed', 'cancelled', 'setup', 'merge', ...WF_YOU].includes(run.stage) && run.stuck;
  const state = run.stage === 'done' ? 'done' : run.stage === 'failed' ? 'failed' : run.stage === 'cancelled' ? 'stopped' : lost || idle ? 'failed' : WF_YOU.includes(run.stage) ? 'you' : 'running';
  const word = idle ? 'Stopped: the agent is not working' : lost ? 'Not running: agent session lost' : { done: 'Finished', failed: 'Failed', stopped: 'Cancelled', you: 'Waiting for you', running: 'Running' }[state];
  // The run's time is the agents' time: the hours it sits waiting for the user's manual test are shown apart.
  const manual = wfSpent(run, ['manual']);
  // From when work started (a piece waiting for an earlier one has not started) to when it reached done, not later
  // updates such as the pull request's state.
  const timeline = run.timeline || [];
  const began = timeline.find((entry) => entry.stage !== 'waiting')?.at ?? run.createdAt;
  const finished = timeline.findLast((entry) => entry.stage === 'done')?.at;
  const end = ['done', 'cancelled', 'failed'].includes(run.stage) ? (run.stage === 'done' && finished) || run.updatedAt : Date.now();
  const took = Math.max(end - began - manual, 0);
  return `<div class="progress ${state}">
    <div class="progress-text"><b>${percent}%</b><span>${esc(label)}</span><span class="dim">${word} · <span title="Time from start, without the time spent in manual testing">${clock(took)} in total</span>${manual ? ` · <span title="Time this run has waited in manual testing; not part of the total">+ ${dur(manual)} manual test</span>` : ''}${run.tokens ? ` · <span title="Tokens used by this run's agents and their subagents so far: input, cache writes and output. Cache reads are not counted.">${short(run.tokens)} tokens</span>` : ''}</span></div>
    <div class="bar" role="progressbar" aria-valuemin="0" aria-valuemax="100" aria-valuenow="${percent}" aria-label="Workflow progress"><i style="width:${percent}%"></i></div>
  </div>`;
}

/** The run drawn like a CI pipeline: a node per step with its state and time, and the bug-hunt loop boxed. */
function wfStepper(run) {
  if (run.options?.pipeline) return pipeStepper(run);
  const ended = ['cancelled', 'failed'].includes(run.stage);
  const stage = ended ? run.lastStage : run.stage;
  const at = stage === 'done' ? WF_NODES.length : Math.max(0, WF_NODES.findIndex(([, stages]) => stages.includes(stage)));
  const timeline = run.timeline || [];
  const spent = (stages) => wfSpent(run, stages);
  const ran = (stages) => timeline.some((entry) => stages.includes(entry.stage));

  const node = ([label, stages, role], index) => {
    const lost = !run.live && !['setup', 'merge', ...WF_YOU].includes(run.stage);
    let state = index < at ? 'done' : index > at ? 'pending' : !ended && !WF_YOU.includes(run.stage) && (lost || (run.stuck && run.live?.state !== 'working')) ? 'failed' : ended ? (run.stage === 'failed' ? 'failed' : 'skipped') : WF_YOU.includes(run.stage) ? 'you' : 'running';
    // Inside the loop, order does not tell what has run: Fix bugs comes after Bug hunt, yet may be skipped or already done.
    if (stages[0] === 'fix' && !['running', 'you'].includes(state)) state = run.round > 1 ? 'done' : at > index ? 'skipped' : 'pending';
    if (stages[0] === 'review' && ['fix', 'reconsider'].includes(stage)) state = 'done';
    const time = ran(stages) ? (state === 'running' ? clock : dur)(spent(stages)) : state === 'running' ? clock(Date.now() - run.sentAt) : '';
    const word = state === 'skipped' && ended ? WF_STATE_WORD.cancelled : WF_STATE_WORD[state];
    // Who does this step and where: the agent's session title and its workspace.
    const session = run.sessions?.[role];
    const who = stages[0] === 'merge' && !session?.title ? 'Reviewers on GitHub' : stages[0] === 'manual' ? 'You' : stages[0] === 'setup' ? 'Quarterdeck' : session?.title || (role ? `${role === 'understand' ? 'first' : role} agent` : '');
    const where = stages[0] === 'manual' ? 'by hand, in the app' : stages[0] === 'setup' ? run.worktree?.name || 'new worktree' : session?.workspace || (role === 'understand' ? '' : run.worktree?.name) || '';
    // A step past its time budget says so.
    const limit = run.budgets?.[stages.at(-1)] ?? run.budgets?.[stages[0]];
    const over = state === 'running' && limit && spent(stages) > limit * 60_000;
    return `<div class="node ${state}${over ? ' over' : ''}" title=""${esc(`${label}: ${word}\nSession: ${who}\nWorkspace: ${where || 'not created yet'}${session?.model ? `\nModel: ${session.model}` : ''}`)}"><i>${WF_ICON[state]}</i><div><b>${esc(label)}</b><small>${state === 'you' ? 'Waiting for you' : over ? `${time} · over ${limit}m budget` : time || (state === 'skipped' ? word : state === 'pending' ? 'Not started' : '')}</small><span class="who">${esc(who)}</span><span class="where">${esc(where || '–')}</span>${session?.model ? `<span class="model">${esc(modelName(session.model))}</span>` : ''}</div></div>`;
  };
  const link = (index) => `<span class="link-line${index < at ? ' done' : ''}"></span>`;

  const loopOn = ['review', 'fix', 'reconsider'].includes(stage) && !ended;
  const round = run.round || 0;
  const pips = Array.from({ length: WF_ROUNDS }, (_, index) => `<i class="${index + 1 < round || (index + 1 === round && !loopOn) ? 'done' : index + 1 === round ? 'now' : ''}"></i>`).join('');
  const loop = `<div class="loop${loopOn ? ' on' : ''}">
    <div class="loop-head"><span>↻ Loop until no bugs</span><span class="pips" title="Rounds used, of ${WF_ROUNDS} at most">${pips}</span><span>${round ? `round ${round} of ${WF_ROUNDS}` : `up to ${WF_ROUNDS} rounds`}</span></div>
    <div class="loop-row">${node(WF_NODES[6], 6)}<span class="link-line arrow${at > 6 || stage === 'fix' ? ' done' : ''}"></span>${node(WF_NODES[7], 7)}</div>
    <div class="loop-back${round > 1 ? ' done' : ''}"><span>bugs fixed, hunt again</span></div>
  </div>`;

  // Build, Self-test and Manual test share a way back: what the user sends from manual testing returns to the builder.
  const each = (from, to) => WF_NODES.slice(from, to).map((item, index) => node(item, from + index) + (from + index < to - 1 ? link(from + index) : '')).join('');
  const sentBack = stage === 'build' && !!run.problem;
  const back = `<div class="back${sentBack ? ' on' : ''}">
    <div class="loop-row">${each(2, 5)}</div>
    <div class="loop-back wide${run.problems ? ' done' : ''}"><span>problem or question, back to the builder</span></div>
  </div>`;

  return `<div class="graph">${each(0, 2)}${link(1)}${back}${link(4)}${node(WF_NODES[5], 5)}${link(5)}${loop}${link(7)}${node(WF_NODES[8], 8)}${link(8)}${node(WF_NODES[9], 9)}</div>`;
}

// ---- the step bar of a run with the delivery pipeline on (what it says comes from pipeline-bar.js) ----

const PIPE_ICON = { ...WF_ICON, running: '●', pending: '○' };

/** The progress line of a pipeline run: as wfProgress, with the pipeline's own steps. */
function pipeProgressHtml(run) {
  const { percent, label } = pipeProgress(run);
  const trouble = pipeTrouble(run);
  const you = WF_YOU.includes(run.stage) || (run.held && !['done', 'cancelled', 'failed'].includes(run.stage));
  const state = run.stage === 'done' ? (run.release?.revert ? 'failed' : 'done') : run.stage === 'failed' || trouble ? 'failed' : run.stage === 'cancelled' ? 'stopped' : you ? 'you' : 'running';
  const word = trouble === 'stuck' ? 'Stopped: the agent is not working' : trouble ? 'Not running: agent session lost' : run.stage === 'done' ? 'Finished' : { failed: 'Failed', stopped: 'Cancelled', you: 'Waiting for you', running: 'Running' }[state];
  const manual = wfSpent(run, ['manual']);
  const timeline = run.timeline || [];
  const began = timeline.find((entry) => entry.stage !== 'waiting')?.at ?? run.createdAt;
  const finished = timeline.findLast((entry) => entry.stage === 'done')?.at;
  const end = run.stage === 'done' ? finished || run.updatedAt : ['cancelled', 'failed'].includes(run.stage) ? run.updatedAt : Date.now();
  return `<div class="progress ${state}">
    <div class="progress-text"><b>${percent}%</b><span>${esc(label)}</span><span class="dim">${word} · <span title="Time from start, without the time spent in manual testing">${clock(Math.max(end - began - manual, 0))} in total</span>${manual ? ` · <span title="Time this run has waited in manual testing; not part of the total">+ ${dur(manual)} manual test</span>` : ''}${run.tokens ? ` · <span title="Tokens used by this run's agents and their subagents so far: input, cache writes and output. Cache reads are not counted.">${short(run.tokens)} tokens</span>` : ''}</span></div>
    <div class="bar" role="progressbar" aria-valuemin="0" aria-valuemax="100" aria-valuenow="${percent}" aria-label="Workflow progress"><i style="width:${percent}%"></i></div>
  </div>`;
}

/** A pipeline run drawn in two rows: making the change, then classifying, merging and watching it. */
function pipeStepper(run) {
  const view = pipeView(run);
  const ended = ['cancelled', 'failed'].includes(run.stage);
  // The agent behind a node; the other nodes have none. Build has a different one per stage.
  const roles = { intake: 'understand', build: { acceptance: 'tester', prfix: 'prfixer' }[view.stage] || 'builder', hunt: 'reviewer', fix: 'fixer', classify: 'finisher' };

  const node = (key, label, stages, item) => {
    const { state, line = '', more = '', detail = '', parts, lane, watchedAt } = item;
    const current = key === view.current;
    const cancelled = current && ended && state === 'skipped';
    const word = cancelled ? WF_STATE_WORD.cancelled : WF_STATE_WORD[state];
    // The merge stage's time is Classify's until the change has a lane that can merge.
    // The release's time stays with Small group, and the wait for the manual test is left out, as in the total.
    const spent = wfSpent(run, (current && view.stage !== 'release' ? [...stages, view.stage] : stages).filter((stage) => stage !== 'manual'));
    const time = ['pending', 'skipped'].includes(state) && !cancelled ? '' : spent ? (state === 'running' ? clock : dur)(spent) : '';
    // Fixing rounds after review can be days apart, so only the one going on counts against the budget.
    const limit = run.budgets?.[view.stage];
    const used = view.stage === 'prfix' ? Date.now() - (run.timeline?.at(-1)?.at ?? Date.now()) : wfSpent(run, [view.stage]);
    const over = current && state === 'running' && limit && used > limit * 60_000;
    const says = [lane ? laneName(lane) : line, watchedAt ? `watched ${ago(watchedAt)} ago` : ''].filter(Boolean).join(', ');
    const full = more ? `${says}: ${more}` : says;
    const session = run.sessions?.[roles[key]];
    const who = roles[key] ? session?.title || `${roles[key] === 'understand' ? 'first' : roles[key]} agent` : '';
    const where = roles[key] ? session?.workspace || (['understand', 'tester'].includes(roles[key]) ? '' : run.worktree?.name) || '' : '';
    const tip = [`${label}: ${word}`, full, detail, ...(parts || []).map((part) => `${part.label}: ${WF_STATE_WORD[part.state]}`), who && `Session: ${who}`, who && `Workspace: ${where || 'not created yet'}`, session?.model && `Model: ${session.model}`].filter(Boolean).join('\n');
    const small = state === 'you' ? 'Waiting for you' : over ? `${clock(used)} · over ${limit}m budget` : time || (state === 'done' ? '' : word);
    return `<div class="node pb-${key} ${state}${over ? ' over' : ''}${lane ? ` pb-lane dl-${esc(lane)}` : ''}" title="${esc(tip)}"><i>${WF_ICON[state]}</i><div><b>${esc(label)}</b><small>${esc(small)}</small>${full && full !== small ? `<span class="pb-says">${esc(full)}</span>` : ''}${parts ? `<ul class="pb-parts">${parts.map((part) => `<li class="${part.state}"><span aria-hidden="true">${PIPE_ICON[part.state]}</span>${esc(part.label)}</li>`).join('')}</ul>` : ''}${who ? `<span class="who">${esc(who)}</span><span class="where">${esc(where || '–')}</span>` : ''}${session?.model ? `<span class="model">${esc(modelName(session.model))}</span>` : ''}</div></div>`;
  };
  const draw = (...keys) => PIPE_NODES.filter((item) => keys.includes(item.key)).map((item) => node(item.key, item.label, item.stages, view.nodes[item.key])).join('');

  const round = run.round || 0;
  const loopOn = !ended && ['hunt', 'fix'].includes(view.current);
  const pips = Array.from({ length: WF_ROUNDS }, (_, index) => `<i class="${index + 1 < round || (index + 1 === round && !loopOn) ? 'done' : index + 1 === round ? 'now' : ''}"></i>`).join('');
  const loop = `<div class="loop${loopOn ? ' on' : ''}">
    <div class="loop-head"><span>↻ Loop until no bugs</span><span class="pips" title="Rounds used, of ${WF_ROUNDS} at most">${pips}</span><span>${round ? `round ${round} of ${WF_ROUNDS}` : `up to ${WF_ROUNDS} rounds`}</span></div>
    <div class="loop-row">${draw('hunt')}<span class="link-line arrow${view.nodes.hunt.state === 'done' ? ' done' : ''}"></span>${draw('fix')}</div>
    <div class="loop-back${round > 1 ? ' done' : ''}"><span>bugs fixed, hunt again</span></div>
  </div>`;

  return `<div class="pb">
    <div class="pb-group"><h4 class="pb-title pb-t1">Make the change</h4>${draw('intake', 'plan', 'schedule', 'build')}${loop}</div>
    <div class="pb-back ${view.back}"><span>back to the builder</span></div>
    <div class="pb-group"><h4 class="pb-title pb-t2">Classify</h4>${draw('classify')}</div>
    <div class="pb-group"><h4 class="pb-title pb-t3">Ship it and keep it safe</h4>${draw('merge', 'small', 'everyone', 'watch')}${view.learn ? node('learn', 'Learn', [], view.learn) : ''}</div>
    <div class="loop-back pb-revert${view.reverted ? ' on' : ''}"><span>reverted</span></div>
  </div>`;
}

/** What pieceState says of a pipeline piece in its own words; null where the words for every piece fit. */
function pipePieceState(piece) {
  if (piece.pr?.state === 'MERGED' || ['done', 'cancelled', 'failed', 'waiting'].includes(piece.stage)) return null;
  if (piece.held) return ['you', piece.held.paused ? 'paused' : 'over its cost limit'];
  if (piece.stage === 'merge' || WF_YOU.includes(piece.stage)) return null;
  const node = PIPE_NODES.find((item) => item.key === pipeNode(piece.stage, piece));
  return ['run', `${node.label.toLowerCase()}${['review', 'fix'].includes(piece.stage) ? ` · round ${piece.round}` : ''}`];
}

/** The 10 steps of a pipeline piece as small boxes. A step that ran stays done when the current one moves back. */
function pipePieceSteps(piece) {
  const { nodes } = pipeView(piece);
  const { step } = pipeProgress(piece);
  const done = pipeStage(piece) === 'done';
  const now = piece.held || WF_YOU.includes(piece.stage) ? 'y' : 'n';
  const box = (at) => {
    if (at === step && !done) return ['waiting', 'cancelled', 'failed'].includes(piece.stage) ? '' : now;
    const states = PIPE_NODES.filter((item) => item.step === at).map((item) => nodes[item.key].state);
    return states.includes('done') || (at < step && states.includes('skipped')) || (done && !states.includes('failed')) ? 'd' : '';
  };
  return `<span class="sp-steps" aria-hidden="true">${Array.from({ length: PIPE_STEPS }, (_, index) => `<i class="${box(index + 1)}"></i>`).join('')}</span>`;
}

/**
 * One manual test: what it checks, the steps to reproduce the situation, the steps to test it, and what
 * passing and failing look like. A ticked test folds to its title. Tests from before they had parts show as one line.
 */
function manualTest(run, item, index) {
  const id = esc(run.id);
  const box = `<input type="checkbox" data-wf-check="${id}" data-index="${index}"${item.done ? ' checked' : ''} aria-label="Test ${index + 1} passed">`;
  // A test from before tests had parts is one sentence; its "Expected:" part is shown as what passing looks like.
  if (!(item.steps?.length || item.setup || item.expect)) {
    const [doing, expect] = String(item.text).split(/\s*Expected:\s*/i);
    item = { ...item, text: doing.split(/(?<=\.)\s/)[0].slice(0, 140), steps: [doing], expect: expect ? expect[0].toUpperCase() + expect.slice(1) : '' };
    if (item.steps[0] === item.text) item.steps = [];
  }
  // Steps are {do, commands}; older ones are plain text. Older tests had one line of setup instead of steps to reproduce.
  const stepsOf = (list) => (list || []).map((step) => (typeof step === 'string' ? { do: step } : step));
  const reproduce = item.reproduce?.length ? stepsOf(item.reproduce) : item.setup ? [{ do: item.setup }] : [];
  const steps = stepsOf(item.steps);
  const step = (each) => `<li>${each.do ? `<span>${richText(each.do)}</span>` : ''}${each.commands ? `<div class="mt-cmdbox"><pre class="mt-cmd">${esc(each.commands)}</pre><button type="button" class="mt-copy" data-copy-cmd title="Copy these commands">Copy</button></div>` : ''}</li>`;
  const expect = item.expect ? `<li class="mt-expect"><b class="mt-label">Expected:</b> ${richText(item.expect)}</li>` : '';
  return `<div class="mt${item.done ? ' done' : ''}">
    <label class="mt-head">${box}<b>Test ${index + 1}: ${richText(item.text)}</b>${item.done ? '<span class="word good">passed</span>' : ''}</label>
    ${item.done ? '' : `${item.skipIf ? `<div class="mt-skip">Skip this test if ${esc(item.skipIf.replace(/^skip (it |this )?if /i, ''))}</div>` : ''}
    ${reproduce.length ? `<div class="mt-part">Steps to reproduce</div><ol class="mt-steps">${reproduce.map(step).join('')}</ol><div class="mt-part">Steps to test</div>` : ''}
    <ol class="mt-steps">${steps.map(step).join('')}${expect}</ol>
    ${item.fail ? `<div class="mt-fail"><b class="mt-label">It is broken if:</b> ${richText(item.fail)}</div>` : ''}
    <div class="mt-foot"><button type="button" class="btn quiet" data-mt-fail="${id}" data-index="${index}">It failed: tell the builder</button></div>`}
  </div>`;
}

/** Text from an agent with its \`code\` and **bold** marks shown, and nothing else taken as markup. */
/** A command box with a Copy button, as the manual tests have. */
const commandBox = (commands) => `<div class="mt-cmdbox"><pre class="mt-cmd">${esc(commands)}</pre><button type="button" class="mt-copy" data-copy-cmd title="Copy these commands">Copy</button></div>`;

/**
 * "How to open the app": an Open button for the address, the commands that start it again in a
 * box with Copy, and any note. Older runs have one sentence of text: the address and a command
 * after "run" are picked out of it, and the rest is shown as a note.
 */
function howToRunHtml(how) {
  if (!how) return '';
  let { url = '', start = '', notes = '' } = typeof how === 'object' ? how : {};
  if (typeof how === 'string') {
    url = how.match(/https?:\/\/[^\s)>,]+/)?.[0]?.replace(/[.;]$/, '') || '';
    const command = how.match(/\brun:?\s+((?:[A-Z_][A-Z0-9_]*=\S+\s+)*(?:node|npm|npx|pnpm|yarn|make|python3?|uv|go|cargo|docker|\.\/)\S*[^\n]*?)(?:\.\s|\.?$)/);
    start = command ? command[1].trim() : '';
    notes = how;
    if (url || start) notes = how.replace(command?.[0] || '', '').replace(/\(?\s*To start it again:?.*$/i, '').trim();
  }
  const host = url.replace(/^https?:\/\//, '').replace(/\/$/, '');
  return `<div class="mt-open"><span class="mt-k">How to open the app</span>
    ${url ? `<div class="mt-open-row"><a class="btn primary" href="${esc(url)}" target="_blank" rel="noopener">Open ${esc(host)} ↗</a></div>` : ''}
    ${notes && notes !== url ? `<p class="mt-open-notes">${esc(notes).replace(/(\/(?:private|tmp|Users|var|home)\/[^\s,;)]+)/g, '<code>$1</code>')}</p>` : ''}
    ${start ? `<span class="dim mt-open-sub">If it is not running, start it from the worktree:</span>${commandBox(start)}` : ''}
  </div>`;
}

function richText(text) {
  return esc(text)
    .replace(/`([^`]+)`/g, '<code>$1</code>')
    .replace(/\*\*([^*]+)\*\*/g, '<b>$1</b>');
}

/** The change's risk tier as a small tag, once the run has one. */
function riskTag(run) {
  // With the delivery pipeline on, its lane is what decides; the older risk tier would only contradict it.
  const lane = run.options?.pipeline && run.delivery?.result?.lane;
  if (lane) {
    const [tone, , about] = LANE_WORDS[lane] || ['', lane, ''];
    return `<span class="tag ${tone}" title="${esc(`${about} ${run.delivery.result.reasons?.[0] || ''}`.trim())}">${esc(laneName(lane))}</span>`;
  }
  if (!run.risk) return '';
  const words = { low: 'low risk', medium: 'medium risk', high: 'high risk' }[run.risk.tier] || run.risk.tier;
  return `<span class="tag risk-${esc(run.risk.tier)}" title="${esc(`${run.risk.reasons.join('; ')}${run.risk.tier === 'high' ? '. High risk: two approvals before merging.' : ''}`)}">${esc(words)}</span>`;
}

/** The plan to approve, laid out like a change to review: the spec, the files, the steps, the risks and the proof. */
function planBox(run) {
  const id = esc(run.id);
  const plan = run.plan || {};
  // Each item can be quoted into the feedback with one click.
  const quote = (section, index, text) => `<button type="button" class="pl-quote" data-pl-quote="${esc(`${section} ${index + 1}`)}" data-pl-text="${esc(text.slice(0, 80))}" data-id="${id}" title="Quote this in your feedback">Comment</button>`;
  const head = (key, title, items) => `<h4><span class="pl-ico" aria-hidden="true"></span>${title}<span class="pl-n">${items.length}</span></h4>`;
  const fileKind = (path) => (/(^|\/)(tests?|__tests__|spec)\/|\.(test|spec)\.\w+$/.test(path) ? 'test' : /\.(md|txt|rst)$/i.test(path) ? 'docs' : /\.(css|scss|less)$/i.test(path) ? 'style' : /\.(json|ya?ml|toml|ini|env)$|(^|\/)\./i.test(path) ? 'config' : 'code');
  const files = plan.files?.length
    ? `<section class="pl-part pl-c-files">${head('files', 'Files', plan.files)}<ul class="pl-files">${plan.files
        .map((item, index) => {
          const at = item.indexOf(': ');
          const [path, what] = at > 0 && !/\s/.test(item.slice(0, at)) ? [item.slice(0, at), item.slice(at + 2)] : [item, ''];
          const cut = path.lastIndexOf('/') + 1;
          const kind = fileKind(path);
          return `<li><div class="pl-path"><span class="pl-kind k-${kind}">${kind}</span><code><span class="pl-dir">${esc(path.slice(0, cut))}</span>${esc(path.slice(cut))}</code>${quote('File', index, path)}</div>${what ? `<div class="pl-what">${richText(what)}</div>` : ''}</li>`;
        })
        .join('')}</ul></section>`
    : '';
  const list = (key, title, section, items) =>
    items?.length ? `<section class="pl-part pl-c-${key}">${head(key, title, items)}<ol class="pl-items">${items.map((item, index) => `<li><span class="pl-mark" aria-hidden="true">${key === 'steps' ? index + 1 : ''}</span><span class="pl-text">${richText(item)}</span>${quote(section, index, item)}</li>`).join('')}</ol></section>` : '';
  const chip = (key, items, word) => (items?.length ? `<span class="pl-chip pl-c-${key}"><b>${items.length}</b> ${word}${items.length === 1 ? '' : 's'}</span>` : '');
  return `<div class="wf-box pl-box">
    <div class="pl-head">
      <div><b>Your turn: approve the plan</b>${run.kind ? ` <span class="tag${run.kind === 'bug' ? ' warn' : ''}">${esc(run.kind)}</span>` : ''}
        <p class="dim">Nothing is built until you approve. Hover an item and click <b>Comment</b> to quote it in your feedback.${run.kind === 'bug' ? ' A bug fix: the builder starts with a failing test and may not change it later.' : ''}</p></div>
      <div class="pl-chips">${chip('files', plan.files, 'file')}${chip('steps', plan.steps, 'step')}${chip('risks', plan.risks, 'risk')}${chip('proof', plan.proof, 'check')}</div>
    </div>
    <div class="pl-grid">
      <div class="pl-spec-col"><section class="pl-spec-box pl-c-spec"><h4><span class="pl-ico" aria-hidden="true"></span>Spec</h4><div class="md pl-spec">${renderMarkdown(run.spec || '_No spec._')}</div></section></div>
      <div class="pl-plan">${run.plan ? `${files}${list('steps', 'Steps', 'Step', plan.steps)}${list('risks', 'Risks', 'Risk', plan.risks)}${list('proof', 'How it will be proven', 'Proof', plan.proof)}` : '<p class="dim">The agent wrote no plan; only the spec.</p>'}</div>
    </div>
    <form data-form="wf-plan" data-id="${id}" class="pl-form"><textarea name="change" rows="3" aria-label="What to change in the plan" placeholder="What to change in the spec or plan, if anything. Comments on items land here."></textarea>${micHtml(`plan:${id}`)}
      <div class="foot"><button type="submit" class="btn">Ask for changes</button><button type="button" class="btn primary" data-wf="planApprove" data-id="${id}">Approve plan and build</button></div></form>
  </div>`;
}

// Comment on a plan item: quote it into the feedback box.
document.addEventListener('click', (event) => {
  const button = event.target.closest('[data-pl-quote]');
  if (!button) return;
  const box = document.querySelector(`form[data-form="wf-plan"][data-id="${CSS.escape(button.dataset.id)}"] textarea`);
  if (!box) return;
  const line = `${button.dataset.plQuote} (${button.dataset.plText}): `;
  box.value = `${box.value.trimEnd()}${box.value.trim() ? '\n' : ''}${line}`;
  box.focus();
  box.setSelectionRange(box.value.length, box.value.length);
  box.dispatchEvent(new Event('input', { bubbles: true }));
});

/** What the run needs right now: an agent's progress, or something for the user to do. */
function wfNow(run) {
  const id = esc(run.id);
  const specButton = run.options?.pipeline && !['done', 'cancelled', 'failed', 'release'].includes(run.stage) ? `<button class="btn" data-dl="spec" data-id="${id}" title="The spec changed: the agent at work gets the new one, and the change is classified again">Change the spec</button>` : '';
  if (run.held?.paused) {
    return `<div class="wf-box dl-held"><b>Paused</b>
      <p>${esc(run.held.why)}. Paused ${ago(run.held.at)} ago; other tasks go on.</p>
      <div class="foot"><button class="btn primary" data-wf="resume" data-id="${id}">Resume</button>${specButton}</div>
    </div>`;
  }
  if (run.held) {
    return `<div class="wf-box dl-held"><b>Stopped at a limit</b>
      <p>${esc(run.held.why)}. It waits for you; other tasks go on.</p>
      <form class="dl-resume" data-dl-form="resume" data-id="${id}"><label>Add to its budget, in dollars <input name="more" type="number" min="1" step="1" placeholder="5"></label><button class="btn primary">Resume</button>${specButton}<button type="button" class="btn" data-wf="cancel" data-id="${id}">Cancel the task</button></form>
    </div>`;
  }
  if (run.stage === 'queued') {
    return `<div class="wf-box"><b>Queued</b> <span class="tag">${esc(run.priority || run.kind || 'task')}</span>
      <p class="dim">${esc((run.queued?.reason || 'waiting for room').replace(/^./, (c) => c.toUpperCase()))}. It starts by itself when there is room; incidents go first, and waiting raises a task's place over time.</p>
      <div class="foot"><span class="dim">Queued ${run.queued?.at ? `${ago(run.queued.at)} ago` : ''}</span>${specButton}</div></div>`;
  }
  if (run.stage === 'release') {
    const rel = run.release || {};
    const words = { pending: 'Starting the release', canary: 'Released to a small group, being watched', regressed: 'Regressed: being reverted', failed: 'The release needs a person', released: 'Released to everyone' }[rel.state] || rel.state;
    return `<div class="wf-box"><b>Merged. ${esc(words)}</b>
      ${rel.commit ? `<p class="dim">Commit ${esc(rel.commit.slice(0, 9))}${rel.startedAt ? ` · released ${ago(rel.startedAt)} ago` : ''}${rel.watchedAt ? ` · last watched ${ago(rel.watchedAt)} ago` : ''}</p>` : ''}
      ${rel.last ? `<p>Last watch: ${esc(Object.entries(rel.last).map(([key, value]) => `${key} ${value}`).join(', '))}</p>` : ''}
      ${rel.error ? `<p class="error">${esc(rel.error)}</p>` : ''}${rel.why ? `<p class="error">${esc(rel.why)}</p>` : ''}
      ${rel.revert ? `<p>Reverted with <a href="${esc(rel.revert.pr)}" target="_blank" rel="noopener">${esc(rel.revert.pr)}</a>: ${esc(rel.revert.why)}</p>` : ''}
      ${laneBox(run)}
      <div class="foot">${run.pr?.url ? `<a class="btn" href="${esc(run.pr.url)}" target="_blank" rel="noopener">Pull request ↗</a>` : ''}${rel.revert ? '' : `<button class="btn danger" data-dl="revert" data-id="${id}">Revert it</button>`}</div></div>`;
  }
  if (run.stage === 'questions') {
    const round = run.rounds.at(-1);
    return `<div class="wf-box">
      <b>The agent has ${round.questions.length} question${round.questions.length === 1 ? '' : 's'} for you</b>
      <div class="foot"><span class="dim">It builds nothing until you answer.</span><button class="btn primary" data-wf="questions" data-id="${id}">Answer questions</button></div>
    </div>`;
  }
  if (run.stage === 'plan') return planBox(run);
  if (run.stage === 'reconsider') {
    return `<div class="wf-box">
      <b>Reconsider the approach</b>
      <p>The bug hunt used all ${WF_ROUNDS} rounds and its last round still found important bugs. The fixer fixed them, but nobody has checked those fixes.</p>
      <p class="dim">Many rounds often mean the approach is wrong, not the details. Look at the pull request, then review once more (one extra round, then you are asked again) or make it ready as it is (the description says the last fixes were not re-checked). To change the approach, send the fixer a message instead.</p>
      <div class="foot">${run.pr?.url ? `<a class="btn" href="${esc(run.pr.url)}" target="_blank" rel="noopener">Open pull request ↗</a>` : ''}<button class="btn" data-wf="reconsider" data-choice="finish" data-id="${id}">Finish as it is</button><button class="btn primary" data-wf="reconsider" data-choice="review" data-id="${id}">Review once more</button></div>
    </div>`;
  }
  if (run.stage === 'split') {
    const count = run.split.pieces.length;
    return `<div class="wf-box">
      <b>The agent suggests splitting this into ${count} pieces</b>
      <div class="foot"><span class="dim">Nothing is built until you decide: split it, or keep it as one task.</span><button class="btn primary" data-wf="splitOpen" data-id="${id}">Look at the split</button></div>
    </div>`;
  }
  if (run.stage === 'waiting') {
    const waitsForMerge = (run.after || []).length && !run.force;
    return `<div class="wf-box">
      <b>${waitsForMerge ? 'Waiting for the piece it builds on' : 'Waiting for room to start'}</b>
      <p class="dim">${esc(run.hold ? `${run.hold[0].toUpperCase()}${run.hold.slice(1)}.` : 'Starting shortly.')}${waitsForMerge ? ' When it is, this piece starts by itself on top of that piece\'s branch, and its pull request is stacked on that one.' : ''}</p>
      ${waitsForMerge ? `<div class="foot"><span class="dim">Starting now stacks it on that branch as it is now, or on main if it has no pull request yet.</span><button class="btn" data-wf="startPiece" data-id="${id}">Start now anyway</button></div>` : ''}
    </div>`;
  }
  if (run.stage === 'manual') {
    const allDone = run.checklist.length > 0 && run.checklist.every((item) => item.done);
    return `<div class="wf-box">
      <b>Your turn: test it by hand${run.problems ? ' again' : ''}</b>
      ${run.reply ? `<details class="reported" data-keep="reply:${id}"${S.open.has(`reply:${run.id}`) ? ' open' : ''}><summary><b>The builder answered</b> <span class="dim">${ago(run.reply.at)} ago · ${run.reply.changed ? (run.reply.retested ? 'code changed and tested again' : 'code changed, no new test needed') : 'no code change, so no new test'}</span></summary><p class="dim">You: ${esc(run.reply.asked)}</p><p>${esc(run.reply.text)}</p></details>` : ''}
      ${howToRunHtml(run.howToRun)}
      ${run.testSummary && run.testSummary !== run.reply?.text ? `<details class="mt-summary" data-keep="tested:${id}"${S.open.has(`tested:${run.id}`) ? ' open' : ''}><summary>What the builder already tested</summary><p>${esc(run.testSummary)}</p></details>` : ''}
      ${run.checklist.length ? `<div class="mt-count"><span><b>${run.checklist.filter((item) => item.done).length}</b> of ${plural(run.checklist.length, 'test')} passed</span><span class="dim">Tick a test when it passes; it folds away.</span>${run.checklist.some((item) => !item.steps?.length || !(item.reproduce?.length || item.setup)) ? `<span class="dim">Some tests have no steps to reproduce or no steps to test.</span><button type="button" class="btn" data-wf="rewriteTests" data-id="${id}" title="The builder writes the same tests again, each with steps to reproduce, steps to test, and what passing and failing look like. No code changes.">Ask for step-by-step tests</button>` : ''}</div>` : ''}
      ${run.checklist.map((item, index) => manualTest(run, item, index)).join('')}
      <div class="foot">
        <span class="dim">${run.options.askBeforePr ? 'Tick everything, then create the pull request.' : 'The pull request is created when the last item is ticked.'}</span>
        ${allDone ? '' : `<button class="btn quiet" data-wf="skipManual" data-id="${id}" title="Open the draft pull request now, without the tests above being ticked">Skip manual testing</button>`}
        ${run.options.askBeforePr ? `<button class="btn primary" data-wf="createPr" data-id="${id}"${allDone ? '' : ' disabled'}>Create draft pull request</button>` : ''}
      </div>
      <details data-problem="${id}"><summary>Found a problem, or have a question?</summary>
        <form data-form="wf-problem" data-id="${id}"><textarea name="problem" rows="2" aria-label="What went wrong, or your question" placeholder="What went wrong and what you expected, or a question. Paste or drop pictures here." data-shots="problem:${id}"></textarea>${micHtml(`problem:${id}`)}${shotsHtml(`problem:${run.id}`)}
        <div class="foot"><button class="btn">Send back to the builder</button></div></form>
      </details>
    </div>`;
  }
  if (run.stage === 'merge') {
    const m = run.merge || {};
    const st = m.status;
    const facts = st ? [st.approved ? 'approved' : 'not approved yet', st.checks === 'SUCCESS' ? 'checks pass' : st.checks === 'PENDING' ? 'checks running' : ['FAILURE', 'ERROR'].includes(st.checks) ? 'checks fail' : null, st.conflicts ? 'merge conflicts' : null, st.threads ? plural(st.threads, 'open review thread') : 'no open review threads'].filter(Boolean).join(' · ') : '';
    const next = m.checkedAt ? Math.max(0, m.checkedAt + 3 * 60_000 - Date.now()) : 0;
    const note = m.gaveUp ? `<p class="error">It still needs fixing after ${m.fixes} rounds, so it is left to you: ${esc((m.needs || []).join(' '))} Check now gives the agents another go.</p>`
      : m.held ? `<p class="dim">Something needs fixing, but the agent waits: ${esc(m.held)}.</p>`
      : m.error ? `<p class="error">${esc(m.error)}</p>`
      : m.needs?.length ? `<p class="dim">Needs: ${esc(m.needs.join(' '))} ${m.tried ? 'The last fixing round could not fix it; it waits for a change, or press Check now.' : ''}</p>` : '';
    return `<div class="wf-box">
      <b>Ready for review. Waiting for the merge</b>
      <p class="dim">Checked on GitHub every 3 minutes. Review comments, failing checks and conflicts are fixed by an agent, then it waits again. The task is done when the pull request is merged.</p>
      ${facts ? `<p>${esc(facts)}</p>` : ''}${note}
      ${m.reapprove ? '<p class="error">Needs approval again: an agent pushed after the pull request was approved, so the approval was for other code. Nothing merges by itself.</p>' : ''}
      ${run.risk && !(run.options?.pipeline && run.delivery?.result) ? `<p class="dim">${riskTag(run)} ${esc(run.risk.reasons.join('; '))}.${run.risk.tier === 'high' ? ' High risk: it should get two approvals before it is merged.' : ''}</p>` : ''}
      ${laneBox(run)}
      <div class="foot"><span class="dim">${m.checkedAt ? `Last checked ${ago(m.checkedAt)} ago, next ${next ? `in ${dur(next)}` : 'now'}` : 'Not checked yet'}${m.fixes ? ` · ${plural(m.fixes, 'fixing round')} so far` : ''}</span>
        ${run.pr?.url ? `<a class="btn" href="${esc(run.pr.url)}" target="_blank" rel="noopener">Open pull request ↗</a>` : ''}${specButton}<button class="btn" data-wf="checkMerge" data-id="${id}">Check now</button></div>
    </div>`;
  }
  if (run.stage === 'done') return `<div class="wf-box"><span class="word good">${run.pr?.state === 'MERGED' ? 'Merged.' : 'Ready for review.'}</span> <a href="${esc(run.pr?.url)}" target="_blank" rel="noopener">${esc(run.pr?.url)}</a>${laneBox(run)}</div>`;
  if (run.stage === 'cancelled') return '<div class="wf-box dim">Cancelled.</div>';
  if (run.stage === 'failed') return `<div class="wf-box"><div class="error">${esc(run.error)}${run.parent && !run.worktree ? ` <button class="btn" data-wf="startPiece" data-id="${id}">Try again</button>` : ''}${run.worktree && run.lastStage ? ` <button class="btn" data-wf="retry" data-id="${id}" title="Go back to the ${esc(run.lastStage)} step: its instructions are sent again, or a new agent continues from what is in the worktree">Try again</button>` : ''}</div></div>`;

  const live = run.live;
  const watch = `${live ? `<button class="btn" data-focus="${esc(live.agentId)}">Watch in Orca</button>` : ''}${specButton}`;
  let trouble = '';
  if (run.waitingOn?.length && !run.stuck) {
    const names = run.waitingOn.map((item) => `<b>${esc(item.name)}</b>${item.since ? `<span class="dim"> · running ${dur(Date.now() - item.since)}</span>` : ''}`).join(', ');
    trouble = `<div class="wf-wait"><span class="dot working pulse"></span><span>Waiting for its background agent${run.waitingOn.length === 1 ? '' : 's'}: ${names}. It carries on by itself when ${run.waitingOn.length === 1 ? 'that finishes' : 'they finish'}.</span></div>`;
  } else if (run.stuck) trouble = `<div class="error">${esc(run.log.at(-1)?.text || 'The agent stopped without a result.')} <button class="btn" data-wf="${run.mismatch ? 'resend' : 'nudge'}" data-id="${id}">${run.mismatch ? "Send this step's instructions again" : 'Ask it again'}</button>${run.mismatch ? '' : ` <button class="btn" data-wf="moreTime" data-id="${id}">Give it ${MORE_MINUTES} more minutes</button>`}</div>`;
  else if (live?.state === 'working' && Date.now() - live.updatedAt > QUIET_MS) trouble = `<div class="error">No activity for ${dur(Date.now() - live.updatedAt)}. The agent may be waiting on something that hangs. <button class="btn" data-wf="askStatus" data-id="${id}">Ask it to stop waiting and report</button></div>`;
  else if (live?.needsYou) trouble = '<div class="error">The agent is waiting for you in Orca, probably for a permission.</div>';
  else if (!live && run.stage !== 'setup') trouble = `<div class="error">This step is not running: its agent session is not open in Orca (closed, or lost when Orca restarted). If Orca reopens it, it is picked up again by itself. <button class="btn" data-wf="restart" data-id="${id}">Restart this step</button></div>`;
  const steps = (live?.children || []).map((child) => `<div class="leaf"><span class="dot ${child.state === 'working' ? 'working' : 'good'}"></span><span class="leaf-name">${esc(child.name)}</span><span class="dim">${child.state === 'working' ? 'working' : 'done'}</span></div>`).join('');
  return `<div class="wf-box">
    <div class="review-head"><span class="dot working ${live?.state === 'working' || run.stage === 'setup' ? 'pulse' : ''}"></span><span><b>${WF_DOING[run.stage](run)}</b><span class="dim"> · ${clock(Date.now() - (run.timeline?.at(-1)?.at || run.sentAt))} in this step</span></span>${watch}</div>
    ${live ? `<dl class="wf-facts">
      <dt>Session</dt><dd>${esc(live.title)}</dd>
      <dt>Workspace</dt><dd>${esc(live.workspace || '–')}${run.worktree?.branch ? ` <span class="dim">· ${esc(run.worktree.branch)}</span>` : ''}</dd>
      <dt>Now</dt><dd>${live.state === 'working' ? `<span class="word working">Working</span>${live.tool ? ` · ${esc(live.tool)}` : ''}${live.toolInput ? ` <code>${esc(oneLine(live.toolInput).slice(0, 160))}</code>` : ''}` : live.needsYou ? '<span class="word attn">Needs you</span>' : 'Stopped; reading its result'} <span class="dim">· last activity ${ago(live.updatedAt)} ago</span></dd>
      ${S.orca.stats?.agents[live.agentId]?.tokens != null ? `<dt>Model</dt><dd>${esc(S.orca.stats.agents[live.agentId].model || '–')}</dd><dt>Used</dt><dd>${short(S.orca.stats.agents[live.agentId].tokens)} tokens · ${bytes(S.orca.stats.agents[live.agentId].memory)} · ${percent(S.orca.stats.agents[live.agentId].cpu)} CPU</dd>` : ''}
    </dl>` : ''}
    ${run.problem ? `<div class="reported"><b>You reported</b> <span class="dim">${ago(run.problem.at)} ago · sent to the builder</span><p>${esc(run.problem.text)}</p></div>` : ''}
    ${live?.message ? `<div class="review-say">${esc(live.message)}</div>` : ''}
    ${steps}${trouble}
  </div>`;
}

// Runs the user folded down to their header and progress line. Kept across reloads.
const wfMin = new Set(JSON.parse(localStorage.getItem('deck-wf-min') || '[]'));
function foldRun(id, fold = !wfMin.has(id)) {
  if (fold) wfMin.add(id);
  else wfMin.delete(id);
  localStorage.setItem('deck-wf-min', JSON.stringify([...wfMin]));
  renderWorkflows();
}

/** How one piece of a split is doing, for its row on the parent's card: [state class, words]. */
function pieceState(piece) {
  const own = piece.options?.pipeline && pipePieceState(piece);
  if (own) return own;
  if (piece.pr?.state === 'MERGED') return ['ok', 'merged'];
  if (piece.stage === 'done') return ['ok', piece.pr?.state === 'CLOSED' ? 'closed, not merged' : 'ready for review'];
  if (piece.stage === 'cancelled') return ['wait', 'cancelled'];
  if (piece.stage === 'failed') return ['bad', 'failed'];
  if (piece.stage === 'merge') return piece.merge?.gaveUp ? ['you', 'needs fixing by you'] : ['ok', 'ready for review, waiting for the merge'];
  if (piece.stage === 'waiting') return ['wait', (piece.after || []).length && !piece.force ? `waits for piece ${piece.after.map((other) => other.split('-p').at(-1)).join(' and ')} to be ready` : 'waits for room'];
  if (WF_YOU.includes(piece.stage)) return ['you', { manual: 'your manual test', plan: 'plan to approve', reconsider: 'reconsider the approach' }[piece.stage] || 'has questions'];
  const node = WF_NODES.find(([, stages]) => stages.includes(piece.stage));
  return ['run', `${(node?.[0] || piece.stage).toLowerCase()}${['review', 'fix'].includes(piece.stage) ? ` · round ${piece.round}` : ''}`];
}

/** The steps of a piece as small boxes: done, now, or not yet. */
function pieceSteps(piece) {
  if (piece.options?.pipeline) return pipePieceSteps(piece);
  const stage = ['cancelled', 'failed'].includes(piece.stage) ? piece.lastStage : piece.stage;
  const node = WF_NODES.findIndex(([, stages]) => stages.includes(stage));
  const steps = WF_NODES.length - 1;
  const at = stage === 'done' ? steps : node < 0 ? 0 : node - (node >= 7 ? 1 : 0);
  const now = WF_YOU.includes(piece.stage) ? 'y' : ['waiting', 'cancelled', 'failed'].includes(piece.stage) ? '' : 'n';
  return `<span class="sp-steps" aria-hidden="true">${Array.from({ length: steps }, (_, index) => `<i class="${index < at ? 'd' : index === at ? now : ''}"></i>`).join('')}</span>`;
}

/** A pull request's number from its link, for short labels. */
const prNumber = (url) => `#${String(url).split('/').pop()}`;

/**
 * The order to merge a split's pull requests in: each after the ones it needs, so after the one it is stacked
 * on. Shown as soon as any piece has a pull request; it says when every piece is ready.
 */
function mergeOrderHtml(pieces) {
  const order = pieces.filter((piece) => piece.pr?.url && piece.stage !== 'cancelled').sort((a, b) => a.parent.index - b.parent.index);
  if (!order.length) return '';
  const live = pieces.filter((piece) => piece.stage !== 'cancelled');
  const ready = live.filter((piece) => piece.stage === 'done' || piece.pr?.state === 'MERGED').length;
  const all = ready === live.length;
  const next = order.find((piece) => piece.pr.state !== 'MERGED' && piece.pr.state !== 'CLOSED');
  const stacked = order.some((piece) => piece.stackOn);
  const rows = order.map((piece, at) => {
    const merged = piece.pr.state === 'MERGED';
    const state = merged ? ['ok', 'merged'] : piece.pr.state === 'CLOSED' ? ['bad', 'closed'] : piece.stage === 'done' ? [piece === next ? 'you' : 'ok', piece === next ? 'merge next' : 'ready'] : ['run', 'not ready yet'];
    // Once the piece it is stacked on is merged, GitHub moves its base to main (when that branch is deleted).
    const under = piece.stackOn && pieces.find((other) => other.id === piece.stackOn.id);
    const base = !piece.stackOn ? 'base: main' : under?.pr?.state === 'MERGED' ? `base: main, once piece ${piece.stackOn.index} merged` : `base: piece ${piece.stackOn.index}'s branch`;
    return `<li class="mo-row${merged ? ' merged' : ''}${piece === next && all ? ' next' : ''}"><span class="sp-n">${at + 1}</span><a href="${esc(piece.pr.url)}" target="_blank" rel="noopener">${esc(prNumber(piece.pr.url))}</a><span class="mo-title">${esc(piece.title)}</span><span class="dim mo-base">${esc(base)}</span><span class="sp-state ${state[0]}">${state[1]}</span></li>`;
  }).join('');
  return `<div class="mo">
    <div class="mo-head"><b>Merge order</b><span class="${all ? 'word good' : 'dim'}">${all ? (next ? 'Every piece is ready: merge from the top' : 'All merged') : `${ready} of ${live.length} pieces ready for review`}</span></div>
    <ol class="mo-list">${rows}</ol>
    ${stacked ? '<p class="dim mo-note">Merge each one only after the one above it. When a pull request is merged and its branch deleted, GitHub moves the next one\'s base to main by itself. If you squash merge, rebase the next branch onto main first (<code>git rebase --onto origin/main &lt;old base branch&gt; &lt;branch&gt;</code>) so it does not show the earlier commits again.</p>' : ''}
  </div>`;
}

/** A run that was split: it builds nothing itself and shows its pieces. */
function wfParentCard(run) {
  const id = esc(run.id);
  const min = wfMin.has(run.id);
  const pieces = S.workflows.filter((item) => item.parent?.id === run.id).sort((a, b) => a.parent.index - b.parent.index);
  const total = run.split?.pieces.length || pieces.length;
  const merged = pieces.filter((piece) => piece.pr?.state === 'MERGED').length;
  const ended = ['done', 'cancelled'].includes(run.stage);
  const percent = total ? Math.round((merged / total) * 100) : 0;
  const tokens = pieces.reduce((sum, piece) => sum + (piece.tokens || 0), run.tokens || 0);
  const rows = pieces.map((piece) => {
    const [state, words] = pieceState(piece);
    return `<li class="sp-row"><span class="sp-n">${piece.parent.index}</span>
      <div><div class="sp-line"><b>${esc(piece.title)}</b>${piece.pr ? `<a class="tag info" href="${esc(piece.pr.url)}" target="_blank" rel="noopener">pull request</a>` : ''}${piece.ticket && piece.ticket.key !== run.ticket?.key ? `<a class="tag info" href="${esc(piece.ticket.url)}" target="_blank" rel="noopener">${esc(piece.ticket.key)}</a>` : ''}</div>
      ${piece.summary ? `<div class="sp-scope">${esc(piece.summary)}</div>` : ''}
      <div class="sp-sub">${pieceSteps(piece)}<span class="sp-state ${state}">${esc(words)}</span>${piece.stackOn ? ` <span class="sp-dep" title="Its branch was cut from piece ${piece.stackOn.index}'s, and its pull request's base is that branch">· stacked on ${piece.stackOn.index}</span>` : piece.worktree ? ' <span class="dim">· on main</span>' : ''}</div></div>
      <span class="sp-acts"><button class="btn quiet" data-show-run="${esc(piece.id)}">Show run</button></span></li>`;
  }).join('');
  return `<div class="wf-head" data-fold="${id}" title="${min ? 'Show this run' : 'Minimize this run'}">
      <button class="wf-min" aria-expanded="${!min}" aria-label="${min ? 'Show' : 'Minimize'} ${esc(run.title)}">${min ? '▸' : '▾'}</button>
      <div class="item-title">${esc(run.title)}</div>
      <span class="tag warn" title="This task was split. Each piece is a run of its own, with its own branch and pull request.">split · ${total} pieces</span>
      ${run.project ? `<span class="tag" title="The Orca project this run works in">${esc(run.project.name)}</span>` : ''}
      ${run.home ? `<span class="tag" title="The whole task's worktree in Orca, on branch ${esc(run.home.branch || '')}. Each piece's worktree sits under it there; open it in Orca to give instructions about the whole task.">${esc(run.home.name)}</span>` : ''}
      ${run.ticket ? `<a class="tag info" href="${esc(run.ticket.url)}" target="_blank" rel="noopener">${esc(run.ticket.key)}</a>` : ''}
      <span class="spacer"></span>
      <button class="btn quiet" data-record="${id}" title="The run's record: a file per step and each agent's transcript">Record</button>
      <button class="btn quiet" data-wf="${ended ? 'remove' : 'cancel'}" data-id="${id}" title="${ended ? 'Removes this card; the pieces stay' : 'Cancels every piece that is not finished'}">${ended ? 'Remove' : 'Cancel all'}</button>${!ended && run.options?.pipeline && merged ? `<button class="btn quiet" data-dl="cleanup" data-id="${id}" title="Cancels the request: open pieces stop, and merged pieces are removed with revert pull requests">Cancel and remove merged pieces</button>` : ''}
    </div>
    <div class="progress ${run.stage === 'done' ? 'done' : run.stage === 'cancelled' ? 'stopped' : 'running'}">
      <div class="progress-text"><b>${merged} of ${total}</b><span>pieces merged</span><span class="dim">${run.stage === 'done' ? 'Finished' : run.stage === 'cancelled' ? 'Cancelled' : `${pieces.filter((piece) => pieceState(piece)[0] === 'run').length} at work · ${pieces.filter((piece) => piece.stage === 'waiting').length} waiting`}${tokens ? ` · ${short(tokens)} tokens` : ''}</span></div>
      <div class="bar" role="progressbar" aria-valuemin="0" aria-valuemax="${total}" aria-valuenow="${merged}" aria-label="Pieces merged"><i style="width:${percent}%"></i></div>
    </div>
    ${min ? '' : `${orchestratorBox(run)}<ol class="sp-list">${rows || '<li class="dim">The pieces were removed.</li>'}</ol>
    ${mergeOrderHtml(pieces)}
    ${run.split?.plan ? `<details class="wf-log" data-keep="plan:${id}"${S.open.has(`plan:${run.id}`) ? ' open' : ''}><summary>The plan</summary><p class="sp-plan">${esc(run.split.plan)}</p></details>` : ''}
    <details class="wf-log" data-keep="log:${id}"${S.open.has(`log:${run.id}`) ? ' open' : ''}><summary>History (${run.log.length})</summary><ul>${[...run.log].reverse().map((entry) => `<li><span class="dim">${esc(when(entry.at))}</span> ${esc(entry.text)}</li>`).join('')}</ul></details>`}`;
}

// ---- the orchestrator: one agent per workflow the user talks to ------------------

const ORCH_STATE = { asleep: ['', 'Starts when you write to it'], working: ['working', 'Working'], idle: ['good', 'Ready'], 'needs-you': ['attn', 'Needs you in Orca'] };
const ORCH_ROLES = { user: 'You', orchestrator: 'Orchestrator', deck: 'Quarterdeck', understand: 'First agent', tester: 'Acceptance tester', builder: 'Builder', reviewer: 'Bug hunter', fixer: 'Fixer', finisher: 'Finisher', prfixer: 'PR fixer' };
const ORCH_DO = { answer: 'Answer the questions', 'plan-approve': 'Approve the plan', 'plan-change': 'Ask for a change to the plan', 'change-spec': 'Change the spec', 'split-approve': 'Accept the split', 'keep-whole': 'Keep it as one task', 'start-piece': 'Start this piece now', 'report-problem': 'Send a problem to the builder', 'create-pr': 'Open the pull request', 'skip-manual': 'Skip manual testing and open the pull request', 'another-round': 'Run one more bug hunt', 'finish-as-is': 'Finish it as it is', resume: 'Resume with more budget', cancel: 'Cancel the run' };
const orchDrafts = new Map(); // run id -> what is being written; a card is drawn again every second
const chatSeen = new Map(); // run id -> messages shown, to follow new ones

function orchestratorBox(run) {
  const orch = run.orchestrator;
  if (!orch || ['done', 'cancelled'].includes(run.stage) && !orch.chat.length) return '';
  const id = esc(run.id);
  const over = ['done', 'cancelled'].includes(run.stage);
  const [dot, word] = orch.starting ? ['working', 'Starting'] : over ? ['', 'Ended with the workflow'] : ORCH_STATE[orch.state];
  const messages = orch.chat.map((entry) => {
    const piece = entry.run && S.workflows.find((item) => item.id === entry.run)?.parent?.index;
    return `<li class="orc-msg ${entry.from === 'user' ? 'me' : entry.from === 'orchestrator' ? 'it' : 'other'}"><div class="orc-who">${esc(ORCH_ROLES[entry.from] || entry.from)}${piece ? ` · piece ${piece}` : ''} <span class="dim">${esc(when(entry.at))}</span></div>${entry.from === 'orchestrator' ? `<div class="orc-text md">${renderMarkdown(entry.text)}</div>` : `<div class="orc-text plain">${esc(entry.text)}</div>`}</li>`;
  }).join('');
  const requests = over ? '' : orch.requests.map((item) => `<div class="orc-ask"><div><b>${esc(ORCH_DO[item.name] || item.name)}</b> <span class="dim">· ${esc(item.title)}</span>${item.text ? `<p>${esc(item.text)}</p>` : ''}</div>
      <span class="orc-acts"><button class="btn primary" data-orch-decide="accept" data-id="${id}" data-request="${esc(item.id)}">Accept</button><button class="btn" data-orch-decide="dismiss" data-id="${id}" data-request="${esc(item.id)}">Dismiss</button></span></div>`).join('');
  return `<section class="orc" aria-label="Orchestrator">
    <div class="orc-head"><span class="dot ${dot}${dot === 'working' ? ' pulse' : ''}"></span><b>Orchestrator</b><span class="dim">${word}${orch.state === 'working' && orch.tool ? ` · ${esc(orch.tool)}` : ''}</span><span class="spacer"></span>${orch.agentId ? `<button class="btn quiet" data-focus="${esc(orch.agentId)}">Open in Orca</button>` : ''}</div>
    ${messages ? `<ol class="orc-log" data-chat="${id}" data-count="${orch.chat.at(-1)?.at || 0}" tabindex="0" aria-label="Messages">${messages}</ol>` : over ? '' : `<p class="dim orc-hint">Knows the whole workflow and its agents. Ask how it is going, or say which agent should do what.</p>`}
    ${orch.error ? `<div class="error">It could not start: ${esc(orch.error)}</div>` : ''}${requests}
    ${over ? '' : `<form class="orc-form" data-form="wf-orch" data-id="${id}"><textarea name="message" rows="1" aria-label="Message to the orchestrator" placeholder="${run.stage === 'parent' ? 'Tell piece 2 to keep the old API' : 'Tell the builder to keep the old API'}" data-shots="orch:${id}" data-orch-draft="${id}">${esc(orchDrafts.get(run.id) || '')}</textarea>${micHtml(`orch:${id}`)}<button class="btn primary">Send</button></form>${shotsHtml(`orch:${run.id}`)}`}
  </section>`;
}

/** Keeps each conversation at its newest message, unless the user scrolled up to read. */
function scrollChats() {
  for (const log of document.querySelectorAll('[data-chat]')) {
    if (!log.clientHeight || chatSeen.get(log) === log.dataset.count) continue;
    chatSeen.set(log, log.dataset.count);
    log.scrollTop = log.scrollHeight;
  }
}

document.addEventListener('input', (event) => {
  const field = event.target;
  if (!field.dataset?.orchDraft) return;
  orchDrafts.set(field.dataset.orchDraft, field.value);
});
// Enter sends, Shift+Enter starts a new line, as in any chat. Not while an input method is composing.
document.addEventListener('keydown', (event) => {
  if (event.key !== 'Enter' || event.shiftKey || event.isComposing || !event.target.dataset?.orchDraft) return;
  event.preventDefault();
  if (event.target.value.trim()) event.target.form.requestSubmit();
});
document.addEventListener('click', (event) => {
  const button = event.target.closest('[data-orch-decide]');
  if (!button) return;
  const accept = button.dataset.orchDecide === 'accept';
  button.disabled = true;
  act('orchestrator.decide', { id: button.dataset.id, request: button.dataset.request, accept }, accept ? 'Done' : 'Dismissed').then(() => {
    button.disabled = false;
    readLive();
  });
});

function wfCard(run) {
  if (run.split && run.stage !== 'split' && S.workflows.some((item) => item.parent?.id === run.id) || run.stage === 'parent') return wfParentCard(run);
  const id = esc(run.id);
  const ended = ['done', 'cancelled', 'failed'].includes(run.stage);
  const min = wfMin.has(run.id);
  // For the bar and the graph, a split to decide on sits where questions do; a piece that has not started has neither.
  const view = run.stage === 'split' ? { ...run, stage: 'questions' } : run;
  const waiting = run.stage === 'waiting';
  return `<div class="wf-head" data-fold="${id}" title="${min ? 'Show this run' : 'Minimize this run'}">
      <button class="wf-min" aria-expanded="${!min}" aria-label="${min ? 'Show' : 'Minimize'} ${esc(run.title)}">${min ? '▸' : '▾'}</button>
      <div class="item-title">${esc(run.title)}</div>
      ${run.parent ? `<button class="tag warn sp-of" data-show-run="${esc(run.parent.id)}" title="One piece of a task that was split. Shows the whole task and its orchestrator.">piece ${run.parent.index} of ${run.parent.total} · ${esc(run.parent.title)}</button>` : ''}
      ${run.stackOn ? `<a class="tag warn" href="${esc(run.stackOn.pr)}" target="_blank" rel="noopener" title="This branch was cut from piece ${run.stackOn.index}'s branch ${esc(run.stackOn.branch)}, and its pull request is stacked on that one">stacked on ${esc(prNumber(run.stackOn.pr))}</a>` : ''}
      ${run.project ? `<span class="tag" title="The Orca project this run works in">${esc(run.project.name)}</span>` : ''}
      ${run.pr ? `<a class="tag info" href="${esc(run.pr.url)}" target="_blank" rel="noopener">pull request${run.pr.state === 'MERGED' ? ' · merged' : ''}</a>` : ''}
      ${riskTag(run)}
      ${run.ticket ? `<a class="tag info" href="${esc(run.ticket.url)}" target="_blank" rel="noopener">${esc(run.ticket.key)}</a>` : ''}
      ${run.worktree ? `<span class="tag">${esc(run.worktree.branch)}</span>` : ''}
      ${run.options?.agent ? `<span class="tag" title="The agent and model every step of this run uses">${esc(harnessList().find((item) => item.id === run.options.agent)?.name || run.options.agent)}${run.options.model ? ` · ${esc(modelName(run.options.model))}` : ''}</span>` : ''}
      <span class="spacer"></span>
      <button class="btn quiet" data-record="${id}" title="The run's record: a file per step, the reviews and each agent's transcript. Kept after the run is removed.">Record</button>
      <button class="btn quiet" data-wf="${ended ? 'remove' : 'cancel'}" data-id="${id}"${ended ? ' title="Removes this card. Its record stays under Records."' : ''}>${ended ? 'Remove' : 'Cancel'}</button>
    </div>
    ${waiting ? `<div class="progress you"><div class="progress-text"><b>0%</b><span>Not started</span><span class="dim">${esc(pieceState(run)[1])}</span></div><div class="bar"><i style="width:0%"></i></div></div>` : wfProgress(view)}
    ${min ? '' : wfCardBody(run, id, view)}`;
}

function wfCardBody(run, id, view = run) {
  return `${run.stage === 'waiting' ? '' : wfStepper(view)}
    ${wfNow(run)}
    ${orchestratorBox(run)}
    <details class="wf-log" data-keep="log:${id}"${S.open.has(`log:${run.id}`) ? ' open' : ''}><summary>History (${run.log.length})</summary><ul>${[...run.log].reverse().map((entry) => `<li><span class="dim">${esc(when(entry.at))}</span> ${esc(entry.text)}</li>`).join('')}</ul></details>`;
}

/** Each run keeps its own element, so typing in one run's form survives updates to the others. */
// Runs are grouped: ongoing first, then finished, then cancelled. Each group folds, and a long one
// shows its first few runs until the user asks for the rest. Kept across reloads.
const WF_GROUPS = [
  { key: 'ongoing', title: 'Ongoing', open: true },
  { key: 'finished', title: 'Finished', open: false },
  { key: 'cancelled', title: 'Cancelled', open: false },
];
const WF_SHOWN = 6;
const wfGroupOf = (run) => (run.stage === 'done' ? 'finished' : run.stage === 'cancelled' ? 'cancelled' : 'ongoing');
let wfGroups = {};
try { wfGroups = JSON.parse(localStorage.getItem('deck-wf-groups')) || {}; } catch {}
const saveWfGroups = () => { try { localStorage.setItem('deck-wf-groups', JSON.stringify(wfGroups)); } catch {} };
let wfProject = '';
try { wfProject = localStorage.getItem('deck-wf-project') || ''; } catch {}
document.addEventListener('click', (event) => {
  const button = event.target.closest('[data-wf-project]');
  if (!button) return;
  wfProject = button.dataset.wfProject;
  try { localStorage.setItem('deck-wf-project', wfProject); } catch {}
  renderWorkflows();
});
const groupOpen = (group) => wfGroups[group.key]?.open ?? group.open;

function wfGroupBox(list, group) {
  let box = list.querySelector(`:scope > [data-group="${group.key}"]`);
  if (!box) {
    box = document.createElement('details');
    box.className = 'wf-group';
    box.dataset.group = group.key;
    box.open = groupOpen(group);
    box.innerHTML = '<summary></summary><div class="wf-group-list"></div><button type="button" class="btn quiet wf-more" data-wf-more hidden></button>';
    list.append(box);
  }
  return box;
}

function renderWorkflows() {
  drawRunners();
  const list = $('#wfList');
  const wanted = new Set(S.workflows.map((run) => run.id));
  for (const element of [...list.querySelectorAll('.wf[data-run]')]) if (!wanted.has(element.dataset.run)) element.remove();
  const newest = (a, b) => (b.updatedAt || 0) - (a.updatedAt || 0);
  // A split task's pieces stay right under it, in its group, whatever state each piece is in.
  const ids = new Set(S.workflows.map((run) => run.id));
  const piecesOf = (run) => S.workflows.filter((item) => item.parent?.id === run.id).sort((a, b) => a.parent.index - b.parent.index);
  const allTops = S.workflows.filter((run) => !ids.has(run.parent?.id));
  // One project's workflows, or all of them; the choice shows once runs span more than one project.
  const counts = new Map();
  for (const run of allTops) if (run.project?.remote) counts.set(run.project.remote, { name: run.project.name, count: (counts.get(run.project.remote)?.count || 0) + 1 });
  if (wfProject && !counts.has(wfProject)) wfProject = '';
  let filter = list.querySelector(':scope > .wf-filter');
  if (!filter) {
    filter = document.createElement('div');
    filter.className = 'seg wf-filter';
    filter.setAttribute('role', 'tablist');
    list.prepend(filter);
  }
  filter.hidden = counts.size < 2;
  setHtml(filter, [['', 'All projects', allTops.length], ...[...counts].map(([remote, item]) => [remote, item.name, item.count])].map(([remote, name, count]) => `<button type="button" role="tab" data-wf-project="${esc(remote)}" aria-selected="${remote === wfProject}">${esc(name)} ${count}</button>`).join(''));
  const tops = allTops.filter((run) => !wfProject || run.project?.remote === wfProject);
  for (const group of WF_GROUPS) {
    let runs = tops.filter((run) => wfGroupOf(run) === group.key);
    if (group.key !== 'ongoing') runs = runs.sort(newest);
    const box = wfGroupBox(list, group);
    box.hidden = !runs.length;
    const all = wfGroups[group.key]?.all;
    const shown = (all ? runs : runs.slice(0, WF_SHOWN)).flatMap((run) => [run, ...piecesOf(run)]);
    const needYou = runs.flatMap((run) => [run, ...piecesOf(run)]).filter((run) => [...WF_YOU, 'failed'].includes(run.stage)).length;
    setHtml(box.querySelector('summary'), `<span class="wf-group-title">${group.title}</span> <span class="wf-group-count">${runs.length}</span>${group.key === 'ongoing' && needYou ? ` <span class="tag warn">${needYou} need${needYou === 1 ? 's' : ''} you</span>` : ''}`);
    const inner = box.querySelector('.wf-group-list');
    const keep = new Set(shown.map((run) => run.id));
    for (const element of [...inner.children]) if (!keep.has(element.dataset.run)) element.remove();
    shown.forEach((run, index) => {
      let element = list.querySelector(`.wf[data-run="${CSS.escape(run.id)}"]`);
      if (!element) {
        element = document.createElement('div');
        element.className = 'wf';
        element.dataset.run = run.id;
      }
      element.classList.toggle('wf-piece', ids.has(run.parent?.id));
      if (inner.children[index] !== element) inner.insertBefore(element, inner.children[index] || null);
      setHtml(element, wfCard(run));
    });
    const more = box.querySelector('[data-wf-more]');
    more.hidden = runs.length <= WF_SHOWN;
    more.textContent = all ? 'Show fewer' : `Show ${runs.length - WF_SHOWN} more`;
  }
  list.hidden = !S.workflows.length || wfView !== 'list';
  renderBoard(tops);
  renderTree();
  scrollChats();
  askNewQuestions();
}

// ---- the board: every run in one of five plain columns ------------------------
// The workflow has many steps; the board folds them into the usual stages of
// software work, so it reads at a glance. A split task is one card for all its pieces.

let wfView = ['board', 'tree'].includes(localStorage.getItem('deck-wf-view')) ? localStorage.getItem('deck-wf-view') : 'list';
const TB_DONE_SHOWN = 8;
const TB_NEEDS_YOU = new Set(['questions', 'plan', 'split', 'manual', 'reconsider', 'failed']);
const tbSeen = new Map(); // where each card was in the last drawing, and which ones are marked as just moved
let tbStale = false; // a mark counted down since the last drawing

function moveLine({ from, to, back }, label = '') {
  const word = (stage) => esc(TB_WORDS[stage] || stage);
  return `<span class="tb-move${back ? ' tb-back' : ''}">${esc(label)}${back ? `Back to ${word(to)} (from ${word(from)})` : `${word(from)} → ${word(to)}`}</span>`;
}

function boardCard({ run, pieces, stage, current, move, moved }) {
  const failed = run.stage === 'failed' || pieces.some((piece) => piece.stage === 'failed');
  const needsYou = TB_NEEDS_YOU.has(run.stage) || run.stuck || run.merge?.gaveUp || run.merge?.reapprove || pieces.some((piece) => TB_NEEDS_YOU.has(piece.stage) || piece.stuck);
  const done = pieces.filter((piece) => piece.stage === 'done').length;
  const words = failed ? `Failed while ${(TB_WORDS[stage] || stage).toLowerCase()}` : pieces.length ? `${done} of ${pieces.length} pieces done` : run.stuck ? 'Agent seems stuck' : TB_WORDS[stage] || stage;
  const pr = run.pr ? `<a class="tag info" href="${esc(run.pr.url)}" target="_blank" rel="noopener">#${esc(String(run.pr.url).split('/').pop())}${run.pr.state === 'MERGED' ? ' merged' : ''}</a>` : '';
  const dots = pieces.length ? `<div class="tb-dots">${pieces.map((piece) => `<span class="tb-dot ${piece.stage === 'done' ? 'good' : piece.stage === 'failed' ? 'bad' : TB_NEEDS_YOU.has(piece.stage) ? 'attn' : ['cancelled'].includes(piece.stage) ? '' : 'working'}" title="${esc(`${piece.parent.index}. ${piece.title}: ${TB_WORDS[piece.stage] || piece.stage}`)}"></span>`).join('')}</div>` : '';
  const justMoved = tbSeen.get(run.id)?.left > 0;
  const age = current && !failed && stage !== 'done' ? `${ago(current.since)} in this step` : ago(run.updatedAt || run.createdAt);
  return `<button type="button" class="tb-card${needsYou ? ' attn' : ''}${failed ? ' bad' : ''}${justMoved ? ' moved' : ''}" data-tb-run="${esc(run.id)}" title="Show this run">
    <span class="tb-title">${esc(run.title)}</span>
    <span class="tb-state">${needsYou && !failed ? '<span class="tb-flag">Needs you</span>' : ''}${esc(words)}${justMoved ? '<span class="tag tb-now">Just moved</span>' : ''}</span>
    ${move ? moveLine(move) : ''}${moved ? moveLine(moved.move, `Piece ${moved.piece.parent.index}: `) : ''}
    ${dots}
    <span class="tb-meta">${riskTag(run)}${run.project?.name ? `<span>${esc(run.project.name)}</span>` : ''}${run.ticket ? `<span>${esc(run.ticket.key)}</span>` : ''}${pr}<span class="dim">${age}</span></span>
  </button>`;
}

function renderBoard(tops) {
  const board = $('#wfBoard');
  for (const button of document.querySelectorAll('[data-wf-view]')) button.setAttribute('aria-selected', String(button.dataset.wfView === wfView));
  board.hidden = wfView !== 'board' || !S.workflows.length;
  tbStale = false;
  if (board.hidden) return tbSeen.clear();
  const piecesOf = (run) => S.workflows.filter((item) => item.parent?.id === run.id).sort((a, b) => a.parent.index - b.parent.index);
  const cards = tops.filter((run) => run.stage !== 'cancelled').map((run) => {
    const pieces = piecesOf(run);
    return { run, pieces, stage: pieces.length ? parentStage(run, pieces) : boardStage(run), ...cardSteps(run, pieces) };
  });
  trackMoves(tbSeen, cards.map((card) => ({ id: card.run.id, at: card.current?.at })));
  const cancelled = tops.length - cards.length;
  const columns = TB_COLUMNS.map((column) => {
    let list = cards.filter((card) => column.stages.includes(card.stage)).sort((a, b) => (b.run.updatedAt || 0) - (a.run.updatedAt || 0));
    const total = list.length;
    if (column.key === 'done' && !S.tbAllDone) list = list.slice(0, TB_DONE_SHOWN);
    const more = column.key === 'done' && total > TB_DONE_SHOWN ? `<button type="button" class="btn quiet tb-more" data-tb-more>${S.tbAllDone ? 'Show fewer' : `Show ${total - TB_DONE_SHOWN} more`}</button>` : '';
    return `<section class="tb-col tb-${column.key}"><h3>${column.title} <span class="tb-count">${total}</span></h3>
      <div class="tb-cards">${list.map(boardCard).join('') || '<p class="tb-empty">Nothing here</p>'}${more}</div></section>`;
  });
  const focused = board.contains(document.activeElement) && document.activeElement.dataset.tbRun;
  setHtml(board, `<div class="tb-cols">${columns.join('')}</div>${cancelled ? `<p class="dim tb-foot">${plural(cancelled, 'cancelled run')} not shown. Switch to List to see ${cancelled === 1 ? 'it' : 'them'}.</p>` : ''}`);
  // Drawing again replaces the cards; keep the keyboard on the one it was on.
  if (focused && !board.contains(document.activeElement)) board.querySelector(`[data-tb-run="${CSS.escape(focused)}"]`)?.focus({ preventScroll: true });
}

// ---- the worktrees: every project's worktrees as a tree -----------------------------

const TREE_SECONDS = 10;
let treeAll = localStorage.getItem('deck-tree-all') === '1';
const treeShut = new Set(JSON.parse(localStorage.getItem('deck-tree-shut') || '[]')); // folded projects and worktrees
const treeMore = new Set(); // worktrees whose every session is shown
const TREE_DOT = { attn: 'attn', bad: 'bad', working: 'working pulse', good: 'good', idle: 'open', quiet: '' };
const PR_TONE = { merged: 'good', closed: 'bad', open: 'info', draft: '' };
const CHECK_WORD = { success: ['good', 'checks pass'], failure: ['bad', 'checks fail'], pending: ['warn', 'checks running'] };

/** A worktree's sessions, in one cell: the one that matters most, and how many more there are. */
function treeSessions(node) {
  if (!node.agents.length) return '<span class="dim">–</span>';
  const rank = (agent) => (needsYou(agent) ? 2 : agent.state === 'working' ? 1 : 0);
  const sorted = [...node.agents].sort((a, b) => rank(b) - rank(a));
  const open = treeMore.has(node.id);
  const rows = (open ? sorted : sorted.slice(0, 1)).map((agent) => {
    const word = needsYou(agent) ? 'Needs you' : agent.state === 'working' ? agent.tool || 'Working' : 'Idle';
    const role = agent.role ? ORCH_ROLES[agent.role] || agent.role : agent.agent || 'Agent';
    const model = S.orca.stats?.agents[agent.id]?.model;
    const about = `${role}: ${agent.title}\n${word}${model ? ` · ${modelName(model)}` : ''} · ${ago(agent.stateStartedAt)}\nOpen in Orca`;
    return `<button type="button" class="wt-agent" data-focus="${esc(agent.id)}" title="${esc(about)}"><b>${esc(role)}</b> <span>${esc(agent.title)}</span></button>`;
  });
  const more = sorted.length > 1 ? `<button type="button" class="wt-more" data-tree-more="${esc(node.id)}" aria-expanded="${open}" title="${open ? 'Show one session' : `Show all ${sorted.length} sessions`}">${open ? 'less' : `+${sorted.length - 1}`}</button>` : '';
  return `<div class="wt-agents">${rows.join('')}</div>${more}`;
}

function treeNode(node) {
  const shut = treeShut.has(node.id);
  const inside = node.inside;
  const run = node.run && node.run.stage !== 'cancelled' ? node.run : null;
  const since = run && !['done', 'failed'].includes(run.stage) && !run.orchestrator?.requests?.length ? run.timeline?.at(-1)?.at : null;
  const checks = node.pr && ['open', 'draft'].includes(node.pr.state) && CHECK_WORD[node.pr.checks];
  const fold = node.children.length
    ? `<button type="button" class="wt-fold" data-tree-fold="${esc(node.id)}" aria-expanded="${!shut}" aria-label="${shut ? 'Show' : 'Hide'} the ${inside.total} inside ${esc(node.name)}">${shut ? '▸' : '▾'}</button>`
    : '';
  const name = node.worktree
    ? `<button type="button" class="wt-name" data-worktree="${esc(node.id)}" title="${esc(`${node.name}\nBranch: ${node.branch || 'none'}\n${node.worktree.path}\nOpen in Orca`)}">${esc(node.name)}</button>`
    : `<span class="wt-name" title="${esc(`${node.name}\nNo worktree yet`)}">${esc(node.name)}</span>`;
  const folded = shut && inside.total ? `<span class="wt-in">${inside.total} inside${inside.attn ? ` · <b class="word attn">${inside.attn} need${inside.attn === 1 ? 's' : ''} you</b>` : ''}${inside.working ? ` · ${inside.working} working` : ''}</span>` : '';
  return `<li class="wt-node wt-${node.state}">
    <div class="wt-row">
      <div class="wt-title">${fold}${run?.parent ? `<span class="wt-n" title="Piece ${run.parent.index} of ${run.parent.total}">${run.parent.index}</span>` : ''}${name}${folded}</div>
      <div class="wt-status"><span class="dot ${node.state === 'idle' && !node.agents.length ? '' : TREE_DOT[node.state]}"></span><span class="wt-state" title="${esc(node.words)}">${esc(node.words)}</span>${since ? `<span class="wt-ago">${ago(since)}</span>` : ''}</div>
      <div class="wt-session">${treeSessions(node)}</div>
      <div class="wt-pr">${node.pr ? `<a class="tag ${PR_TONE[node.pr.state] ?? 'info'}" href="${esc(node.pr.url)}" target="_blank" rel="noopener">#${esc(node.pr.number)} ${esc(node.pr.state)}</a>${checks ? `<span class="word ${checks[0]}">${checks[1]}</span>` : ''}` : '<span class="dim">–</span>'}</div>
      <div class="wt-act">${run ? `<button type="button" class="btn quiet" data-tb-run="${esc(run.id)}">Show run</button>` : ''}</div>
    </div>
    ${node.children.length && !shut ? `<ul class="wt-kids">${node.children.map(treeNode).join('')}</ul>` : ''}
  </li>`;
}

function renderTree() {
  const box = $('#wfTree');
  box.hidden = wfView !== 'tree';
  if (box.hidden) return;
  if (!S.orca.at) return setHtml(box, '<div class="empty">Loading worktrees…</div>');
  const groups = buildTree({ worktrees: S.orca.worktrees, agents: S.orca.agents, runs: S.workflows, repos: S.orca.repos, all: treeAll });
  const hidden = groups.reduce((sum, group) => sum + group.hidden, 0);
  const shown = groups.filter((group) => group.nodes.length);
  setHtml(box, `${S.orca.error ? `<div class="error">Orca: ${esc(S.orca.error)}</div>` : ''}
    <div class="wt-bar"><div class="seg" role="tablist" aria-label="Which worktrees"><button type="button" role="tab" data-tree-all="0" aria-selected="${!treeAll}">Active</button><button type="button" role="tab" data-tree-all="1" aria-selected="${treeAll}">All</button></div>
      <span class="dim">${hidden ? `${plural(hidden, 'worktree')} with nothing going on not shown` : ''}</span></div>
    ${shown.map((group) => `<section class="wt-group"><h3><button type="button" class="wt-fold" data-tree-fold="repo:${esc(group.id)}" aria-expanded="${!treeShut.has(`repo:${group.id}`)}">${treeShut.has(`repo:${group.id}`) ? '▸' : '▾'} ${esc(group.name)}</button><span class="tb-count">${group.total}</span></h3>
      ${treeShut.has(`repo:${group.id}`) ? '' : `<div class="wt-row wt-head" aria-hidden="true"><span>Worktree</span><span>Status</span><span>Session</span><span>Pull request</span><span></span></div><ul class="wt-tree">${group.nodes.map(treeNode).join('')}</ul>`}</section>`).join('') || `<div class="empty">${S.orca.worktrees.length ? 'Nothing is going on in any worktree.' : 'Orca lists no worktrees.'}</div>`}`);
}

document.addEventListener('click', (event) => {
  const fold = event.target.closest('[data-tree-fold]');
  const all = event.target.closest('[data-tree-all]');
  const more = event.target.closest('[data-tree-more]');
  const open = event.target.closest('[data-worktree]');
  if (open) return act('worktree.open', { id: open.dataset.worktree }, 'Shown in Orca');
  if (fold) {
    const key = fold.dataset.treeFold;
    if (!treeShut.delete(key)) treeShut.add(key);
    localStorage.setItem('deck-tree-shut', JSON.stringify([...treeShut]));
  } else if (more) {
    if (!treeMore.delete(more.dataset.treeMore)) treeMore.add(more.dataset.treeMore);
  } else if (all) {
    treeAll = all.dataset.treeAll === '1';
    localStorage.setItem('deck-tree-all', treeAll ? '1' : '0');
  } else return;
  renderTree();
});

document.addEventListener('click', (event) => {
  const view = event.target.closest('[data-wf-view]');
  if (view) {
    wfView = view.dataset.wfView;
    localStorage.setItem('deck-wf-view', wfView);
    if (wfView === 'tree') refresh('agents'); // the worktrees come with the agents
    return renderWorkflows();
  }
  if (event.target.closest('[data-tb-more]')) {
    S.tbAllDone = !S.tbAllDone;
    return renderWorkflows();
  }
  const card = event.target.closest('[data-tb-run]');
  if (!card || event.target.closest('a')) return;
  // The card opens the run itself, in the list where every detail and action is.
  wfView = 'list';
  localStorage.setItem('deck-wf-view', wfView);
  renderWorkflows();
  showRun(card.dataset.tbRun);
});

document.addEventListener('toggle', (event) => {
  const box = event.target.closest?.('.wf-group');
  if (event.target !== box) return;
  wfGroups[box.dataset.group] = { ...wfGroups[box.dataset.group], open: box.open };
  saveWfGroups();
}, true);

document.addEventListener('click', (event) => {
  const more = event.target.closest('[data-wf-more]');
  if (!more) return;
  const key = more.closest('.wf-group').dataset.group;
  wfGroups[key] = { ...wfGroups[key], all: !wfGroups[key]?.all };
  saveWfGroups();
  renderWorkflows();
});

// ---- refresh ---------------------------------------------------------------

function render() {
  const prs = S.github.prs.filter(needsMe).length;
  const mine = prs + S.workflows.filter(runNeedsMe).length;
  document.title = `${mine ? `(${mine}) ` : ''}Quarterdeck`;
  // Leave the lists alone while the user is selecting text to copy.
  if (!getSelection().isCollapsed) return;
  renderWorkflows();
  renderPrs();
  renderLoop();
  renderRunning();
  renderAgents();
  renderJira();
  const waiting = S.orca.agents.filter(needsYou).length;
  const working = S.orca.agents.filter((agent) => agent.state === 'working').length;
  $('#summary').textContent = S.github.at || S.orca.at ? `${plural(prs, 'pull request')} need you · ${plural(waiting, 'agent')} waiting on you · ${working} working` : '';
  for (const board of Object.keys(BOARDS)) renderFreshness(board);
}

function renderFreshness(board) {
  const { source } = BOARDS[board];
  const text = S.busy.has(source) ? 'Refreshing…' : S[source].at ? `Updated ${ago(S[source].at)} ago` : '';
  document.querySelector(`[data-fresh="${board}"]`).textContent = text;
}

const reading = {};
/** Reads one board's data now. A read already under way is not started twice. */
function refresh(board) {
  const { source } = BOARDS[board];
  if (reading[source]) return reading[source];
  S.busy.add(source);
  renderFreshness(board);
  reading[source] = api('/api/refresh', { source, eventsFrom: S.events.length, range: S.jiraRange })
    .then((data) => {
      S[source] = data[source];
      if (data.discarded) S.discarded = new Set(data.discarded);
      if (data.events) S.events.push(...data.events);
    })
    .catch((error) => {
      S[source] = { ...S[source], error: error.message, at: Date.now() };
    })
    .finally(() => {
      delete reading[source];
      S.busy.delete(source);
      render();
    });
  return reading[source];
}

const autoLabel = (seconds) => (seconds === 0 ? 'Auto refresh: off' : `Auto refresh: ${seconds < 60 ? `${seconds} sec` : `${seconds / 60} min`}`);

function setUpRefreshControls() {
  try {
    Object.assign(S.auto, JSON.parse(localStorage.getItem('deck-auto') || '{}'));
  } catch {
    /* private mode */
  }
  for (const [board, { choices }] of Object.entries(BOARDS)) {
    if (!choices.includes(S.auto[board])) S.auto[board] = board === 'jira' ? 300 : 60;
    document.querySelector(`.refresh[data-board="${board}"]`).innerHTML = `<span data-fresh="${board}"></span>
      <select data-auto="${board}" aria-label="Auto refresh interval">${choices.map((seconds) => `<option value="${seconds}"${seconds === S.auto[board] ? ' selected' : ''}>${autoLabel(seconds)}</option>`).join('')}</select>
      <button class="btn" data-refresh="${board}">Refresh</button>`;
  }
}

/** Reads running reviews and workflow runs. Cheap: the server answers from what it already has. */
async function readLive() {
  try {
    const before = JSON.stringify([S.reviews, S.workflows, S.loop]);
    const posted = (list) => list.filter((review) => ['posted', 'fixed', 'unfixed'].includes(review.status)).length;
    const { reviews, workflows, reviewLoop, delivery, speech } = await api('/api/live', {});
    setDictation(speech?.enabled);
    const stopped = !!delivery?.stopped;
    if (JSON.stringify([reviews, workflows, reviewLoop]) === before && stopped === !!S.deliveryStopped) return;
    S.deliveryStopped = stopped;
    document.querySelector('[data-pipeline]')?.classList.toggle('stopped', stopped);
    // A review that was just posted changes the pull request, so read GitHub again.
    if (posted(reviews) > posted(S.reviews)) refresh('prs');
    S.reviews = reviews;
    S.workflows = workflows;
    S.loop = reviewLoop;
    render();
  } catch {
    /* the next tick tries again */
  }
}

// One clock: refreshes each board when its data is older than its interval.
// A hidden tab refreshes only the pull requests, which its title counts; the rest catches up when it is looked at again.
function tick() {
  if (!document.hidden && countDown(tbSeen)) tbStale = true;
  // Running steps show a clock; keep it counting between reads. A "Just moved" mark has to end on time too.
  if (!document.hidden && getSelection().isCollapsed && (tbStale || S.workflows.some((run) => run.live))) renderWorkflows();
  // Drawn again, not only counted: a job may have ended while text was selected, when render() does nothing.
  if (!document.hidden && getSelection().isCollapsed) {
    renderRunning();
    renderPrTabs();
  }
  for (const [board, { source }] of Object.entries(BOARDS)) {
    renderFreshness(board);
    // The Worktrees view shows what each agent does now, so it is read more often while it is open.
    const seconds = board === 'agents' && wfView === 'tree' && S.auto[board] ? Math.min(S.auto[board], TREE_SECONDS) : S.auto[board];
    // Browsers wake a hidden tab about once a minute. Data a moment too young then would wait a whole minute more.
    const slack = document.hidden ? 3000 : 0;
    if ((!document.hidden || board === 'prs') && seconds > 0 && Date.now() - S[source].at >= seconds * 1000 - slack) refresh(board);
  }
}

// ---- pictures in answers ---------------------------------------------------
// A picture pasted or dropped into a text box is saved by the server; the agent
// is given the file's path with the text and opens it itself.

const shots = new Map(); // text box key -> [{ path, url, name }]

function shotsHtml(key) {
  const list = shots.get(key) || [];
  return `<div class="shots" data-shots-for="${esc(key)}">${list
    .map((shot, index) => `<span class="shot"><img src="${esc(shot.url)}" alt="${esc(shot.name)}"><button type="button" class="shot-x" data-shot-remove="${esc(key)}" data-index="${index}" aria-label="Remove ${esc(shot.name)}">✕</button></span>`)
    .join('')}</div>`;
}
function drawShots(key) {
  const holder = document.querySelector(`[data-shots-for="${CSS.escape(key)}"]`);
  const question = holder?.closest('.q');
  if (holder) holder.outerHTML = shotsHtml(key);
  if (question) drawWillSend(question);
}
/** A text box's text (or `text` in its place), with the paths of its pictures added for the agent. */
function withShots(field, text = field.value) {
  const list = shots.get(field.dataset.shots) || [];
  if (!list.length) return text;
  return `${text.trim()}\n\nAttached pictures (open each one with your Read tool):\n${list.map((shot) => `- ${shot.path}`).join('\n')}`;
}

async function attach(field, files) {
  const key = field.dataset.shots;
  for (const file of files) {
    try {
      const data = await new Promise((resolve, reject) => {
        const reader = new FileReader();
        reader.onload = () => resolve(String(reader.result).split(',')[1]);
        reader.onerror = () => reject(new Error('Could not read the picture'));
        reader.readAsDataURL(file);
      });
      const { path } = await api('/api/attach', { type: file.type, data });
      shots.set(key, [...(shots.get(key) || []), { path, url: URL.createObjectURL(file), name: file.name || 'pasted picture' }]);
      drawShots(key);
    } catch (error) {
      toast(error.message, true);
    }
  }
}
const pictures = (transfer) => [...(transfer?.files || [])].filter((file) => file.type.startsWith('image/'));

initDictation(api);

document.addEventListener('paste', (event) => {
  const field = event.target.closest?.('textarea[data-shots]');
  const files = pictures(event.clipboardData);
  if (!field || !files.length) return;
  event.preventDefault();
  attach(field, files);
});
document.addEventListener('dragover', (event) => {
  if (event.target.closest?.('textarea[data-shots]')) event.preventDefault();
});
document.addEventListener('drop', (event) => {
  const field = event.target.closest?.('textarea[data-shots]');
  const files = pictures(event.dataTransfer);
  if (!field || !files.length) return;
  event.preventDefault();
  attach(field, files);
});

// ---- dialogs ---------------------------------------------------------------

const wfDrafts = new Map(); // answers so far, one { picked, text } per question, kept if the pop-up is closed before sending
const wfAsked = new Set(); // question rounds that already popped up on their own

/** One question of the pop-up: its options, if it has any, and a box for the user's own words. */
function questionHtml(question, index, key, draft) {
  // Runs saved before questions had options hold plain strings.
  const { text, multiple, options } = typeof question === 'string' ? { text: question, multiple: false, options: [] } : question;
  const rows = options.map((option) => `<label class="q-opt"><input type="${multiple ? 'checkbox' : 'radio'}" name="pick-${index}" value="${esc(option.label)}"${option.recommended ? ' data-recommended' : ''}${draft?.picked.includes(option.label) ? ' checked' : ''}><span class="q-label">${esc(option.label)}</span>${option.recommended ? '<span class="tag good">Recommended</span>' : ''}</label>`).join('');
  return `<div class="q"${multiple ? ' data-multiple' : ''}>
    <label for="q-${index}" id="q-text-${index}">${index + 1}. ${esc(text)}</label>
    ${options.length ? `<div class="q-hint">${multiple ? 'Pick any' : 'Pick one'}${multiple ? '' : '<button type="button" class="q-clear" data-clear-pick>Clear</button>'}</div><div class="q-opts" role="${multiple ? 'group' : 'radiogroup'}" aria-labelledby="q-text-${index}">${rows}</div>` : ''}
    <textarea id="q-${index}" name="answer" rows="2"${options.length ? ` placeholder="${multiple ? 'Add another answer' : 'Type a different answer'}"` : ''} data-shots="${esc(`${key}:${index}`)}">${esc(draft?.text || '')}</textarea>${micHtml(`answer:${key}:${index}`)}${shotsHtml(`${key}:${index}`)}
    <div class="q-send"></div>
  </div>`;
}

const pickedIn = (question) => [...question.querySelectorAll('input:checked')].map((input) => input.value);
/** What a question's picks and typed text add up to: typed text replaces a single pick and joins several. */
function answerOf(question) {
  const typed = question.querySelector('[name=answer]').value.trim();
  const picked = pickedIn(question);
  return 'multiple' in question.dataset ? [...picked, typed].filter(Boolean).join('; ') : typed || picked[0] || '';
}
const recommendedOf = (question) => [...question.querySelectorAll('input[data-recommended]')].map((input) => input.value).join('; ');

/** Says under a question what goes to the agent, and offers Clear while a single pick is set. */
function drawWillSend(question) {
  const count = (shots.get(question.querySelector('[name=answer]').dataset.shots) || []).length;
  const parts = [answerOf(question), count ? plural(count, 'picture') : ''].filter(Boolean);
  question.querySelector('.q-send').textContent = `Will send: ${parts.join(' + ') || 'nothing, left to the agent'}`;
  const clear = question.querySelector('[data-clear-pick]');
  if (clear) clear.hidden = !pickedIn(question).length;
}

/** The questions of a run, in a pop-up. When it opens by itself, no option gets the focus: a key typed elsewhere would pick it. */
function openQuestions(run, byItself = false) {
  const round = run.rounds.at(-1);
  const key = `${run.id}:${run.rounds.length}`;
  const draft = wfDrafts.get(key) || [];
  dialog.className = 'wide';
  dialog.innerHTML = `<form data-form="wf-answer" data-id="${esc(run.id)}" data-draft="${esc(key)}">
    <h2 tabindex="-1">Questions before building</h2>
    <p class="dim">${esc(run.title)}</p>
    ${round.questions.map((question, index) => questionHtml(question, index, key, draft[index])).join('')}
    <div class="foot"><span class="dim">Leave one empty and the agent uses its judgement. Paste or drop pictures into any answer.</span><button type="button" class="btn" data-close>Later</button>${round.questions.some((question) => question.options?.some((option) => option.recommended)) ? '<button class="btn" data-go-recommended title="Sends the recommended options only, without your picks, text and pictures">Go with recommended options</button>' : ''}<button class="btn primary">Send answers</button></div>
  </form>`;
  dialog.querySelectorAll('.q').forEach(drawWillSend);
  dialog.showModal();
  dialog.querySelector(byItself ? 'h2' : '.q input, .q textarea')?.focus();
}

// ---- the split of a task, to edit and decide on ----

let splitEdit = null; // { id, pieces, editing, subtasks }: the split as changed in the open pop-up

/** Drops piece `number` (from 1), or with `into` joins it into the piece above. Later pieces move up, and what waited on it follows. */
function splitWithout(pieces, number, into = false) {
  const renumber = (old) => (old < number ? old : old === number ? (into ? number - 1 : null) : old - 1);
  const result = pieces.filter((_, index) => index + 1 !== number).map((piece) => ({ ...piece }));
  result.forEach((piece, index) => {
    piece.after = [...new Set(piece.after.map(renumber))].filter((other) => other && other <= index).sort((a, b) => a - b);
  });
  if (into) {
    const gone = pieces[number - 1];
    const kept = result[number - 2];
    kept.summary = [kept.summary, gone.summary].filter(Boolean).join(' ');
    kept.spec = `${kept.spec}\n\n## Also: ${gone.title}\n\n${gone.spec}`;
    kept.files = [...new Set([...kept.files, ...gone.files])];
    kept.after = [...new Set([...kept.after, ...gone.after.map(renumber)])].filter((other) => other && other < number - 1).sort((a, b) => a - b);
  }
  return result;
}

function splitHtml(run) {
  const { pieces, editing, subtasks } = splitEdit;
  const rows = pieces.map((piece, index) => {
    const number = index + 1;
    const dep = piece.after.length ? `<span class="sp-dep">after ${piece.after.join(', ')}</span>` : '<span class="sp-free">free</span>';
    if (editing === index) {
      return `<li class="sp-row"><span class="sp-n">${number}</span><div class="sp-edit">
        <label for="sp-title">Title</label><input id="sp-title" name="title" value="${esc(piece.title)}" maxlength="80">
        <label for="sp-summary">What it delivers</label><textarea id="sp-summary" name="summary" rows="2">${esc(piece.summary)}</textarea>
        ${index ? `<label for="sp-after">Starts after these pieces are merged <span class="dim">(numbers, or empty to start right away)</span></label><input id="sp-after" name="after" value="${piece.after.join(', ')}" inputmode="numeric" placeholder="for example 1">` : ''}
        <label for="sp-spec">Spec for its builder</label><textarea id="sp-spec" name="spec" rows="8">${esc(piece.spec)}</textarea>
      </div><span class="sp-acts"><button type="button" class="btn" data-split="done">Done</button></span></li>`;
    }
    return `<li class="sp-row"><span class="sp-n">${number}</span>
      <div><div class="sp-line"><b>${esc(piece.title)}</b>${dep}</div>
      ${piece.summary ? `<div class="sp-scope">${esc(piece.summary)}</div>` : ''}
      <div class="sp-sub">${esc([piece.branch, ...piece.files.slice(0, 4)].join(' · '))}${piece.files.length > 4 ? ` · +${piece.files.length - 4} more` : ''}</div></div>
      <span class="sp-acts"><button type="button" class="btn quiet" data-split="edit" data-index="${index}" title="Change the title, scope or spec">Edit</button>${index ? `<button type="button" class="btn quiet" data-split="join" data-index="${index}" title="Join into the piece above" aria-label="Join piece ${number} into piece ${number - 1}">⇡</button>` : ''}<button type="button" class="btn quiet" data-split="drop" data-index="${index}" title="Drop this piece: it will not be built" aria-label="Drop piece ${number}">✕</button></span></li>`;
  }).join('');
  const free = pieces.filter((piece) => !piece.after.length).length;
  return `<form data-form="wf-split" data-id="${esc(run.id)}">
    <h2>Split into ${pieces.length} piece${pieces.length === 1 ? '' : 's'}?</h2>
    <p class="dim">${esc(run.title)}</p>
    ${run.split.plan ? `<details><summary>Why split, and the plan</summary><p class="sp-plan">${esc(run.split.plan)}</p></details>` : ''}
    <p class="sp-note">Each piece becomes a run of its own with its own branch and pull request. A piece marked <span class="sp-free">free</span> starts right away; one marked <span class="sp-dep">after</span> waits until the piece it names is ready for review, then starts on top of its branch, and its pull request is stacked on that one. When all are ready you get the order to merge them in.</p>
    <ol class="sp-list">${rows}</ol>
    ${run.ticket ? `<label class="check"><input type="checkbox" name="subtasks"${subtasks ? ' checked' : ''}> <span>Create a Jira sub-task under ${esc(run.ticket.key)} for each piece</span></label>` : ''}
    <div class="sp-foot"><span class="dim">${pieces.length < 2 ? 'One piece is not a split.' : `${free} start${free === 1 ? 's' : ''} now, ${pieces.length - free} stack${pieces.length - free === 1 ? 's' : ''} on an earlier piece.`}</span><button type="button" class="btn" data-close>Later</button><button type="button" class="btn" data-split="whole">Keep as one task</button><button class="btn primary"${pieces.length < 2 || editing != null ? ' disabled' : ''}>Split into ${pieces.length} runs</button></div>
  </form>`;
}

/** A proposed split, in a pop-up: change it, then split or keep the task whole. */
function openSplit(run) {
  if (splitEdit?.id !== run.id) splitEdit = { id: run.id, pieces: run.split.pieces.map((piece) => ({ ...piece, after: [...piece.after], files: [...piece.files] })), editing: null, subtasks: !!run.ticket };
  dialog.className = 'wide';
  dialog.innerHTML = splitHtml(run);
  if (!dialog.open) dialog.showModal();
}

dialog.addEventListener('click', (event) => {
  const button = event.target.closest('[data-split]');
  const form = button?.closest('form[data-form="wf-split"]');
  if (!form || !splitEdit) return;
  const run = S.workflows.find((item) => item.id === form.dataset.id);
  if (!run) return;
  const index = Number(button.dataset.index);
  splitEdit.subtasks = !!form.querySelector('[name=subtasks]')?.checked;
  if (button.dataset.split === 'whole') {
    button.disabled = true;
    return act('workflow.keepWhole', { id: run.id }, 'Kept as one task; the agent is writing the spec').then((ok) => {
      button.disabled = false;
      if (!ok) return;
      splitEdit = null;
      dialog.close();
      readLive();
    });
  }
  if (button.dataset.split === 'edit') splitEdit.editing = index;
  if (button.dataset.split === 'done') {
    const piece = splitEdit.pieces[splitEdit.editing];
    const value = (name) => form.querySelector(`[name=${name}]`)?.value.trim();
    if (!value('title') || !value('spec')) return toast('A piece needs a title and a spec', true);
    Object.assign(piece, { title: value('title'), summary: value('summary') || '', spec: value('spec') });
    if (splitEdit.editing > 0) piece.after = [...new Set((value('after') || '').split(/[^0-9]+/).filter(Boolean).map(Number))].filter((other) => other >= 1 && other <= splitEdit.editing).sort((a, b) => a - b);
    splitEdit.editing = null;
  }
  if (button.dataset.split === 'drop') splitEdit.pieces = splitWithout(splitEdit.pieces, index + 1);
  if (button.dataset.split === 'join') splitEdit.pieces = splitWithout(splitEdit.pieces, index + 1, true);
  if (['drop', 'join'].includes(button.dataset.split)) splitEdit.editing = null;
  openSplit(run);
});

/** Pops up a new round of questions once, unless another pop-up is open. */
function askNewQuestions() {
  if (dialog.open) return;
  for (const run of S.workflows) {
    if (run.stage === 'split' && !wfAsked.has(`${run.id}:split`)) {
      wfAsked.add(`${run.id}:split`);
      return openSplit(run);
    }
    const key = `${run.id}:${run.rounds?.length}`;
    if (run.stage !== 'questions' || wfAsked.has(key)) continue;
    wfAsked.add(key);
    return openQuestions(run, true);
  }
}

dialog.addEventListener('input', (event) => {
  const form = event.target.closest('form[data-draft]');
  if (!form) return;
  const questions = [...form.querySelectorAll('.q')];
  wfDrafts.set(form.dataset.draft, questions.map((question) => ({ picked: pickedIn(question), text: question.querySelector('[name=answer]').value })));
  questions.forEach(drawWillSend);
});
dialog.addEventListener('click', (event) => {
  const question = event.target.closest('[data-clear-pick]')?.closest('.q');
  if (!question) return;
  const input = question.querySelector('input:checked');
  input.checked = false;
  input.focus();
  input.dispatchEvent(new Event('input', { bubbles: true }));
});
// Enter on an option would send the whole form with the other questions still open.
dialog.addEventListener('keydown', (event) => {
  if (event.key === 'Enter' && event.target.matches('.q input')) event.preventDefault();
});
dialog.addEventListener('close', () => {
  dialog.className = '';
});

const prByKey = (key) => S.github.prs.find((pr) => pr.key === key);

function openApprove(pr) {
  const warnings = [];
  const open = pr.threadStats.open + pr.threadStats.replied;
  if (open) warnings.push(`${plural(open, 'comment')} from you not resolved`);
  if (pr.commitsSince.length) warnings.push(`${plural(pr.commitsSince.length, 'new commit')} since your review`);
  if (pr.checks === 'FAILURE' || pr.checks === 'ERROR') warnings.push('CI is failing');
  if (pr.isDraft) warnings.push('it is a draft');
  dialog.innerHTML = `<form data-form="approve" data-key="${esc(pr.key)}">
    <h2>Approve this pull request?</h2>
    <p>${esc(pr.title)} <span class="dim">· ${esc(pr.repo.split('/')[1])} #${pr.number}</span></p>
    ${warnings.length ? `<div class="error">Check first: ${esc(warnings.join(', '))}.</div>` : ''}
    <label for="approveBody">Comment (optional)</label>
    <textarea id="approveBody" name="body"></textarea>
    <div class="foot"><button type="button" class="btn" data-close>Cancel</button><button class="btn primary">Approve on GitHub</button></div>
  </form>`;
  dialog.showModal();
}

/** Confirms starting an agent that runs the /review-pr skill. */
function openFix(pr) {
  const flags = ['conflicts', 'ci', 'comments'].filter((flag) => pr.fix[flag]);
  const detail = { conflicts: 'Merge the base branch in and resolve the conflicts', ci: 'Find why the checks fail, fix the cause, push and wait for green', comments: `Fix or answer ${plural(pr.fix.comments, 'unresolved review thread')}, and resolve the ones it fixed` };
  dialog.innerHTML = `<form data-form="fix" data-key="${esc(pr.key)}">
    <h2>${esc(fixLabel(pr))}?</h2>
    <p>${esc(pr.title)} <span class="dim">· ${esc(pr.repo.split('/')[1])} #${pr.number}</span></p>
    <div class="plan">An agent runs <code>/fix-pr</code> in the Orca workspace on <code>${esc(pr.branch)}</code> (created if there is none) and pushes to the pull request:
      <ul>${flags.map((flag) => `<li>${esc(detail[flag])}</li>`).join('')}</ul>
      It does not merge or mark the pull request ready. The session closes itself when nothing is left to fix.</div>
    ${runnerFields('this fix')}
    ${queueNote()}<div class="foot"><button type="button" class="btn" data-close>Cancel</button><button class="btn primary">${loopOn() ? 'Add to queue' : 'Start'}</button></div>
  </form>`;
  dialog.showModal();
}

async function openReview(pr) {
  dialog.innerHTML = `<form data-form="review" data-key="${esc(pr.key)}">
    <h2>${pr.myReview ? 'Re-review' : 'Review'} with /review-pr?</h2>
    <p>${esc(pr.title)} <span class="dim">· ${esc(pr.repo.split('/')[1])} #${pr.number}</span></p>
    <p class="plan" id="reviewPlan">Finding the skill…</p>
    ${runnerFields('this review')}
    <label class="check"><input type="checkbox" name="dryRun"> Dry run: show the findings, post nothing</label>
    ${queueNote()}<div class="foot"><button type="button" class="btn" data-close>Cancel</button><button class="btn primary" disabled>${loopOn() ? 'Add to queue' : 'Start review'}</button></div>
  </form>`;
  dialog.showModal();
  await showReviewPlan();
}

/** "Review a pull request": any open pull request in an Orca project, picked by project and number. */
function openReviewAny() {
  const projects = (S.orca.projects || []).filter((item) => /^github\.com\/[\w.-]+\/[\w.-]+$/.test(item.remote || ''));
  if (!projects.length) return toast('Orca has no project with a GitHub remote', true);
  let saved = null;
  try { saved = localStorage.getItem('deck-review-project'); } catch {}
  const chosen = projects.find((item) => item.remote === saved) || projects.find((item) => item.default) || projects[0];
  dialog.innerHTML = `<form data-form="review" data-key="">
    <h2>Review a pull request</h2>
    <p class="dim">Any open pull request, also one you were not asked to review.</p>
    <label class="pr-link">Link<input name="reviewLink" type="url" placeholder="https://github.com/owner/repo/pull/1234" autocomplete="off"></label>
    <p class="dim pr-or">Paste the link, or pick the project and type the number.</p>
    <div class="runner"><label>Project<select name="reviewRepo">${projects.map((item) => `<option value="${esc(item.remote.replace('github.com/', ''))}"${item === chosen ? ' selected' : ''}>${esc(item.name)} <span>(${esc(item.remote.replace('github.com/', ''))})</span></option>`).join('')}</select></label>
      <label>Pull request #<input name="reviewNumber" inputmode="numeric" pattern="[0-9]*" placeholder="1234" autocomplete="off" required></label></div>
    <p class="plan dim" id="reviewPlan">Type the pull request number.</p>
    <p id="explainerLink" hidden><button type="button" class="linkish" data-explainer="">Open explainer</button></p>
    ${runnerFields('this review')}
    <label class="check"><input type="checkbox" name="dryRun"> Dry run: show the findings, post nothing</label>
    ${queueNote()}<div class="foot"><button type="button" class="btn" data-close>Cancel</button><button type="button" class="btn" data-explain-any title="Write a short explainer of this pull request with the agent above">Explain</button><button class="btn primary" disabled>${loopOn() ? 'Add to queue' : 'Start review'}</button></div>
  </form>`;
  dialog.showModal();
  dialog.querySelector('[name="reviewLink"]').focus();
}

// ---- PR explainer ------------------------------------------------------------
// One agent writes a short Markdown explainer of a pull request; it is read here and may be posted.

/** "owner/repo#123" as the little a dialog needs, for a pull request that is not on the lists. */
const prFromKey = (key, title) => {
  const [repo, number] = key.split('#');
  return { key, repo, number: Number(number), title: title || `${repo}#${number}` };
};

/** Confirms starting the agent that writes the explainer, with the agent and model picker. */
function openExplain(pr) {
  const update = !!explainerOf(pr);
  dialog.className = '';
  dialog.innerHTML = `<form data-form="explain" data-key="${esc(pr.key)}">
    <h2>${update ? 'Update the explainer?' : 'Explain with an agent?'}</h2>
    <p>${esc(pr.title)} <span class="dim">· ${esc(pr.repo.split('/')[1])} #${pr.number}</span></p>
    <div class="plan">An agent in the pull request's worktree (created if there is none) reads the change and writes one short Markdown explainer: a summary, a reading order, diagrams, the tricky parts and how to try it. It changes no code and posts nothing. The session closes itself when the file is written.${update ? ' The previous explainer stays readable until the new one replaces it.' : ''}</div>
    ${runnerFields('this explainer')}
    ${queueNote()}<div class="foot"><button type="button" class="btn" data-close>Cancel</button><button class="btn primary">${loopOn() ? 'Add to queue' : update ? 'Update' : 'Explain'}</button></div>
  </form>`;
  if (!dialog.open) dialog.showModal();
}

const posted = new Map(); // key -> when this page last posted its explainer

/** The button in the explainer that writes it again; disabled while an agent already works on the pull request. */
function updateButton(key, title, cls, label) {
  const busy = S.reviews.find((review) => review.key === key && review.status === 'running');
  const queued = (S.loop?.queue || []).some((job) => job.key === key && job.kind === 'explain');
  if (busy?.kind === 'explain' || queued) return `<button type="button" class="${cls}" disabled>${queued ? 'Update queued' : 'Updating…'}</button>`;
  return `<button type="button" class="${cls}" data-explain="${esc(key)}" data-title="${esc(title)}"${busy ? ' disabled title="An agent is already working on this pull request"' : ''}>${label}</button>`;
}

/** Shows the explainer of a pull request, rendered, with Post to PR and Re-explain; an out-of-date one offers Update explainer at the top. */
async function openExplainer(key) {
  const explainer = await act('pr.explainer', { key });
  if (!explainer) return;
  const pr = prByKey(key) || prFromKey(key, explainer.title);
  dialog.className = 'wide';
  dialog.innerHTML = `<div class="explainer" data-key="${esc(key)}">
    <h2>${esc(pr.title)} <span class="dim">#${pr.number}</span>${explainer.stale ? ` ${tag('warn', 'out of date', 'New commits since the explainer was written')}` : ''}</h2>
    <p class="dim">Written ${ago(explainer.at)} ago${posted.has(key) ? ` · Posted ${when(posted.get(key))}` : ''}</p>
    ${explainer.stale ? `<div class="stale-note"><span>The pull request has new commits since this explainer was written. This is the previous one.</span>${updateButton(key, pr.title, 'btn primary', 'Update explainer')}</div>` : ''}
    <div class="md">${renderMarkdown(explainer.markdown)}</div>
    <div class="foot"><button type="button" class="btn" data-close>Close</button>${explainer.stale ? '' : updateButton(key, pr.title, 'btn', 'Re-explain')}<button type="button" class="btn${explainer.stale ? '' : ' primary'}" data-explain-post="${esc(key)}">Post to PR</button></div>
  </div>`;
  if (!dialog.open) dialog.showModal();
  drawMermaid(dialog.querySelector('.md'));
}

/** Asks before posting: only Confirm posts, and each confirm posts one new comment. */
function openExplainPost(key) {
  const [repo, number] = key.split('#');
  dialog.className = '';
  dialog.innerHTML = `<form data-form="explain-post" data-key="${esc(key)}">
    <h2>Post to PR?</h2>
    <p>Post this explainer as a comment on ${esc(repo)}#${esc(number)}? Everyone on the pull request will see it.</p>
    <div class="foot"><button type="button" class="btn" data-explainer="${esc(key)}">Cancel</button><button class="btn primary">Confirm</button></div>
  </form>`;
}

/**
 * A small Markdown renderer: headings, lists (one level of nesting), paragraphs, links (http and
 * https only), bold, italic, inline code, fenced code, quotes and pipe tables. All text goes through esc(),
 * so no HTML from the file reaches the page. HTML comments, such as the head marker, are dropped.
 */
function renderMarkdown(markdown) {
  const lines = String(markdown).replace(/\r\n?/g, '\n').replace(/<!--[\s\S]*?-->/g, '').split('\n');
  const LIST = /^(\s*)([-*+]|\d+[.)])\s+(.*)$/;
  const TABLE_SEP = /^\s*\|?(\s*:?-+:?\s*\|)+\s*(:?-+:?)?\s*$/;
  const cells = (row) => row.trim().replace(/^\|/, '').replace(/\|$/, '').split('|').map((cell) => cell.trim());
  let html = '';
  const para = [];
  const flush = () => {
    if (para.length) html += `<p>${mdInline(para.join(' '))}</p>`;
    para.length = 0;
  };
  for (let i = 0; i < lines.length; ) {
    const line = lines[i];
    let match;
    if ((match = /^\s*(`{3,}|~{3,})\s*([\w-]*)/.exec(line))) {
      flush();
      const body = [];
      for (i += 1; i < lines.length && !lines[i].trim().startsWith(match[1]); i += 1) body.push(lines[i]);
      i += 1;
      const code = esc(body.join('\n'));
      html += match[2].toLowerCase() === 'mermaid' ? `<div class="mermaid-block"><pre><code>${code}</code></pre></div>` : `<pre><code>${code}</code></pre>`;
    } else if ((match = /^(#{1,6})\s+(.*?)\s*#*\s*$/.exec(line))) {
      flush();
      html += `<h${match[1].length}>${mdInline(match[2])}</h${match[1].length}>`;
      i += 1;
    } else if (LIST.test(line)) {
      flush();
      const items = [];
      for (; i < lines.length && (LIST.test(lines[i]) || (items.length && /^\s{2,}\S/.test(lines[i]))); i += 1) {
        const item = LIST.exec(lines[i]);
        if (item) items.push({ indent: item[1].length, ordered: /\d/.test(item[2]), text: item[3] });
        else items[items.length - 1].text += ` ${lines[i].trim()}`;
      }
      html += mdList(items);
    } else if (line.includes('|') && TABLE_SEP.test(lines[i + 1] || '')) {
      flush();
      const head = cells(line);
      const rows = [];
      for (i += 2; i < lines.length && lines[i].includes('|') && lines[i].trim(); i += 1) rows.push(cells(lines[i]));
      html += `<div class="md-table"><table>${head.some(Boolean) ? `<thead><tr>${head.map((cell) => `<th>${mdInline(cell)}</th>`).join('')}</tr></thead>` : ''}<tbody>${rows.map((row) => `<tr>${row.map((cell) => `<td>${mdInline(cell)}</td>`).join('')}</tr>`).join('')}</tbody></table></div>`;
    } else if (/^\s*>/.test(line)) {
      flush();
      const quote = [];
      for (; i < lines.length && /^\s*>/.test(lines[i]); i += 1) quote.push(lines[i].replace(/^\s*>\s?/, ''));
      html += `<blockquote>${renderMarkdown(quote.join('\n'))}</blockquote>`;
    } else if (!line.trim()) {
      flush();
      i += 1;
    } else {
      para.push(line.trim());
      i += 1;
    }
  }
  flush();
  return html;
}

/** A list with one level of nesting: an item indented past the first one belongs to the item above. */
function mdList(items) {
  const base = items[0].indent;
  const top = [];
  for (const item of items) {
    if (item.indent >= base + 2 && top.length) (top[top.length - 1].kids ||= []).push(item);
    else top.push(item);
  }
  const draw = (list) => {
    const name = list[0].ordered ? 'ol' : 'ul';
    return `<${name}>${list
      .map((item) => {
        const task = /^\[( |x|X)\]\s+(.*)$/.exec(item.text);
        const body = task ? `<span class="md-task${task[1] === ' ' ? '' : ' done'}" aria-hidden="true"></span>${mdInline(task[2])}` : mdInline(item.text);
        return `<li${task ? ' class="md-task-item"' : ''}>${body}${item.kids ? draw(item.kids) : ''}</li>`;
      })
      .join('')}</${name}>`;
  };
  return draw(top);
}

/** Inline Markdown on one escaped line: code, links, bold and italic. */
function mdInline(text) {
  return String(text)
    .split(/(`[^`]+`)/)
    .map((part) => {
      if (/^`[^`]+`$/.test(part)) return `<code>${esc(part.slice(1, -1))}</code>`;
      const links = [];
      let html = esc(part).replace(/\[([^\]]+)\]\((https?:\/\/[^\s)]+)\)/g, (_, label, url) => {
        links.push(`<a href="${url}" target="_blank" rel="noopener">${label}</a>`);
        return `\u0000${links.length - 1}\u0000`;
      });
      html = html
        .replace(/\*\*([^*]+)\*\*/g, '<strong>$1</strong>')
        .replace(/(^|[^*\w])\*([^*\s][^*]*?)\*(?!\w)/g, '$1<em>$2</em>')
        .replace(/(^|[^\w])_([^_\s][^_]*?)_(?!\w)/g, '$1<em>$2</em>');
      return html.replace(/\u0000(\d+)\u0000/g, (_, index) => links[Number(index)]);
    })
    .join('');
}

// Mermaid is loaded from a CDN only when an explainer has a diagram, and only once per page.
const MERMAID_URL = 'https://cdn.jsdelivr.net/npm/mermaid@11/dist/mermaid.esm.min.mjs';
let mermaidLoad = null;
let mermaidRuns = 0;

/** Draws each ```mermaid block; one that cannot be drawn stays as its source with a note. */
async function drawMermaid(root) {
  const blocks = [...(root?.querySelectorAll('.mermaid-block') || [])];
  if (!blocks.length) return;
  const failed = (block) => block.querySelector('.md-note') || block.insertAdjacentHTML('beforeend', '<p class="md-note dim">diagram could not be drawn</p>');
  const chosen = document.documentElement.dataset.theme;
  const dark = chosen ? chosen === 'dark' : matchMedia('(prefers-color-scheme: dark)').matches;
  let mermaid;
  try {
    mermaidLoad ||= import(MERMAID_URL).then((module) => module.default);
    mermaid = await mermaidLoad;
    mermaid.initialize({ startOnLoad: false, securityLevel: 'strict', theme: dark ? 'dark' : 'default' });
  } catch {
    return blocks.forEach(failed);
  }
  for (const block of blocks) {
    try {
      const { svg } = await mermaid.render(`deck-mermaid-${(mermaidRuns += 1)}`, block.querySelector('code').textContent);
      block.innerHTML = svg;
      block.classList.add('drawn');
    } catch {
      failed(block);
    }
  }
}

/** "https://github.com/o/r/pull/12", "github.com/o/r/pull/12/files" or "o/r#12" as { repo, number }. */
function parsePrLink(text) {
  const value = String(text || '').trim();
  const url = value.match(/^(?:https?:\/\/)?(?:www\.)?github\.com\/([\w.-]+\/[\w.-]+)\/pull\/(\d{1,7})(?:[/?#].*)?$/i);
  const short = value.match(/^([\w.-]+\/[\w.-]+)#(\d{1,7})$/);
  const hit = url || short;
  return hit ? { repo: hit[1], number: hit[2] } : null;
}

/** A pasted link fills in the project and the number. */
function reviewLinkChanged(form) {
  const text = form.reviewLink.value.trim();
  if (!text) return;
  const pr = parsePrLink(text);
  const place = $('#reviewPlan');
  if (!pr) {
    form.dataset.key = '';
    form.querySelector('.primary').disabled = true;
    place.className = 'plan dim';
    place.textContent = 'That is not a pull request link. It looks like https://github.com/owner/repo/pull/1234.';
    return;
  }
  const option = [...form.reviewRepo.options].find((item) => item.value.toLowerCase() === pr.repo.toLowerCase());
  if (!option) {
    form.dataset.key = '';
    form.querySelector('.primary').disabled = true;
    place.className = 'error';
    place.textContent = `${pr.repo} is not an Orca project. Add it to Orca first.`;
    return;
  }
  form.reviewRepo.value = option.value;
  form.reviewNumber.value = pr.number;
  reviewAnyChanged(form);
}

let reviewAnyTimer = null;
/** Looks the typed pull request up shortly after typing stops. */
function reviewAnyChanged(form) {
  const number = form.reviewNumber.value.trim().replace(/^#/, '');
  const linked = parsePrLink(form.reviewLink?.value);
  if (linked && (linked.repo.toLowerCase() !== form.reviewRepo.value.toLowerCase() || linked.number !== number)) form.reviewLink.value = '';
  form.querySelector('.primary').disabled = true;
  clearTimeout(reviewAnyTimer);
  if (!/^\d{1,7}$/.test(number)) {
    form.dataset.key = '';
    $('#reviewPlan').className = 'plan dim';
    $('#reviewPlan').textContent = number ? 'A pull request number is digits only.' : 'Type the pull request number.';
    return;
  }
  form.dataset.key = `${form.reviewRepo.value}#${number}`;
  form.dataset.title = '';
  try { localStorage.setItem('deck-review-project', `github.com/${form.reviewRepo.value}`); } catch {}
  $('#reviewPlan').className = 'plan dim';
  $('#reviewPlan').textContent = 'Looking it up on GitHub…';
  reviewAnyTimer = setTimeout(showReviewPlan, 400);
}

async function showReviewPlan() {
  const form = dialog.querySelector('form[data-form="review"]');
  if (!form) return;
  const dryRun = form.dryRun.checked;
  const place = $('#reviewPlan');
  try {
    const key = form.dataset.key;
    const plan = await api('/api/review-plan', { key, dryRun });
    // Typing moved on while this was asked: a newer lookup will answer.
    if (form.dataset.key !== key) return;
    form.dataset.title = plan.title || '';
    place.className = 'plan';
    const which = form.reviewNumber ? `<b>${esc(plan.title)}</b>${plan.isDraft ? ' <span class="dim">(draft)</span>' : ''} <span class="dim">by ${esc(plan.author)}</span><br>` : '';
    place.innerHTML = `${which}An agent in <b>${esc(plan.workspace)}</b> runs<br><code>${esc(plan.prompt)}</code><br>
      <span class="dim">${dryRun ? 'It shows you the review and posts nothing. The session stays open so you can read it.' : `It posts one review with inline comments on GitHub, as a comment. It does not approve${S.loop?.settings?.enabled && S.loop.settings.autoApprove ? '; the review loop approves the pull request if the review finds nothing, CI is green, there are no conflicts and your comments are resolved' : ''}. When the review is posted, the session closes itself in Orca and Claude.`}</span>`;
    form.querySelector('.primary').disabled = false;
  } catch (error) {
    place.className = 'error';
    place.textContent = error.message;
  }
  showExplainerLink(form);
}

/** In "Review a pull request": an Open explainer link once the picked pull request has one. */
async function showExplainerLink(form) {
  const link = form.querySelector('#explainerLink');
  if (!link) return;
  const key = form.dataset.key;
  link.hidden = true;
  if (!key) return;
  const found = await api('/api/action', { type: 'pr.explainer', key }).catch(() => null);
  if (form.dataset.key !== key || !found) return;
  link.querySelector('button').dataset.explainer = key;
  link.hidden = false;
}

document.addEventListener('toggle', (event) => {
  const key = event.target.dataset?.keep;
  if (key) S.open[event.target.open ? 'add' : 'delete'](key);
}, true);

// ---- events ----------------------------------------------------------------

function toggle(key) {
  if (!S.open.delete(key)) S.open.add(key);
  render();
}

document.addEventListener('click', (event) => {
  // A run's header folds and unfolds it; its links and buttons keep their own job.
  const head = event.target.closest('[data-fold]');
  if (head && !event.target.closest('a, button:not(.wf-min)')) return foldRun(head.dataset.fold);
  const target = event.target;
  if (target === dialog || target.closest('[data-close]')) return dialog.close();
  if (target.closest('a')) return;
  const button = target.closest('button');
  if (button?.dataset.wf === 'new') {
    $('#wfNew').hidden = !$('#wfNew').hidden;
    if (!$('#wfNew').hidden) {
      applyProjectDefaults($('#wfNew'));
      $('#wfTask').focus();
    }
    return;
  }
  // "It failed" on a manual test opens the problem form with the test named, ready for what was seen.
  if (button?.dataset.mtFail) {
    const card = button.closest('.wf');
    const run = S.workflows.find((item) => item.id === button.dataset.mtFail);
    const test = run?.checklist[Number(button.dataset.index)];
    const details = card?.querySelector('details[data-problem]');
    const field = details?.querySelector('textarea[name=problem]');
    if (!test || !field) return;
    details.open = true;
    field.value = `Test ${Number(button.dataset.index) + 1} failed: "${test.text}".\nAt step: \nWhat I saw: `;
    field.focus();
    field.setSelectionRange(field.value.indexOf('At step: ') + 9, field.value.indexOf('At step: ') + 9);
    return;
  }
  if (event.target.closest('[data-show-run]')) return showRun(event.target.closest('[data-show-run]').dataset.showRun);
  if (button?.dataset.wf === 'splitOpen') {
    const run = S.workflows.find((item) => item.id === button.dataset.id);
    return run && openSplit(run);
  }
  if (button?.dataset.wf === 'questions') {
    const run = S.workflows.find((item) => item.id === button.dataset.id);
    return run && openQuestions(run);
  }
  if (button?.dataset.wf === 'skipManual' && !confirm('Skip manual testing and open the draft pull request now?')) return;
  if (button?.dataset.wf) {
    if (button.dataset.wf === 'reconsider') return act('workflow.reconsider', { id: button.dataset.id, choice: button.dataset.choice }, button.dataset.choice === 'finish' ? 'A finishing agent is making it ready' : 'One more bug hunt round started').then(readLive);
    const done = { planApprove: 'Plan approved. Building', retry: 'Trying that step again', skipManual: 'Manual testing skipped. The builder is opening the pull request', resend: 'Instructions sent again', askStatus: 'Asked the agent to report', restart: 'New agent started for this step', createPr: 'The builder is opening the pull request', nudge: 'Asked the agent again', moreTime: 'The agent has more time', resume: 'The agent goes on', cancel: 'Cancelled', remove: 'Removed', startPiece: 'It starts as soon as there is room', rewriteTests: 'The builder is rewriting the tests step by step', checkMerge: 'Checking it now' }[button.dataset.wf];
    return act(`workflow.${button.dataset.wf}`, { id: button.dataset.id }, done).then(readLive);
  }
  if (button?.dataset.loop === 'settings') return openLoop();
  if (button?.dataset.loop === 'run') return act('reviewLoop.runNow', {}, 'Pass started').then(readLive);
  if (button?.dataset.loopDrop) return act('reviewLoop.drop', { key: button.dataset.loopDrop, kind: button.dataset.kind }, 'Taken out of the queue').then(readLive);
  if (button?.dataset.tab) {
    S.prTab = button.dataset.tab;
    return render();
  }
  if (button?.dataset.refresh) return refresh(button.dataset.refresh);
  if (button?.dataset.discard || button?.dataset.restore) {
    const restore = !!button.dataset.restore;
    return act(restore ? 'pr.restore' : 'pr.discard', { key: button.dataset.restore || button.dataset.discard }, restore ? 'Restored' : 'Discarded. Find it under the Discarded tab.').then((result) => {
      if (result?.discarded) S.discarded = new Set(result.discarded);
      render();
    });
  }
  if (button?.dataset.approve) return openApprove(prByKey(button.dataset.approve));
  if (button?.dataset.review) return openReview(prByKey(button.dataset.review));
  if (button?.hasAttribute('data-review-any')) return openReviewAny();
  if (button?.dataset.fix) return openFix(prByKey(button.dataset.fix));
  if (button?.dataset.explain) return openExplain(prByKey(button.dataset.explain) || prFromKey(button.dataset.explain, button.dataset.title));
  if (button?.dataset.explainer) return openExplainer(button.dataset.explainer);
  if (button?.dataset.explainPost) return openExplainPost(button.dataset.explainPost);
  if (button?.hasAttribute('data-explain-any')) {
    const form = button.closest('form');
    const key = form.dataset.key;
    if (!key) return toast('Pick a pull request first', true);
    runnerOf(form); // remembers the agent and model picked here, so the Explain dialog starts with them
    return openExplain(prByKey(key) || prFromKey(key, form.dataset.title));
  }
  if (button?.dataset.shotRemove) {
    const key = button.dataset.shotRemove;
    shots.set(key, (shots.get(key) || []).filter((_, index) => index !== Number(button.dataset.index)));
    return drawShots(key);
  }
  if (button?.dataset.showRun) {
    // Bring the run's card into view and flash it, so it is clear which one it is.
    return showRun(button.dataset.showRun) || toast('That workflow run is no longer listed', true);
  }
  if (button?.dataset.showPr) return showPr(button.dataset.showPr);
  if (button?.dataset.ticket) return openTicketWorkflow(S.jira.tickets.find((ticket) => ticket.key === button.dataset.ticket));
  if (button?.dataset.focus) return act('agent.focus', { id: button.dataset.focus }, 'Shown in Orca');
  const row = target.closest('[data-toggle]');
  if (row && !button && getSelection().isCollapsed) toggle(row.dataset.toggle);
});

document.addEventListener('keydown', (event) => {
  if ((event.key === 'Enter' || event.key === ' ') && event.target.matches('[data-toggle]')) {
    event.preventDefault();
    toggle(event.target.dataset.toggle);
  }
});

document.addEventListener('change', (event) => {
  const loopForm = event.target.closest?.('form[data-form="review-loop"]');
  if (loopForm) {
    if (event.target.name === 'loopAgent') $('#loopModels').innerHTML = loopModels(event.target.value, []);
    return loopPlan(loopForm);
  }
  if (event.target.name === 'dryRun') return dialog.querySelector('form')?.dataset.key ? showReviewPlan() : undefined;
  if (event.target.name === 'reviewRepo') return reviewAnyChanged(event.target.form);
  if (event.target.dataset.wfCheck) {
    return act('workflow.check', { id: event.target.dataset.wfCheck, index: Number(event.target.dataset.index), done: event.target.checked }, '').then(readLive);
  }
  const board = event.target.dataset.auto;
  if (!board) return;
  S.auto[board] = Number(event.target.value);
  try {
    localStorage.setItem('deck-auto', JSON.stringify(S.auto));
  } catch {
    /* private mode */
  }
  tick();
});

function showRun(id) {
  if (wfMin.has(id)) foldRun(id, false);
  // The run may sit in a folded group, or past the first few of a long one.
  const run = S.workflows.find((item) => item.id === id);
  if (run) {
    const key = wfGroupOf(S.workflows.find((item) => item.id === run.parent?.id) || run);
    wfGroups[key] = { ...wfGroups[key], open: true, all: true };
    const box = document.querySelector(`#wfList [data-group="${key}"]`);
    if (box) box.open = true;
    renderWorkflows();
  }
  const card = document.querySelector(`#wfList [data-run="${CSS.escape(id)}"]`);
  if (!card) return false;
  scrollAndFlash(card);
  return true;
}

function scrollAndFlash(element) {
  element.scrollIntoView({ behavior: 'smooth', block: 'start' });
  element.classList.remove('flash');
  void element.offsetWidth;
  element.classList.add('flash');
}

/** Opens the tab a pull request is in and brings its row into view. */
function showPr(key) {
  const pr = prByKey(key);
  if (!pr) return;
  S.prTab = tabOf(pr);
  renderPrs();
  scrollAndFlash(document.querySelector(`#prList [data-pr="${CSS.escape(key)}"]`));
}

document.addEventListener('submit', async (event) => {
  event.preventDefault();
  const form = event.target;
  const submit = form.querySelector('.primary') || form.querySelector('button:not([type="button"])');
  submit.disabled = true;
  if (form.dataset.form?.startsWith('wf-')) {
    let ok;
    let flashRun = null;
    if (form.dataset.form === 'wf-split') {
      ok = await act('workflow.split', { id: form.dataset.id, pieces: splitEdit.pieces, subtasks: !!form.subtasks?.checked }, `Split into ${splitEdit.pieces.length} runs`);
      if (ok) {
        flashRun = form.dataset.id;
        splitEdit = null;
        dialog.close();
      }
    } else if (form.dataset.form === 'wf-start') {
      ok = await act('workflow.start', { task: withShots(form.task), askBeforePr: form.askBeforePr.checked, skipManual: form.skipManual.checked, approvePlan: form.approvePlan.checked, skipPermissions: form.skipPermissions.checked, runner: runnerOf(form), project: projectOf(form), priority: form.priority?.value || null, autonomyLevel: Number(form.autonomyLevel?.value) || null }, 'Started. Questions will appear here.');
      if (ok) {
        shots.delete('task');
        drawShots('task');
        form.reset();
        form.querySelector('[data-runner]').innerHTML = ''; // drawn again with the choice just saved
        form.querySelector('[data-project]').innerHTML = '';
        drawRunners();
        resetTr();
        form.hidden = true;
      }
    } else if (form.dataset.form === 'wf-orch') {
      if (!form.message.value.trim()) return void (submit.disabled = false);
      const sent = form.message.value;
      ok = await act('orchestrator.say', { id: form.dataset.id, text: withShots(form.message) });
      if (ok) {
        // What was typed while it was on its way stays.
        if (form.message.value === sent) form.message.value = '';
        orchDrafts.set(form.dataset.id, form.message.value);
        shots.delete(form.message.dataset.shots);
        drawShots(form.message.dataset.shots);
      }
    } else if (form.dataset.form === 'wf-plan') {
      ok = await act('workflow.planChange', { id: form.dataset.id, change: form.change.value }, 'Sent to the agent');
    } else if (form.dataset.form === 'wf-answer') {
      const recommend = form.querySelector('[data-go-recommended]');
      const answers = [...form.querySelectorAll('.q')].map((question) => (recommend && event.submitter === recommend ? recommendedOf(question) : withShots(question.querySelector('[name=answer]'), answerOf(question))));
      if (recommend) recommend.disabled = true;
      ok = await act('workflow.answer', { id: form.dataset.id, answers }, 'Answers sent');
      if (recommend) recommend.disabled = false;
      if (ok) form.querySelectorAll('[name=answer]').forEach((field) => shots.delete(field.dataset.shots));
    } else {
      ok = await act('workflow.reportProblem', { id: form.dataset.id, problem: withShots(form.problem) }, 'Sent back to the builder');
      if (ok) {
        shots.delete(form.problem.dataset.shots);
        flashRun = form.dataset.id;
      }
    }
    submit.disabled = false;
    if (ok) forget(form); // a send that failed keeps what was dictated
    if (ok && form.dataset.draft) {
      wfDrafts.delete(form.dataset.draft);
      dialog.close();
    }
    if (ok) await readLive();
    if (flashRun) showRun(flashRun);
    return;
  }
  if (form.dataset.form === 'git-hosts') {
    const hosts = Object.fromEntries([...form.querySelectorAll('select')].map((select) => [select.name, select.value]));
    if (await act('gitHosts.save', { hosts }, 'Git hosts saved')) {
      await refresh('agents');
      openProjects();
    }
    submit.disabled = false;
    return;
  }
  if (form.dataset.form === 'project') {
    const saved = await act('project.save', { remote: form.dataset.remote, settings: projectSettingsOf(form) }, 'Project settings saved');
    if (saved?.pending) toast('Looser pipeline settings wait for a second admin on the Pipeline page');
    if (saved) {
      await refresh('agents');
      openProjects();
    }
    submit.disabled = false;
    return;
  }
  if (form.dataset.form === 'review-loop') {
    const settings = loopSettingsOf(form);
    if (!settings.autoApprove) delete settings.approveRules; // the closed rules stay as they were saved
    if (await act('reviewLoop.save', { settings }, settings.enabled ? 'Review loop on' : 'Review loop off')) {
      dialog.close();
      readLive();
    }
    submit.disabled = false;
    return;
  }
  if (form.dataset.form === 'ticket') {
    if (await act('workflow.startFromTicket', { key: form.dataset.key, askBeforePr: form.askBeforePr.checked, skipManual: form.skipManual.checked, approvePlan: form.approvePlan.checked, skipPermissions: form.skipPermissions.checked, runner: runnerOf(form), project: projectOf(form), priority: form.priority?.value || null, autonomyLevel: Number(form.autonomyLevel?.value) || null }, 'Started. Questions will pop up here.')) {
      dialog.close();
      readLive();
      scrollTo({ top: 0, behavior: 'smooth' });
    }
  } else if (form.dataset.form === 'fix') {
    const result = await act('pr.fix', { key: form.dataset.key, runner: runnerOf(form) });
    if (result) {
      toast(result.queued ? `Queued #${result.queued}. The pool starts it when a slot is free.` : 'Started. Progress shows on the pull request.');
      dialog.close();
      readLive();
      refresh('agents');
    }
  } else if (form.dataset.form === 'explain') {
    const result = await act('pr.explain', { key: form.dataset.key, runner: runnerOf(form) });
    if (result) {
      toast(result.queued ? `Queued #${result.queued}. The pool starts it when a slot is free.` : 'Explain started. Progress shows on the pull request.');
      dialog.close();
      readLive();
      refresh('agents');
    }
  } else if (form.dataset.form === 'explain-post') {
    const key = form.dataset.key;
    const result = await act('pr.explainPost', { key, confirm: true }, 'Explainer posted on the pull request');
    if (result) {
      posted.set(key, result.postedAt || Date.now());
      await openExplainer(key);
    }
  } else if (form.dataset.form === 'approve') {
    if (await act('pr.approve', { key: form.dataset.key, body: form.body.value }, 'Approved')) {
      dialog.close();
      refresh('prs');
    }
  } else if (form.dataset.form === 'review') {
    const result = await act('pr.review', { key: form.dataset.key, dryRun: form.dryRun.checked, runner: runnerOf(form) });
    if (result) {
      toast(result.queued ? `Queued #${result.queued}. The pool starts it when a slot is free.` : 'Review started. The agent appears under Agents.');
      dialog.close();
      readLive();
      refresh('agents');
    }
  }
  submit.disabled = false;
});

document.addEventListener('visibilitychange', tick);

// Theme: follows the system until light or dark is picked; the choice is kept in this browser.
const THEMES = ['system', 'light', 'dark'];
const THEME_LABEL = { system: '◐ System', light: '☀ Light', dark: '☾ Dark' };
function showTheme(theme) {
  if (theme === 'system') delete document.documentElement.dataset.theme;
  else document.documentElement.dataset.theme = theme;
  $('#theme').textContent = THEME_LABEL[theme];
}
let theme = 'system';
try { theme = THEMES.includes(localStorage.getItem('deck-theme')) ? localStorage.getItem('deck-theme') : 'system'; } catch {}
showTheme(theme);
$('#theme').addEventListener('click', () => {
  theme = THEMES[(THEMES.indexOf(theme) + 1) % THEMES.length];
  try { localStorage.setItem('deck-theme', theme); } catch {}
  showTheme(theme);
});
// Copy on select: whatever text is selected on the page goes to the clipboard, as in a terminal.
// Text fields are left out, so selecting words to retype them does not replace a copied picture.
let lastCopied = '';
async function copySelection(event) {
  if (event.target.closest?.('input, textarea, select, [contenteditable]')) return;
  const text = String(window.getSelection() || '').trim();
  if (!text || text === lastCopied) return;
  lastCopied = text;
  try {
    // Only a secure page (localhost) has the clipboard API; the plain http phone link falls back to the copy command.
    if (navigator.clipboard && window.isSecureContext) await navigator.clipboard.writeText(text);
    else if (!document.execCommand('copy')) throw new Error('copy refused');
    const line = text.replace(/\s+/g, ' ');
    toast(`Copied ${line.length > 40 ? `${line.slice(0, 40)}…` : line}`);
  } catch {
    lastCopied = '';
  }
}
// The Copy button on a block of commands in a manual test.
document.addEventListener('click', async (event) => {
  const button = event.target.closest('[data-copy-cmd]');
  if (!button) return;
  const block = button.parentElement.querySelector('.mt-cmd');
  try {
    if (navigator.clipboard && window.isSecureContext) await navigator.clipboard.writeText(block.textContent);
    else {
      // The plain http phone link has no clipboard API: select the block and use the copy command.
      window.getSelection().selectAllChildren(block);
      if (!document.execCommand('copy')) throw new Error('copy refused');
    }
    button.textContent = 'Copied';
    setTimeout(() => (button.textContent = 'Copy'), 1500);
  } catch {
    toast('Could not copy; select the commands instead', true);
  }
});
document.addEventListener('mouseup', (event) => setTimeout(() => copySelection(event), 0));
document.addEventListener('keyup', (event) => event.shiftKey && copySelection(event));
// A click that clears the selection lets the same text be copied again later.
document.addEventListener('selectionchange', () => { if (!String(window.getSelection() || '').trim()) lastCopied = ''; });
// A hidden tab reads ten times less often, enough to keep its title right.
let liveAt = Date.now();
setInterval(() => {
  if (document.hidden && Date.now() - liveAt < 30_000) return;
  liveAt = Date.now();
  readLive();
}, 3000);
readLive();

try {
  S.jiraRange = localStorage.getItem('deck-jira-range') === 'open' ? 'open' : 'week';
} catch {
  /* private mode */
}
$('#jiraRange').value = S.jiraRange;
$('#jiraRange').addEventListener('change', (event) => {
  S.jiraRange = event.target.value;
  try {
    localStorage.setItem('deck-jira-range', S.jiraRange);
  } catch {
    /* private mode */
  }
  refresh('jira');
});

setUpRefreshControls();
render();
refresh('prs');
refresh('agents');
refresh('jira');
setInterval(tick, 1000);
// Keep "12m ago" moving even when no data changes.
setInterval(render, 30_000);

document.addEventListener('input', (event) => {
  if (event.target.name === 'reviewLink') reviewLinkChanged(event.target.form);
  if (event.target.name === 'reviewNumber') reviewAnyChanged(event.target.form);
  const loopForm = event.target.closest?.('form[data-form="review-loop"]');
  if (loopForm) loopPlan(loopForm);
});

// ---- the assistant -----------------------------------------------------------
// Say what you want. What you asked for is done right away; what it only recommends
// comes as buttons. Approving a pull request and cancelling a run wait for your click.

const askTurns = []; // { role: 'user' | 'assistant', text, suggestions? }
let askBusy = false;

/** The agent and model last chosen on this page, used for whatever the assistant starts. */
function pageRunner() {
  const saved = savedRunner();
  const agent = saved.agent || harnessList().find((each) => each.default)?.id || 'claude';
  return { agent, model: saved.models?.[agent] || '' };
}

const DONE_WORDS = { 'workflow.start': 'Started', 'workflow.startFromTicket': 'Started', 'pr.review': 'Review started', 'pr.fix': 'Fix started', 'workflow.cancel': 'Cancelled', 'workflow.askStatus': 'Asked', 'workflow.nudge': 'Nudged', 'workflow.retry': 'Retrying', 'workflow.createPr': 'Opening the PR', 'workflow.skipManual': 'Skipped', 'pr.discard': 'Discarded', 'reviewLoop.runNow': 'Pass started', 'agent.focus': 'Shown in Orca', 'ui.showRun': 'Shown', 'reviewLoop.save': 'Saved', 'reviewLoop.drop': 'Taken out', 'project.save': 'Saved', 'workflow.answer': 'Answers sent', 'workflow.check': 'Ticked', 'workflow.reportProblem': 'Sent to the builder', 'workflow.moreTime': 'More time given', 'workflow.resend': 'Sent again', 'workflow.restart': 'Restarted', 'workflow.keepWhole': 'Building it whole', 'workflow.startPiece': 'Starting', 'workflow.remove': 'Removed', 'pr.restore': 'Restored', 'workflow.message': 'Sent', 'agent.message': 'Sent', 'pr.explain': 'Explainer started', 'workflow.checkMerge': 'Checking it' };

function suggestionHtml(item, turn, index) {
  const start = item.type === 'workflow.start';
  const runId = item.result?.id;
  const state = item.done
    ? `<span class="ask-done">✓ ${esc(item.result?.queued ? 'Queued' : DONE_WORDS[item.type] || 'Done')}</span>${runId ? `<button type="button" class="btn" data-show-run="${esc(runId)}">Show</button>` : ''}`
    : `${start ? `<button type="button" class="btn" data-ask-edit="${turn}:${index}" title="Put the brief in the New task form to change it first">Edit first</button>` : ''}<button type="button" class="btn primary" data-ask-do="${turn}:${index}">${item.error ? 'Try again' : item.confirm ? 'Confirm' : start ? 'Start' : 'Do it'}</button>`;
  return `<div class="ask-sug${item.done ? ' done' : ''}${item.error ? ' failed' : ''}">
    <div class="ask-sug-text"><b>${esc(item.label)}</b>${item.why ? `<span class="dim">${esc(item.why)}</span>` : ''}${item.error ? `<span class="ask-err">${esc(item.error)}</span>` : ''}
      ${start ? `<details class="ask-brief"><summary>Task brief</summary><p>${esc(item.args.task)}</p></details>` : ''}</div>
    <div class="ask-sug-do">${state}</div>
  </div>`;
}

function renderAsk() {
  const log = $('#askLog');
  log.hidden = !askTurns.length && !askBusy;
  const turns = askTurns.map((turn, at) => turn.role === 'user'
    ? `<div class="ask-you">${esc(turn.text)}</div>`
    : `<div class="ask-me${turn.error ? ' bad' : ''}">${turn.text ? `<p>${esc(turn.text)}</p>` : ''}${(turn.suggestions || []).map((item, index) => suggestionHtml(item, at, index)).join('')}</div>`);
  if (askBusy) turns.push('<div class="ask-me"><p class="dim"><span class="dot working pulse"></span> Working on it…</p></div>');
  setHtml(log, `<div class="ask-head"><span class="dim">Assistant · does what you ask; approving and cancelling wait for your click</span><button type="button" class="btn quiet" data-ask-clear>Clear</button></div>${turns.join('')}`);
  log.scrollTop = log.scrollHeight;
}

async function askAssistant(message) {
  if (askBusy || !message.trim()) return;
  const history = askTurns.filter((turn) => !turn.error).map(({ role, text }) => ({ role, text }));
  askTurns.push({ role: 'user', text: message.trim() });
  askBusy = true;
  $('#askGo').disabled = true;
  renderAsk();
  try {
    const answer = await api('/api/assistant', { message, history, runner: pageRunner() });
    askTurns.push({ role: 'assistant', text: answer.reply, suggestions: answer.suggestions });
    // The page's own part of what was asked for: showing a run.
    for (const item of answer.suggestions) {
      if (item.now && item.type === 'ui.showRun') { showRun(item.args.id); item.done = true; }
    }
    if (answer.suggestions.some((item) => item.done)) {
      await readLive();
      const started = answer.suggestions.find((item) => item.done && item.result?.id);
      if (started) setTimeout(() => showRun(started.result.id), 500);
    }
  } catch (error) {
    askTurns.push({ role: 'assistant', text: error.message, error: true });
  }
  askBusy = false;
  $('#askGo').disabled = false;
  renderAsk();
}

/** A button pressed: does that one now. Approving opens its usual dialog, for the comment and the warnings. */
async function doSuggestion(item) {
  const { type, args } = item;
  const pr = args.key && prByKey(args.key);
  if (type === 'ui.showRun') return showRun(args.id) || toast('That workflow run is no longer listed', true);
  if (type === 'ui.openPr') return pr ? window.open(pr.url, '_blank', 'noopener') : toast('That pull request is no longer listed', true);
  if (type === 'pr.approve') return pr ? openApprove(pr) : toast('That pull request is no longer listed', true);
  if (item.confirm && !confirm(`${item.label}?`)) return;
  let payload = args;
  if (['workflow.start', 'workflow.startFromTicket'].includes(type)) {
    const project = (S.orca.projects || []).find((each) => each.id === args.project);
    payload = { ...args, askBeforePr: isSetUp(project) ? !!project.settings.askBeforePr : true, skipManual: isSetUp(project) ? !!project.settings.skipManual : false, approvePlan: !!project?.settings?.approvePlan, runner: pageRunner() };
  }
  if (['pr.review', 'pr.fix', 'pr.explain'].includes(type)) payload = { ...args, runner: pageRunner() };
  // Only the fields named change; the rest of the project's settings stay.
  if (type === 'project.save') payload = { ...args, settings: { ...(S.orca.projects || []).find((each) => each.remote === args.remote)?.settings, ...args.settings } };
  try {
    const { result } = await api('/api/action', { type, ...payload });
    item.done = true;
    item.error = null;
    item.result = result?.id ? { id: result.id } : result?.queued ? { queued: true } : null;
    if (type === 'pr.discard' && result?.discarded) S.discarded = new Set(result.discarded);
    await readLive();
    if (result?.id && type.startsWith('workflow.start')) setTimeout(() => showRun(result.id), 500);
  } catch (error) {
    item.error = error.message;
  }
  renderAsk();
}

/** "Edit first": the brief goes into the New task form, with its project chosen. */
function editSuggestion(item) {
  const form = $('#wfNew');
  form.hidden = false;
  drawRunners();
  if (form.project && item.args.project) form.project.value = item.args.project;
  applyProjectDefaults(form);
  $('#wfTask').value = item.args.task;
  form.scrollIntoView({ behavior: 'smooth', block: 'start' });
  $('#wfTask').focus();
}

$('#askForm').addEventListener('submit', (event) => {
  event.preventDefault();
  event.stopPropagation(); // not one of the page's other forms
  const input = $('#askInput');
  const message = input.value;
  input.value = '';
  askAssistant(message);
});

document.addEventListener('click', (event) => {
  const button = event.target.closest('[data-ask-do], [data-ask-edit], [data-ask-clear]');
  if (!button) return;
  if (button.hasAttribute('data-ask-clear')) {
    askTurns.length = 0;
    return renderAsk();
  }
  const [turn, index] = (button.dataset.askDo || button.dataset.askEdit).split(':').map(Number);
  const item = askTurns[turn]?.suggestions?.[index];
  if (!item) return;
  if (button.dataset.askEdit) return editSuggestion(item);
  button.disabled = true;
  doSuggestion(item).finally(() => (button.disabled = false));
});

// "/" anywhere outside a text field starts typing to the assistant.
document.addEventListener('keydown', (event) => {
  if (event.key !== '/' || event.metaKey || event.ctrlKey || event.altKey) return;
  if (event.target.closest?.('input, textarea, select, [contenteditable]') || dialog.open) return;
  event.preventDefault();
  $('#askInput').focus();
});
