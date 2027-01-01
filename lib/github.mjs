// Pull requests that involve the signed-in GitHub user, read through `gh`.
// The interesting part is `classify`: it works out whether a PR needs a first
// review, a re-review, or is waiting on its author.
import { run } from './exec.mjs';

export const GH = process.env.GH_BIN || 'gh';
// Pull requests with no activity for longer than this are not fetched.
const MAX_AGE_DAYS = Number(process.env.PR_MAX_AGE_DAYS || 7);

// One search per request: asking for all three at once makes GitHub time out (HTTP 502).
const QUERY = `
query Deck($login: String!, $search: String!) {
  search(query: $search, type: ISSUE, first: 30) { nodes { ...PR } }
}
fragment PR on PullRequest {
  number title url isDraft createdAt updatedAt
  repository { nameWithOwner }
  author { login }
  headRefName baseRefName headRefOid
  additions deletions changedFiles
  reviewDecision mergeable
  comments { totalCount }
  reviewRequests(first: 20) { nodes { requestedReviewer { __typename ... on User { login } ... on Team { slug } } } }
  myReviews: reviews(author: $login, last: 20) { nodes { state submittedAt url commit { oid } } }
  latestReviews(first: 20) { nodes { author { login } state } }
  head: commits(last: 1) { nodes { commit { statusCheckRollup { state } } } }
  commits(last: 50) { totalCount nodes { commit { oid committedDate messageHeadline } } }
  reviewThreads(first: 50) {
    totalCount
    nodes {
      isResolved isOutdated path line
      comments(first: 8) { totalCount nodes { author { login } createdAt url bodyText } }
    }
  }
}`;

let viewerLogin = null;

async function viewer() {
  if (viewerLogin) return viewerLogin;
  const res = await run(GH, ['api', 'user', '--jq', '.login']);
  if (!res.ok) throw new Error(res.stderr.trim() || 'gh is not signed in. Run `gh auth login`.');
  viewerLogin = res.stdout.trim();
  return viewerLogin;
}

export async function pullRequests() {
  const login = await viewer();
  const since = new Date(Date.now() - MAX_AGE_DAYS * 86_400_000).toISOString().slice(0, 10);
  const base = `is:open is:pr archived:false updated:>=${since}`;
  const [requested, reviewed, mine] = await Promise.all([
    search(login, `${base} review-requested:@me`),
    search(login, `${base} reviewed-by:@me -author:@me`),
    search(login, `${base} author:@me`),
  ]);

  const byUrl = new Map();
  const requestedUrls = new Set(requested.map((node) => node.url));
  for (const node of [...requested, ...reviewed]) {
    if (!byUrl.has(node.url)) byUrl.set(node.url, classify(node, login, 'reviewer', requestedUrls.has(node.url)));
  }
  for (const node of mine) {
    if (!byUrl.has(node.url)) byUrl.set(node.url, classify(node, login, 'author', false));
  }
  return { viewer: login, prs: [...byUrl.values()], maxAgeDays: MAX_AGE_DAYS };
}

async function search(login, query) {
  const res = await run(
    GH,
    ['api', 'graphql', '-f', `query=${QUERY}`, '-f', `login=${login}`, '-f', `search=${query}`],
    { timeout: 60_000 },
  );
  let body;
  try {
    body = JSON.parse(res.stdout);
  } catch {
    throw new Error(res.stderr.trim() || 'gh api graphql failed');
  }
  if (!body.data) throw new Error(body.errors?.[0]?.message || res.stderr.trim() || 'GitHub returned no data');
  return body.data.search.nodes.filter((node) => node?.url);
}

