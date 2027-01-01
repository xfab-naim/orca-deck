// The demo player. Each demo on the page is a small scripted scene drawn with plain
// HTML: demos.js registers them, and this file runs one while it is on screen, loops
// it, and keeps it sharp at any width by scaling a fixed-size stage.
//
// A scene is { w, h, html, play(t), hold }. `play` is an async script that uses the
// tools in `t` (wait, type, click, count, flip ...). Every wait stops the script when
// the demo leaves the screen, and holds it while demos are paused.
// With "reduce motion" on, a scene is played once with no waiting, so the page shows
// each demo's end state and nothing moves.
(() => {
  'use strict';

  const STOP = Symbol('stop');
  const reduced = matchMedia('(prefers-reduced-motion: reduce)');
  const scenes = new Map();
  const players = [];
  let paused = false;

  class Player {
    constructor(host, def) {
      this.host = host;
      this.def = def;
      this.gen = 0;
      this.on = false;
      this.scale = 1;
      host.innerHTML = `<div class="demo-bar"><span class="demo-live" aria-hidden="true"></span><span class="demo-name">${host.dataset.label || ''}</span><button class="demo-replay" type="button" title="Play again" aria-label="Play this demo again"><svg viewBox="0 0 16 16" width="13" height="13" aria-hidden="true"><path d="M13.5 8a5.5 5.5 0 1 1-1.6-3.9M13.5 2v3h-3" fill="none" stroke="currentColor" stroke-width="1.6" stroke-linecap="round" stroke-linejoin="round"/></svg></button></div><div class="demo-view" role="img" aria-label="${(host.dataset.alt || '').replace(/"/g, '&quot;')}"><div class="stage" style="width:${def.w}px;height:${def.h}px"></div></div>`;
      this.view = host.querySelector('.demo-view');
      this.stage = host.querySelector('.stage');
      this.steps = [...(host.closest('[data-feature]')?.querySelectorAll('.steps > li') || [])];
      this.caption = host.closest('[data-feature]')?.querySelector('[data-caption]') || null;
      host.querySelector('.demo-replay').addEventListener('click', () => {
        this.stop();
        this.start();
      });
      new ResizeObserver(() => this.fit()).observe(this.view);
      this.fit();
      this.reset();
    }

    /** Scales the fixed-size stage to the width it has, and centres it when it has room to spare. */
    fit() {
      const room = this.view.clientWidth;
      if (!room) return;
      const scale = Math.min(Number(this.host.dataset.max || 1.2), room / this.def.w);
      this.scale = scale;
      this.stage.style.transform = `scale(${scale})`;
      this.stage.style.left = `${Math.max(0, (room - this.def.w * scale) / 2)}px`;
      this.view.style.height = `${Math.round(this.def.h * scale)}px`;
    }

    reset() {
      this.stage.innerHTML = `${this.def.html}<i class="cur" aria-hidden="true" style="transform:translate(${this.def.w * 0.72}px,${this.def.h * 0.86}px)"></i>`;
      this.mark(0);
      if (this.caption) this.caption.textContent = this.caption.dataset.caption;
    }

    /** Lights the step of the list beside the demo that the scene is showing. */
    mark(index) {
      this.steps.forEach((item, at) => {
        item.classList.toggle('now', at + 1 === index);
        item.classList.toggle('was', at + 1 < index);
      });
    }

    start() {
      if (this.on) return;
      this.on = true;
      this.host.classList.add('playing');
      this.run(++this.gen);
    }

    stop() {
      this.on = false;
      this.gen++;
      this.host.classList.remove('playing');
    }

    async run(gen) {
      const instant = reduced.matches;
      const t = tools(this, gen, instant);
      try {
        for (;;) {
          this.reset();
          await this.def.play(t);
          if (instant) return; // the end state stays on screen
          await t.wait(this.def.hold ?? 3000);
        }
      } catch (error) {
        if (error !== STOP) console.error(error);
      }
    }
  }

  function tools(player, gen, instant) {
    const stage = player.stage;
    const alive = () => {
      if (player.gen !== gen) throw STOP;
    };
    const $ = (query) => (typeof query === 'string' ? stage.querySelector(query) : query);
    const $$ = (query) => [...stage.querySelectorAll(query)];

    const wait = (ms) =>
      new Promise((resolve, reject) => {
        if (player.gen !== gen) return reject(STOP);
        if (instant || ms <= 0) return resolve();
        let left = ms;
        let last = performance.now();
        const tick = (now) => {
          if (player.gen !== gen) return reject(STOP);
          // A frame that took long (a hidden tab coming back) counts as one short frame.
          if (!paused) left -= Math.min(now - last, 100);
          last = now;
          if (left <= 0) resolve();
          else requestAnimationFrame(tick);
        };
        requestAnimationFrame(tick);
      });

    /** Where an element's middle is, in the stage's own unscaled pixels. */
    const middle = (el) => {
      const a = stage.getBoundingClientRect();
      const b = el.getBoundingClientRect();
      return [(b.left - a.left + b.width / 2) / player.scale, (b.top - a.top + b.height / 2) / player.scale];
    };
    const cursor = () => stage.querySelector('.cur');

    const t = {
      $,
      $$,
      wait,
      instant,
      step(index) {
        alive();
        player.mark(index);
      },
      say(text) {
        alive();
        if (player.caption) player.caption.textContent = text;
      },
      on(query, name = 'on') {
        alive();
        for (const el of typeof query === 'string' ? $$(query) : [query]) el.classList.add(name);
      },
      off(query, name = 'on') {
        alive();
        for (const el of typeof query === 'string' ? $$(query) : [query]) el.classList.remove(name);
      },
      set(query, html) {
        alive();
        $(query).innerHTML = html;
      },
      text(query, text) {
        alive();
        $(query).textContent = text;
      },
      async type(query, text, speed = 26) {
        alive();
        const el = $(query);
        if (instant) {
          el.textContent += text;
          return;
        }
        el.classList.add('typing');
        for (const letter of text) {
          el.textContent += letter;
          await wait(letter === ' ' ? speed * 1.6 : speed);
        }
        el.classList.remove('typing');
      },
      async move(query, ms = 560) {
        alive();
        const [x, y] = middle($(query));
        const pointer = cursor();
        pointer.classList.add('on');
        pointer.style.transitionDuration = `${instant ? 0 : ms}ms`;
        pointer.style.transform = `translate(${x}px,${y}px)`;
        await wait(ms + 80);
      },
      async click(query) {
        const el = $(query);
        await t.move(el);
        const pointer = cursor();
        pointer.classList.add('tap');
        el.classList.add('press');
        await wait(180);
        pointer.classList.remove('tap');
        el.classList.remove('press');
        await wait(140);
      },
      hide() {
        cursor()?.classList.remove('on');
      },
      async count(query, from, to, ms, format = (value) => String(Math.round(value))) {
        alive();
        const el = $(query);
        const frames = instant ? 1 : Math.max(1, Math.round(ms / 40));
        for (let frame = 1; frame <= frames; frame++) {
          el.textContent = format(from + ((to - from) * frame) / frames);
          await wait(40);
        }
      },
      /** Moves an element into another parent and slides it there from where it was. */
      async flip(query, parent, before = null, ms = 520) {
        alive();
        const el = $(query);
        const was = el.getBoundingClientRect();
        $(parent).insertBefore(el, before);
        if (instant) return;
        const is = el.getBoundingClientRect();
        el.style.transition = 'none';
        el.style.transform = `translate(${(was.left - is.left) / player.scale}px,${(was.top - is.top) / player.scale}px)`;
        el.getBoundingClientRect(); // make the browser take the start position before the slide
        el.style.transition = `transform ${ms}ms cubic-bezier(.2,.8,.2,1)`;
        el.style.transform = '';
        el.classList.add('moving');
        await wait(ms + 40);
        el.style.transition = '';
        el.classList.remove('moving');
      },
    };
    // A tool's promise rejects with STOP when its scene is stopped. A scene may leave one
    // unawaited (a counter that runs beside the script), so each gets a listener here and
    // never counts as an unhandled rejection. Whoever awaits it still sees the stop.
    for (const name of ['wait', 'type', 'move', 'click', 'count', 'flip']) {
      const tool = t[name];
      t[name] = (...args) => {
        const result = tool(...args);
        result.catch(() => {});
        return result;
      };
    }
    return t;
  }

  function boot() {
    for (const host of document.querySelectorAll('[data-demo]')) {
      const def = scenes.get(host.dataset.demo);
      if (def) players.push(new Player(host, def));
    }
    const seen = new IntersectionObserver(
      (entries) => {
        for (const entry of entries) {
          const player = players.find((item) => item.host === entry.target);
          if (entry.isIntersecting) player.start();
          else player.stop();
        }
      },
      { threshold: 0.35 },
    );
    for (const player of players) seen.observe(player.host);
    reduced.addEventListener('change', () => {
      for (const player of players) if (player.on) (player.stop(), player.start());
    });

    const pause = document.querySelector('[data-pause]');
    pause?.addEventListener('click', () => {
      paused = !paused;
      document.documentElement.classList.toggle('paused', paused);
      pause.setAttribute('aria-pressed', String(paused));
      pause.querySelector('span').textContent = paused ? 'Play demos' : 'Pause demos';
    });

    for (const button of document.querySelectorAll('[data-copy]')) {
      button.addEventListener('click', async () => {
        try {
          await navigator.clipboard.writeText(button.dataset.copy);
          const label = button.querySelector('span');
          const before = label.textContent;
          label.textContent = 'Copied';
          setTimeout(() => (label.textContent = before), 1400);
        } catch {
          /* no clipboard without a secure context: the command is on the page to select */
        }
      });
    }

    // The link of the section on screen is marked in the top bar.
    const links = new Map([...document.querySelectorAll('.nav-links a')].map((link) => [link.getAttribute('href').slice(1), link]));
    const here = new IntersectionObserver(
      (entries) => {
        for (const entry of entries) if (entry.isIntersecting) for (const [id, link] of links) link.classList.toggle('here', id === entry.target.id);
      },
      { rootMargin: '-45% 0px -50% 0px' },
    );
    for (const id of links.keys()) {
      const section = document.getElementById(id);
      if (section) here.observe(section);
    }
  }

  window.Deck = { scene: (name, def) => scenes.set(name, def) };
  document.addEventListener('DOMContentLoaded', boot);
})();
