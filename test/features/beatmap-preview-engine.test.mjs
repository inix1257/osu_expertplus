import { test } from "node:test";
import assert from "node:assert/strict";
import { loadScripts } from "../helpers/load-script.mjs";

// The page module is played by the test: it defines a fake BeatmapEngine and
// fires the loader's ready event (as in beatmap-preview-loader.test.mjs).
const { window } = loadScripts([], { url: "https://osu.ppy.sh/beatmapsets/1" });
for (const key of ["window", "document", "Event"]) {
  Object.defineProperty(globalThis, key, {
    value: key === "window" ? window : window[key],
    configurable: true,
    writable: true,
  });
}

const engines = [];
class BeatmapEngine {
  constructor(root, options) {
    this.root = root;
    this.options = options;
    this.log = [];
    this.isPlaying = true;
    this.rendering = true;
    engines.push(this);
  }
  init() {
    this.log.push("init");
    return new Promise((resolve, reject) => {
      this.finishInit = resolve;
      this.failInit = reject;
    });
  }
  pause() {
    this.isPlaying = false;
  }
  destroy() {
    this.log.push("destroy");
  }
  resize() {}
  setRendering(on) {
    this.rendering = on;
  }
  isRendering() {
    return this.rendering;
  }
}

const engineMod =
  await import("../../src/features/beatmap-preview/shared-engine.js");
const { loadBeatmapEngineClass } =
  await import("../../src/features/beatmap-preview/loader.js");
const loading = loadBeatmapEngineClass();
window.__oepBeatmapEngine = BeatmapEngine;
window.dispatchEvent(new window.Event("oep-beatmap-renderer-esm-ready"));
await loading;

const tick = () => new Promise((r) => setTimeout(r, 0));
const doc = window.document;
const host = () => {
  const el = doc.createElement("div");
  doc.body.appendChild(el);
  return el;
};

test("B31: destroyed during init → the acquire fails, the engine is destroyed after init", async () => {
  const acquiring = engineMod.acquireSharedEngine(host());
  await tick();
  const [eng] = engines.slice(-1);
  engineMod.destroySharedEngineHard();
  assert.equal(doc.querySelector("[data-oep-beatmap-engine-root]"), null);
  assert.equal(eng.isPlaying, false, "paused at once");
  assert.deepEqual(eng.log, ["init"], "destroyed after init");
  eng.finishInit();
  await assert.rejects(acquiring, /Preview closed/);
  await tick();
  assert.deepEqual(eng.log, ["init", "destroy"]);
});

test("B88: a load in progress finishes before its engine is destroyed", async () => {
  const slot = host();
  let finishLoad;
  let loading;
  const waiting = new Promise((r) => (loading = r));
  let loaded = false;
  const load = engineMod.runEngineLoad(async () => {
    const acquiring = engineMod.acquireSharedEngine(slot);
    await tick();
    engines.at(-1).finishInit();
    const eng = await acquiring;
    const done = new Promise((r) => (finishLoad = r));
    loading();
    await done;
    loaded = true;
    return eng;
  });
  await waiting;
  const eng = engines.at(-1);
  assert.equal(engineMod.sharedEngine, eng);

  engineMod.destroySharedEngineHard();
  assert.equal(engineMod.sharedEngine, null);
  assert.equal(slot.childElementCount, 0, "the root leaves at once");
  await tick();
  assert.equal(eng.log.includes("destroy"), false, "not while loading");

  finishLoad();
  await load;
  await tick();
  assert.equal(loaded, true);
  assert.equal(eng.log.at(-1), "destroy");
});

test("B86: after a destroy the next acquire creates a new engine", async () => {
  const slot = host();
  const acquiring = engineMod.acquireSharedEngine(slot);
  await tick();
  const first = engines.at(-1);
  first.finishInit();
  assert.equal(await acquiring, first);
  engineMod.destroySharedEngineHard();

  const again = engineMod.acquireSharedEngine(slot);
  await tick();
  const second = engines.at(-1);
  assert.notEqual(second, first);
  second.finishInit();
  assert.equal(await again, second);
  assert.equal(
    slot.querySelectorAll("[data-oep-beatmap-engine-root]").length,
    1,
  );
  await tick();
  assert.equal(first.log.at(-1), "destroy");
  assert.equal(second.log.includes("destroy"), false);
});

test("a failed init drops the engine, so opening again starts a new one", async () => {
  engineMod.destroySharedEngineHard();
  const slot = host();
  const acquiring = engineMod.acquireSharedEngine(slot);
  await tick();
  const failed = engines.at(-1);
  failed.failInit(new Error("Failed to fetch approachcircle.png: 503"));
  await assert.rejects(acquiring, /503/);
  assert.equal(engineMod.sharedEngine, null);
  assert.equal(slot.childElementCount, 0, "its root leaves");
  await tick();
  assert.equal(failed.log.at(-1), "destroy");

  const again = engineMod.acquireSharedEngine(slot);
  await tick();
  const fresh = engines.at(-1);
  assert.notEqual(fresh, failed);
  fresh.finishInit();
  assert.equal(await again, fresh);
});

test("the engine gets the site's options", () => {
  assert.ok(engines.length > 0);
  for (const eng of engines) {
    assert.deepEqual(eng.options, {
      assetBaseUrl:
        "https://cdn.jsdelivr.net/gh/inix1257/osu-beatmap-renderer@v0.2.0/assets",
      audioCrossOrigin: null,
      previewClip: { maxDurationMs: 10000 },
      backgroundFit: "contain",
      backgroundTint: 0x5a5a5a,
    });
  }
});

test("B87: rendering stops and starts through the engine", () => {
  const eng = engineMod.sharedEngine;
  engineMod.setSharedEngineRendering(false);
  assert.equal(eng.isRendering(), false);
  engineMod.setSharedEngineRendering(true);
  assert.equal(eng.isRendering(), true);
  engineMod.destroySharedEngineHard();
  engineMod.setSharedEngineRendering(false); // no engine: nothing to do
});