/** Exported for tests. `inRequestedSearch` covers team review requests too. */
export function classify(node, login, role, inRequestedSearch) {
  const commits = node.commits.nodes.map((item) => item.commit);
  const submitted = node.myReviews.nodes.filter((review) => review.state !== 'PENDING');
  const last = submitted.at(-1) || null;

  // Commits pushed after my last review. Prefer the reviewed commit's position;
  // after a force-push that commit is gone, so fall back to commit dates.
  let commitsSince = [];
  let forcePushed = false;
  if (last) {
    const index = commits.findIndex((commit) => commit.oid === last.commit?.oid);
    if (index !== -1) {
      commitsSince = commits.slice(index + 1);
    } else {
      forcePushed = node.commits.totalCount <= commits.length;
      commitsSince = commits.filter((commit) => commit.committedDate > last.submittedAt);
    }
  }

  // Threads I started, and what happened to each.
  const threads = node.reviewThreads.nodes
    .filter((thread) => thread.comments.nodes[0]?.author?.login === login)
    .map((thread) => {
      const comments = thread.comments.nodes;
      const lastComment = comments.at(-1);
      const replied = lastComment.author?.login !== login;
      const state = thread.isResolved ? 'resolved' : thread.isOutdated ? 'outdated' : replied ? 'replied' : 'open';
      return {
        state,
        path: thread.path,
        line: thread.line,
        url: comments[0].url,
        body: (comments[0].bodyText || '').slice(0, 280),
        reply: replied ? { author: lastComment.author?.login, body: (lastComment.bodyText || '').slice(0, 280) } : null,
        comments: thread.comments.totalCount,
      };
    });
  const count = (state) => threads.filter((thread) => thread.state === state).length;
  const threadStats = {
    total: threads.length,
    resolved: count('resolved'),
    outdated: count('outdated'),
    replied: count('replied'),
    open: count('open'),
  };

  const directlyRequested = node.reviewRequests.nodes.some((item) => item.requestedReviewer?.login === login);
  const requested = directlyRequested || inRequestedSearch;

  // My approval stands until I request changes or it is dismissed; a later plain comment does not undo it.
  const verdict = submitted.filter((review) => ['APPROVED', 'CHANGES_REQUESTED', 'DISMISSED'].includes(review.state)).at(-1);
  const approval = verdict?.state === 'APPROVED' ? verdict : null;

  let status;
  const reasons = [];
  if (role === 'author') {
    const unresolved = node.reviewThreads.nodes.filter((thread) => !thread.isResolved).length;
    status =
      node.reviewDecision === 'APPROVED' ? 'mine_approved'
      : node.reviewDecision === 'CHANGES_REQUESTED' ? 'mine_changes'
      : 'mine_waiting';
    if (unresolved) reasons.push(`${unresolved} unresolved thread${unresolved === 1 ? '' : 's'}`);
  } else if (!last) {
    status = 'needs_review';
    reasons.push(directlyRequested ? 'review requested from you' : 'review requested from your team');
  } else {
    const newCommits = commitsSince.length;
    if (requested) reasons.push('review re-requested');
    if (newCommits) reasons.push(`${newCommits} new commit${newCommits === 1 ? '' : 's'}${forcePushed ? ' (force-pushed)' : ''}`);
    if (threadStats.replied) reasons.push(`${threadStats.replied} repl${threadStats.replied === 1 ? 'y' : 'ies'} to your comments`);
    if (approval) {
      // Once approved it never comes back to the review lists, even if re-requested or commented on later.
      status = newCommits ? 'approved_stale' : 'approved';
    } else {
      status = requested || newCommits || threadStats.replied ? 're_review' : 'waiting_author';
    }
    if (status === 'waiting_author') reasons.push('no changes since your review');
  }

  const reviewedOidStillThere = last && commits.some((commit) => commit.oid === last.commit?.oid);
  return {
    key: `${node.repository.nameWithOwner}#${node.number}`,
    repo: node.repository.nameWithOwner,
    number: node.number,
    title: node.title,
    url: node.url,
    role,
    status,
    reasons,
    isDraft: node.isDraft,
    approvedByMe: !!approval,
    // What stands between this pull request and a merge, for the /fix-pr button.
    fix: {
      conflicts: node.mergeable === 'CONFLICTING',
      ci: ['FAILURE', 'ERROR'].includes(node.head.nodes[0]?.commit.statusCheckRollup?.state),
      comments: node.reviewThreads.nodes.filter((thread) => !thread.isResolved && !thread.isOutdated).length,
    },
    approvedAt: approval?.submittedAt || null,
    author: node.author?.login || 'ghost',
    branch: node.headRefName,
    base: node.baseRefName,
    head: node.headRefOid,
    createdAt: node.createdAt,
    updatedAt: node.updatedAt,
    additions: node.additions,
    deletions: node.deletions,
    files: node.changedFiles,
    decision: node.reviewDecision,
    mergeable: node.mergeable,
    checks: node.head.nodes[0]?.commit.statusCheckRollup?.state || null,
    requested,
    myReview: last ? { state: last.state, at: last.submittedAt, url: last.url, oid: last.commit?.oid || null } : null,
    myReviewCount: submitted.length,
    hasPendingReview: node.myReviews.nodes.some((review) => review.state === 'PENDING'),
    commitsSince: commitsSince.map((commit) => ({ oid: commit.oid, at: commit.committedDate, message: commit.messageHeadline })),
    forcePushed,
    threads,
    threadStats,
    // Everyone's comments and review threads, not only mine.
    commentCount: node.comments.totalCount + node.reviewThreads.nodes.reduce((sum, thread) => sum + thread.comments.totalCount, 0),
    allThreads: { total: node.reviewThreads.totalCount, resolved: node.reviewThreads.nodes.filter((thread) => thread.isResolved).length },
    otherReviews: node.latestReviews.nodes
      .filter((review) => review.author?.login !== login)
      .map((review) => ({ author: review.author?.login, state: review.state })),
    sinceUrl: reviewedOidStillThere && commitsSince.length ? `${node.url}/files/${last.commit.oid}..${node.headRefOid}` : `${node.url}/files`,
  };
}

