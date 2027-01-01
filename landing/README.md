# Landing page

A one-page site for the project, under the working name **Quarterdeck**. Every feature has a
small animated demo that plays while it is on screen, so a visitor sees what it does without
reading much.

It is plain HTML, CSS and JavaScript: no build step and no dependencies. It is not part of the
npm package.

## Preview

Open `index.html` in a browser, or serve the folder:

```sh
python3 -m http.server 4596 --directory landing
```

Then open http://127.0.0.1:4596/.

## Files

| File | What it holds |
| --- | --- |
| `index.html` | The page: the text of each section, and a `data-demo="name"` box where a demo goes. |
| `styles.css` | The page's styles first, then the small mock interface the demos are drawn with. Light and dark follow the system. |
| `engine.js` | The player. It scales each demo to the width it has, plays it only while it is on screen, loops it, and handles pause and replay. |
| `demos.js` | The demos, one `scene('name', { w, h, html, play(t) })` each. |

## Changing a demo

A scene is a fixed-size stage (`w` by `h` pixels, scaled to fit) and a script. The script uses
the tools it is given: `t.wait(ms)`, `t.click(query)`, `t.type(query, text)`, `t.on(query, class)`,
`t.text(query, text)`, `t.count(...)`, `t.flip(...)`. `t.step(n)` lights the matching line of
the list beside a demo, and `t.say(text)` sets the caption under a card.

The end state of a scene matters: with "reduce motion" on, each demo is shown once in its end
state and does not move.

Everything shown is sample data (`acme/shop`, `SHOP-142`). Keep it that way.

## Changing the name

The name is written out in `index.html` and in three scenes of `demos.js` (`running`, `phone`,
`macapp`). Find and replace `Quarterdeck`. The install commands on the page are the real ones
(`orca-deck …`) and must stay as they are until the package is renamed.

## Publishing

Any static host works: point it at this folder. For GitHub Pages, publish the `landing/` folder
with a Pages workflow, or copy it to a `docs/` folder and choose that in the repository's Pages
settings.
