// Takes public/mono.jpg, the picture a link to /mono is shared with: the page's own specimen on
// the paper, 1200x630 at 2x. Run it after a build, and again whenever the font or the specimen
// changes:
//
//   bun build.ts && bun scripts/card.ts
//
// It serves dist/ itself, so nothing else has to be running. Needs Chromium at
// /Applications/Chromium.app (or CHROMIUM=/path/to/binary), like scripts/shots.ts, and talks to
// it the same way, over the DevTools socket.

import { tmpdir } from "node:os";
import { join, resolve, sep } from "node:path";

const CHROMIUM = process.env.CHROMIUM ?? "/Applications/Chromium.app/Contents/MacOS/Chromium";
const WIDTH = 1200;
const HEIGHT = 630;
const SCALE = 2;
// wider than the card, so the specimen is set at its full size and the card is cut from around it
const VIEWPORT = 1280;
const OUT = "public/mono.jpg";

const root = resolve("dist");
const server = Bun.serve({
  port: 0,
  async fetch(req) {
    const path = decodeURIComponent(new URL(req.url).pathname);
    const file = resolve(root, `.${/\.[a-z0-9]+$/i.test(path) ? path : `${path}.html`}`);
    if (!file.startsWith(root + sep) || !(await Bun.file(file).exists())) return new Response("Not found", { status: 404 });
    return new Response(Bun.file(file));
  },
});

const chromium = Bun.spawn(
  [CHROMIUM, "--headless=new", "--remote-debugging-port=0", `--user-data-dir=${join(tmpdir(), `toyon-card-${process.pid}`)}`, "--hide-scrollbars", "--no-first-run", "about:blank"],
  { stderr: "pipe", stdout: "ignore" },
);
try {
  // Chromium prints the socket it listens on once it is up.
  let log = "";
  const reader = chromium.stderr.getReader();
  const decoder = new TextDecoder();
  while (!/DevTools listening on (ws:\S+)/.test(log)) {
    const { value, done } = await reader.read();
    if (done) throw new Error(`Chromium exited before listening:\n${log}`);
    log += decoder.decode(value);
  }
  const http = /DevTools listening on (ws:\S+)/.exec(log)![1].replace(/^ws:\/\/([^/]+)\/.*$/, "http://$1");
  const target = (await (await fetch(`${http}/json/list`)).json()).find((t: any) => t.type === "page");
  const ws = new WebSocket(target.webSocketDebuggerUrl);
  await new Promise((ok, no) => {
    ws.onopen = ok;
    ws.onerror = () => no(new Error("could not reach the page's DevTools socket"));
  });
  let id = 0;
  const waiting = new Map<number, { ok: (v: any) => void; no: (e: Error) => void }>();
  ws.onmessage = (ev) => {
    const m = JSON.parse(String(ev.data));
    const w = waiting.get(m.id);
    if (!w) return;
    waiting.delete(m.id);
    m.error ? w.no(new Error(m.error.message)) : w.ok(m.result);
  };
  const send = (method: string, params: object = {}): Promise<any> => {
    ws.send(JSON.stringify({ id: ++id, method, params }));
    return new Promise((ok, no) => waiting.set(id, { ok, no }));
  };
  const evaluate = async (expression: string) => (await send("Runtime.evaluate", { expression, returnByValue: true, awaitPromise: true })).result.value;

  await send("Page.enable");
  await send("Emulation.setDeviceMetricsOverride", { width: VIEWPORT, height: HEIGHT, deviceScaleFactor: SCALE, mobile: false });
  await send("Page.navigate", { url: `${server.url}mono` });
  const end = Date.now() + 15000;
  while (!(await evaluate(`document.readyState === "complete" && !!document.querySelector(".specimen pre")`).catch(() => false))) {
    if (Date.now() > end) throw new Error("gave up waiting for /mono; run bun build.ts first");
    await Bun.sleep(100);
  }
  // The specimen alone, in the middle of the card: everything else on the page keeps its place
  // and is not drawn. Both weights have to be in before the picture is taken.
  const [x, y, w, h] = await evaluate(`(async () => {
    for (const el of document.querySelectorAll("body > *, main > *")) if (!el.matches("main, .specimen")) el.style.visibility = "hidden";
    await Promise.all([document.fonts.load('400 16px "Toyon Mono"'), document.fonts.load('700 16px "Toyon Mono"')]);
    await document.fonts.ready;
    const r = document.querySelector(".specimen pre").getBoundingClientRect();
    return [r.left + scrollX, r.top + scrollY, r.width, r.height];
  })()`);
  if (w > WIDTH || h > HEIGHT) throw new Error(`the specimen is ${w}x${h}, larger than the card`);
  const shot = await send("Page.captureScreenshot", {
    format: "jpeg",
    quality: 88,
    captureBeyondViewport: true,
    // in CSS px; the device scale factor already makes the capture 2x
    clip: { x: x + w / 2 - WIDTH / 2, y: y + h / 2 - HEIGHT / 2, width: WIDTH, height: HEIGHT, scale: 1 },
  });
  await Bun.write(OUT, Buffer.from(shot.data, "base64"));
  console.log(`wrote ${OUT}, ${WIDTH * SCALE}x${HEIGHT * SCALE}`);
} finally {
  chromium.kill();
  server.stop(true);
}
process.exit(0);