/**
 * The paths a pull request changes, with the old path of a renamed file too. Throws when GitHub does not
 * give all of them (it stops at 3000 files), so a caller never judges a part of the change.
 */
export async function changedPaths(repo, number, expected) {
  const res = await run(GH, ['api', '--paginate', `repos/${repo}/pulls/${number}/files?per_page=100`, '--jq', '.[] | [.filename, .previous_filename // empty] | @json'], { timeout: 60_000 });
  if (!res.ok) throw new Error(res.stderr.trim() || 'GitHub did not list the changed files');
  const files = res.stdout.split('\n').filter(Boolean).map((line) => JSON.parse(line));
  if (files.length !== expected) throw new Error(`GitHub listed ${files.length} of ${expected} changed files`);
  return files.flat();
}

/** Approves a PR as the signed-in user. */
export async function approve(repo, number, body) {
  const args = ['pr', 'review', String(number), '-R', repo, '--approve'];
  if (body) args.push('-b', body);
  const res = await run(GH, args);
  if (!res.ok) throw new Error(res.stderr.trim() || 'gh pr review failed');
  return { output: (res.stdout + res.stderr).trim() };
}

/**
 * A pull request that need not involve the user, by "owner/repo#number": enough to review it.
 * Used by "Review a pull request", for pull requests that are not on the lists.
 */
export async function lookupPullRequest(key) {
  const match = /^([\w.-]+\/[\w.-]+)#(\d{1,7})$/.exec(String(key || ''));
  if (!match) throw Object.assign(new Error('Give a project and a pull request number'), { status: 400 });
  const [, repo, number] = match;
  const res = await run(GH, ['pr', 'view', number, '--repo', repo, '--json', 'number,title,url,state,author,headRefName,headRefOid,isDraft']);
  if (res.code !== 0) throw Object.assign(new Error(`GitHub has no pull request #${number} in ${repo}`), { status: 400 });
  const pr = JSON.parse(res.stdout);
  return { key: `${repo}#${pr.number}`, repo, number: pr.number, title: pr.title, url: pr.url, state: pr.state, author: pr.author?.login || 'ghost', branch: pr.headRefName, head: pr.headRefOid, isDraft: pr.isDraft };
}

