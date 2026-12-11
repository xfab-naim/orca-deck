// Jira tickets assigned to the signed-in user, read through Jira's REST API.
// The site and login come from the `jira` CLI's own config file, the token from
// the JIRA_API_TOKEN environment variable that CLI already uses.
import { existsSync, readFileSync } from 'node:fs';
import { homedir } from 'node:os';
import { join } from 'node:path';

export const RANGES = {
  week: { label: 'Updated in the last 7 days', jql: 'assignee = currentUser() AND updated >= -7d ORDER BY updated DESC' },
  open: { label: 'All open', jql: 'assignee = currentUser() AND statusCategory != Done ORDER BY updated DESC' },
};

function connection() {
  const file = join(homedir(), '.config', '.jira', '.config.yml');
  const text = existsSync(file) ? readFileSync(file, 'utf8') : '';
  const read = (key) => text.match(new RegExp(`^${key}:\\s*(\\S+)`, 'm'))?.[1];
  const site = (process.env.JIRA_SERVER || read('server') || '').replace(/\/+$/, '');
  const login = process.env.JIRA_LOGIN || read('login');
  const token = process.env.JIRA_API_TOKEN;
  if (!site || !login) throw new Error('Jira is not set up. Run `jira init`, or set JIRA_SERVER and JIRA_LOGIN.');
  if (!token) throw new Error('JIRA_API_TOKEN is not set in the environment this server was started from.');
  return { site, auth: `Basic ${Buffer.from(`${login}:${token}`).toString('base64')}` };
}

/** Jira stores rich text as a tree ("Atlassian Document Format"). This flattens it to plain text. */
export function plainText(node) {
  if (!node) return '';
  if (typeof node === 'string') return node;
  if (node.type === 'text') return node.text || '';
  if (node.type === 'hardBreak') return '\n';
  if (node.type === 'mention') return node.attrs?.text || '';
  if (node.type === 'inlineCard') return node.attrs?.url || '';
  const inner = (node.content || []).map(plainText).join(node.type === 'bulletList' || node.type === 'orderedList' ? '' : '');
  if (node.type === 'listItem') return `- ${inner.trim()}\n`;
  if (node.type === 'blockquote') return `${inner.trim().split('\n').map((line) => `> ${line}`).join('\n')}\n\n`;
  if (node.type === 'codeBlock') return `\`\`\`\n${inner}\n\`\`\`\n\n`;
  if (['paragraph', 'heading', 'bulletList', 'orderedList', 'rule'].includes(node.type)) return `${inner}\n\n`;
  return inner;
}

/** The user's tickets for one range, newest change first. */
export async function tickets(range = 'week') {
  const { site, auth } = connection();
  const response = await fetch(`${site}/rest/api/3/search/jql`, {
    method: 'POST',
    headers: { authorization: auth, 'content-type': 'application/json', accept: 'application/json' },
    body: JSON.stringify({ jql: (RANGES[range] || RANGES.week).jql, maxResults: 100, fields: ['summary', 'status', 'issuetype', 'priority', 'updated', 'project', 'labels', 'parent', 'duedate', 'description'] }),
    signal: AbortSignal.timeout(30_000),
  });
  if (!response.ok) throw new Error(`Jira answered ${response.status}${response.status === 401 ? ': the login or token was refused' : ''}`);
  const data = await response.json();
  return {
    range: RANGES[range] ? range : 'week',
    site,
    tickets: (data.issues || []).map((issue) => {
      const fields = issue.fields;
      return {
        key: issue.key,
        url: `${site}/browse/${issue.key}`,
        title: fields.summary,
        status: fields.status?.name || '',
        // new, indeterminate (in progress) or done
        statusKind: fields.status?.statusCategory?.key || 'new',
        type: fields.issuetype?.name || '',
        priority: fields.priority?.name || null,
        project: fields.project?.key || issue.key.split('-')[0],
        parent: fields.parent ? { key: fields.parent.key, title: fields.parent.fields?.summary || '' } : null,
        labels: fields.labels || [],
        due: fields.duedate || null,
        updatedAt: fields.updated,
        description: plainText(fields.description).replace(/\n{3,}/g, '\n\n').trim(),
      };
    }),
  };
}

/**
 * Creates a sub-task under a ticket, assigned to the signed-in user, and returns
 * its key and link. Used when a task is split into pieces, one sub-task a piece.
 */
export async function createSubtask({ parent, title, description }) {
  const { site, auth } = connection();
  const headers = { authorization: auth, 'content-type': 'application/json', accept: 'application/json' };
  const project = parent.split('-')[0];
  // The sub-task type has a different name and id in every Jira project.
  const types = await fetch(`${site}/rest/api/3/issue/createmeta/${project}/issuetypes`, { headers, signal: AbortSignal.timeout(30_000) });
  if (!types.ok) throw new Error(`Jira answered ${types.status} when asked for the ticket types of ${project}`);
  const data = await types.json();
  const subtask = (data.issueTypes || data.values || []).find((type) => type.subtask);
  if (!subtask) throw new Error(`Project ${project} has no sub-task type`);
  const me = await fetch(`${site}/rest/api/3/myself`, { headers, signal: AbortSignal.timeout(30_000) }).then((response) => (response.ok ? response.json() : null)).catch(() => null);
  const text = String(description || '').slice(0, 30_000);
  const response = await fetch(`${site}/rest/api/3/issue`, {
    method: 'POST',
    headers,
    body: JSON.stringify({
      fields: {
        project: { key: project },
        parent: { key: parent },
        issuetype: { id: subtask.id },
        summary: String(title).slice(0, 250),
        description: { type: 'doc', version: 1, content: text.split(/\n{2,}/).filter(Boolean).map((paragraph) => ({ type: 'paragraph', content: [{ type: 'text', text: paragraph }] })) },
        ...(me?.accountId ? { assignee: { accountId: me.accountId } } : {}),
      },
    }),
    signal: AbortSignal.timeout(30_000),
  });
  if (!response.ok) {
    const problem = await response.json().catch(() => ({}));
    throw new Error(`Jira answered ${response.status}: ${Object.values(problem.errors || {}).concat(problem.errorMessages || []).join('; ') || 'the sub-task was not created'}`);
  }
  const made = await response.json();
  return { key: made.key, url: `${site}/browse/${made.key}` };
}
