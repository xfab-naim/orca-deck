// Orca reports each agent's current state, not its history. This records every
// state change the dashboard observes, so the UI can draw an agent's life cycle.
import { appendFileSync, existsSync, mkdirSync, readFileSync, writeFileSync } from 'node:fs';
import { dirname } from 'node:path';

const KEEP_MS = 7 * 24 * 60 * 60 * 1000;

export class Lifecycle {
  /** @param {string} file JSONL file the events are appended to. */
  constructor(file) {
    this.file = file;
    this.events = [];
    this.last = new Map(); // agent id -> last known state
    mkdirSync(dirname(file), { recursive: true });
    if (existsSync(file)) {
      const cutoff = Date.now() - KEEP_MS;
      for (const line of readFileSync(file, 'utf8').split('\n')) {
        if (!line) continue;
        try {
          const event = JSON.parse(line);
          if (event.at >= cutoff) this.events.push(event);
        } catch {
          /* skip a torn line */
        }
      }
      for (const event of this.events) this.last.set(event.id, event.to);
      // Drop events older than the retention window from disk too.
      writeFileSync(file, this.events.map((event) => JSON.stringify(event)).join('\n') + (this.events.length ? '\n' : ''));
    }
  }

  /** Compares a fresh agent list with the last one and records what changed. */
  observe(agents, now = Date.now()) {
    const added = [];
    const present = new Set();
    for (const agent of agents) {
      present.add(agent.id);
      const previous = this.last.get(agent.id);
      if (previous === agent.state) continue;
      added.push({
        id: agent.id,
        // The first time an agent is seen, Orca's own timestamp says when the state began.
        at: previous === undefined ? Math.min(agent.stateStartedAt || now, now) : now,
        from: previous ?? null,
        to: agent.state,
        tool: agent.tool,
        title: agent.title,
      });
      this.last.set(agent.id, agent.state);
    }
    for (const [id, state] of this.last) {
      if (present.has(id) || state === 'gone') continue;
      added.push({ id, at: now, from: state, to: 'gone', tool: null, title: null });
      this.last.set(id, 'gone');
    }
    if (added.length) {
      this.events.push(...added);
      appendFileSync(this.file, added.map((event) => JSON.stringify(event)).join('\n') + '\n');
    }
    return added;
  }

  since(at) {
    return this.events.filter((event) => event.at >= at);
  }

  forAgent(id) {
    return this.events.filter((event) => event.id === id);
  }
}