/** When the user last posted a review on a pull request, or null. For pull requests that are not on the lists. */
export async function myLatestReview(key) {
  const match = /^([\w.-]+\/[\w.-]+)#(\d+)$/.exec(key);
  if (!match) return null;
  const login = await viewer();
  const res = await run(GH, ['api', `repos/${match[1]}/pulls/${match[2]}/reviews?per_page=100`, '--jq', `[.[] | select(.user.login == "${login}" and .state != "PENDING")] | last | {at: .submitted_at, url: .html_url}`]);
  if (res.code !== 0 || !res.stdout.trim() || res.stdout.trim() === 'null') return null;
  const review = JSON.parse(res.stdout);
  return review?.at ? review : null;
}

/**
 * What the latest review the signed-in user posted on a pull request found: the commit it was on,
 * its state (COMMENTED, CHANGES_REQUESTED, ...), its inline comments, and whether its body holds findings that could not be inline
 * (the review-pr skill puts those under "Comments outside the diff").
 */
export async function latestReviewFindings(key) {
  const match = /^([\w.-]+\/[\w.-]+)#(\d+)$/.exec(key);
  if (!match) return null;
  const login = await viewer();
  const res = await run(GH, ['api', `repos/${match[1]}/pulls/${match[2]}/reviews?per_page=100`, '--jq', `[.[] | select(.user.login == "${login}" and .state != "PENDING")] | last | {id, oid: .commit_id, body, state}`]);
  if (res.code !== 0 || !res.stdout.trim() || res.stdout.trim() === 'null') return null;
  const review = JSON.parse(res.stdout);
  if (!review?.id) return null;
  const comments = await run(GH, ['api', `repos/${match[1]}/pulls/${match[2]}/reviews/${review.id}/comments?per_page=100`, '--jq', 'length']);
  if (comments.code !== 0) throw new Error(comments.stderr.trim() || 'Could not read the review\'s comments');
  return { oid: review.oid, state: review.state, inline: Number(comments.stdout.trim()) || 0, outside: /comments outside the diff/i.test(review.body || '') };
}

const REVIEWS_QUERY = `
query Reviews($login: String!, $search: String!, $after: String) {
  search(query: $search, type: ISSUE, first: 100, after: $after) {
    pageInfo { hasNextPage endCursor }
    nodes { ... on PullRequest { url reviews(author: $login, last: 100) { nodes { submittedAt } } } }
  }
}`;

/**
 * The reviews the signed-in user submitted since `from`, oldest first: when, and on which pull request.
 * Read from the pull requests themselves, so reviews posted outside this dashboard count too. (GitHub's
 * contribution record would be one call, but it leaves out repositories of organisations that restrict it.)
 */
export async function reviewsSince(from) {
  const login = await viewer();
  const search = `is:pr reviewed-by:@me -author:@me updated:>=${new Date(from).toISOString().slice(0, 10)}`;
  const found = [];
  let after = null;
  for (let page = 0; page < 5; page += 1) {
    const args = ['api', 'graphql', '-f', `query=${REVIEWS_QUERY}`, '-f', `login=${login}`, '-f', `search=${search}`];
    if (after) args.push('-f', `after=${after}`);
    const res = await run(GH, args, { timeout: 60_000 });
    let body;
    try {
      body = JSON.parse(res.stdout);
    } catch {
      throw new Error(res.stderr.trim() || 'gh api graphql failed');
    }
    if (!body.data) throw new Error(body.errors?.[0]?.message || 'GitHub returned no review history');
    for (const node of body.data.search.nodes) {
      for (const review of node?.reviews?.nodes || []) if (review.submittedAt && Date.parse(review.submittedAt) >= from) found.push({ at: review.submittedAt, url: node.url });
    }
    if (!body.data.search.pageInfo.hasNextPage) break;
    after = body.data.search.pageInfo.endCursor;
  }
  return found.sort((a, b) => Date.parse(a.at) - Date.parse(b.at));
}
