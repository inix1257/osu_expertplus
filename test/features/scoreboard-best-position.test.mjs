import { test } from "node:test";
import assert from "node:assert/strict";
import { loadScripts } from "../helpers/load-script.mjs";

class FakeIO {
  static all = [];
  constructor(cb) {
    this.cb = cb;
    this.targets = new Set();
    this.disconnected = false;
    FakeIO.all.push(this);
  }
  observe(t) {
    this.targets.add(t);
  }
  unobserve(t) {
    this.targets.delete(t);
  }
  disconnect() {
    this.disconnected = true;
    this.targets.clear();
  }
  showAll() {
    this.cb(
      [...this.targets].map((target) => ({ target, isIntersecting: true })),
    );
  }
}

const makeRow = (userId, scoreId, rankBadge = false) => `
  <tr class="beatmap-scoreboard-table__body-row">
    <td>
      <a class="js-usercard" data-user-id="${userId}" href="/users/${userId}">u${userId}</a>${
        rankBadge
          ? `<span class="oep-scoreboard-rank-badge" data-oep-rank-user="${userId}">#5</span>`
          : ""
      }
    </td>
    <td>
      <a class="beatmap-scoreboard-table__cell-content beatmap-scoreboard-table__cell-content--score" href="https://osu.ppy.sh/scores/osu/${scoreId}">999,000</a>
    </td>
  </tr>`;

function setup(rowsHtml, fetchUserScoresPage, { enabled = true } = {}) {
  const { window } = loadScripts(["src/utils/dom.js"], {
    url: "https://osu.ppy.sh/beatmapsets/1#osu/2",
  });
  let isOn = enabled;
  window.OsuExpertPlus.api = { fetchUserScoresPage };
  window.OsuExpertPlus.settings = {
    IDS: {
      SCOREBOARD_GLOBAL_RANK: "rank",
      SCOREBOARD_BEST_POSITION: "bestPos",
    },
    isEnabled: (id) => (id === "bestPos" ? isOn : false),
  };
  FakeIO.all = [];
  for (const key of [
    "window",
    "document",
    "location",
    "Element",
    "Node",
    "HTMLElement",
    "HTMLAnchorElement",
    "OsuExpertPlus",
  ]) {
    Object.defineProperty(globalThis, key, {
      value: key === "window" ? window : window[key],
      configurable: true,
      writable: true,
    });
  }
  globalThis.IntersectionObserver = FakeIO;
  window.document.body.innerHTML = `<div id="root"><table><tbody>${rowsHtml}</tbody></table></div>`;
  return {
    window,
    root: window.document.getElementById("root"),
    setEnabled(next) {
      isOn = next;
    },
  };
}

const flush = () => new Promise((r) => setTimeout(r, 0));

const { syncBeatmapScoreboardBestPositions, disposeScoreboardBestPositions } =
  await import("../../src/features/scoreboard/best-position.js");

test("disabled setting removes badges and makes no requests", async () => {
  const calls = [];
  const { root } = setup(
    makeRow(101, 5001),
    async (...args) => {
      calls.push(args);
      return { ok: true, json: async () => [] };
    },
    { enabled: false },
  );
  root
    .querySelector(".beatmap-scoreboard-table__body-row")
    .setAttribute("data-oep-bp-status", "loaded");
  root
    .querySelector(".js-usercard")
    .insertAdjacentHTML(
      "afterend",
      '<span class="oep-scoreboard-best-position">BP #1</span>',
    );

  syncBeatmapScoreboardBestPositions(root);
  await flush();
  assert.equal(calls.length, 0);
  assert.equal(root.querySelector(".oep-scoreboard-best-position"), null);
  assert.equal(
    root
      .querySelector(".beatmap-scoreboard-table__body-row")
      .getAttribute("data-oep-bp-status"),
    null,
  );
  assert.equal(FakeIO.all.length, 0);
});

test("fetches with low priority and AbortSignal, deduplicates per user, and paints after rank badge", async () => {
  const calls = [];
  const { root } = setup(
    makeRow(201, 6001, true) + makeRow(201, 6002, false),
    async (userId, type, query, options) => {
      calls.push({ userId, type, query, options });
      return {
        ok: true,
        json: async () => ({
          items: [{ id: 9999 }, { id: 6001 }, { id: 8888 }],
        }),
      };
    },
  );

  syncBeatmapScoreboardBestPositions(root);
  FakeIO.all.at(-1).showAll();
  await flush();

  assert.equal(calls.length, 1, "same user/mode fetched only once");
  assert.equal(calls[0].userId, 201);
  assert.equal(calls[0].type, "best");
  assert.deepEqual(calls[0].query, { mode: "osu", limit: 100, offset: 0 });
  assert.equal(calls[0].options.priority, "low");
  assert.equal(calls[0].options.signal?.aborted, false);

  const firstRank = root.querySelector(".oep-scoreboard-rank-badge");
  assert.equal(firstRank.nextElementSibling?.textContent, "BP #2");
  const rows = root.querySelectorAll(".beatmap-scoreboard-table__body-row");
  assert.equal(rows[0].getAttribute("data-oep-bp-status"), "loaded");
  assert.equal(rows[1].getAttribute("data-oep-bp-status"), "miss");
  const missBadge = rows[1].querySelector(".oep-scoreboard-best-position");
  assert.equal(missBadge?.textContent, "BP ✕");
  assert.equal(
    missBadge?.classList.contains("oep-scoreboard-best-position--miss"),
    true,
  );

  // Cached miss does not trigger another fetch on refresh.
  syncBeatmapScoreboardBestPositions(root);
  await flush();
  assert.equal(calls.length, 1);
  disposeScoreboardBestPositions();
});

test("disposeScoreboardBestPositions disconnects observer and aborts signal", async () => {
  let seenSignal;
  const { root } = setup(makeRow(301, 7001), (_u, _t, _q, options) => {
    seenSignal = options.signal;
    return new Promise(() => {});
  });

  syncBeatmapScoreboardBestPositions(root);
  const io = FakeIO.all.at(-1);
  io.showAll();
  await flush();

  assert.equal(seenSignal.aborted, false);
  const pendingBadge = root.querySelector(".oep-scoreboard-best-position");
  assert.equal(pendingBadge?.textContent, "BP …");
  assert.equal(
    pendingBadge?.classList.contains("oep-scoreboard-best-position--pending"),
    true,
  );
  disposeScoreboardBestPositions();
  assert.equal(io.disconnected, true);
  assert.equal(seenSignal.aborted, true);
});

test("refilled row ignores stale response and drops old badge", async () => {
  let answer;
  const { root } = setup(
    makeRow(401, 8001),
    () =>
      new Promise((resolve) => {
        answer = resolve;
      }),
  );

  syncBeatmapScoreboardBestPositions(root);
  FakeIO.all.at(-1).showAll();
  await flush();

  // osu-web reuses the row for a different score while the fetch is in flight.
  root
    .querySelector("a.beatmap-scoreboard-table__cell-content--score")
    .setAttribute("href", "https://osu.ppy.sh/scores/osu/8002");

  answer({ ok: true, json: async () => [{ id: 8001 }] });
  await flush();
  assert.notEqual(
    root.querySelector(".oep-scoreboard-best-position")?.textContent,
    "BP #1",
  );
  // Next sync drops the stale 8001 badge and shows the cached miss for 8002.
  syncBeatmapScoreboardBestPositions(root);
  const badge = root.querySelector(".oep-scoreboard-best-position");
  assert.equal(badge?.getAttribute("data-oep-bp-score"), "8002");
  assert.equal(badge?.textContent, "BP ✕");
  disposeScoreboardBestPositions();
});

test("failed request enters backoff instead of retrying immediately on refresh", async () => {
  let count = 0;
  const { root } = setup(makeRow(501, 9001), async () => {
    count += 1;
    return { ok: false, status: 500, json: async () => ({}) };
  });

  syncBeatmapScoreboardBestPositions(root);
  FakeIO.all.at(-1).showAll();
  await flush();
  assert.equal(count, 1);

  syncBeatmapScoreboardBestPositions(root);
  FakeIO.all.at(-1)?.showAll();
  await flush();
  assert.equal(count, 1, "error backoff prevents immediate retry");
  const row = root.querySelector(".beatmap-scoreboard-table__body-row");
  assert.equal(row.getAttribute("data-oep-bp-status"), "error");
  const errBadge = row.querySelector(".oep-scoreboard-best-position");
  assert.equal(errBadge?.textContent, "BP !");
  assert.equal(
    errBadge?.classList.contains("oep-scoreboard-best-position--error"),
    true,
  );
  disposeScoreboardBestPositions();
});

test("stale aborted request settling after a newer request starts does not clear the newer lock or waiters", async () => {
  const pending = [];
  const { root } = setup(makeRow(601, 10001), (_u, _t, _q, options) => {
    return new Promise((resolve, reject) => {
      pending.push({ resolve, reject, signal: options.signal });
    });
  });

  // Request #1 starts, then dispose aborts it before it settles.
  syncBeatmapScoreboardBestPositions(root);
  FakeIO.all.at(-1).showAll();
  await flush();
  assert.equal(pending.length, 1);
  disposeScoreboardBestPositions();
  assert.equal(pending[0].signal.aborted, true);

  // Request #2 starts for the same user/mode while Request #1 is still settling.
  syncBeatmapScoreboardBestPositions(root);
  FakeIO.all.at(-1).showAll();
  await flush();
  assert.equal(pending.length, 2);

  // Now Request #1 rejects with AbortError.
  pending[0].reject(
    Object.assign(new Error("aborted"), { name: "AbortError" }),
  );
  await flush();

  // Request #2's waiters must still be painted when Request #2 resolves.
  pending[1].resolve({ ok: true, json: async () => [{ id: 10001 }] });
  await flush();
  assert.equal(
    root.querySelector(".oep-scoreboard-best-position")?.textContent,
    "BP #1",
  );
  disposeScoreboardBestPositions();
});

test("repeated refreshes while in flight do not re-observe or trigger duplicate fetches", async () => {
  let resolveFetch;
  let count = 0;
  const { root } = setup(makeRow(701, 11001), () => {
    count += 1;
    return new Promise((resolve) => {
      resolveFetch = resolve;
    });
  });

  syncBeatmapScoreboardBestPositions(root);
  const io = FakeIO.all.at(-1);
  io.showAll();
  await flush();
  assert.equal(count, 1);
  assert.equal(io.targets.size, 0);

  // Repeated sync while the request is still in flight must not re-observe the row.
  syncBeatmapScoreboardBestPositions(root);
  assert.equal(io.targets.size, 0);

  resolveFetch({ ok: true, json: async () => [{ id: 11001 }] });
  await flush();
  assert.equal(
    root.querySelectorAll(".oep-scoreboard-best-position").length,
    1,
  );
  disposeScoreboardBestPositions();
});

test("ruleset change while a request is in flight skips painting the stale badge", async () => {
  let resolveFetch;
  const { window, root } = setup(makeRow(801, 12001), () => {
    return new Promise((resolve) => {
      resolveFetch = resolve;
    });
  });

  syncBeatmapScoreboardBestPositions(root);
  FakeIO.all.at(-1).showAll();
  await flush();

  // Navigate to a different ruleset while the osu lookup is in flight.
  window.location.hash = "#taiko/2";
  resolveFetch({ ok: true, json: async () => [{ id: 12001 }] });
  await flush();
  assert.notEqual(
    root.querySelector(".oep-scoreboard-best-position")?.textContent,
    "BP #1",
  );
  disposeScoreboardBestPositions();
});

test("different score on the same beatmap in top 100 shows BP ≠#N with compact hover card", async () => {
  const { window, root } = setup(makeRow(850, 14001), async () => ({
    ok: true,
    json: async () => [
      { id: 1 },
      {
        id: 14002,
        ruleset_id: 0,
        beatmap: { id: 2 },
        accuracy: 0.9912,
        rank: "S",
        mods: [
          { acronym: "HD" },
          { acronym: "DT", settings: { speed_change: 1.35 } },
        ],
        pp: 612.345,
        max_combo: 1234,
        total_score: 1023456,
        statistics: { great: 500, ok: 5, meh: 1, miss: 0 },
        ended_at: "2026-12-10T12:00:00Z",
      },
    ],
  }));

  syncBeatmapScoreboardBestPositions(root);
  FakeIO.all.at(-1).showAll();
  await flush();

  const row = root.querySelector(".beatmap-scoreboard-table__body-row");
  const badge = row.querySelector(".oep-scoreboard-best-position");
  assert.equal(row.getAttribute("data-oep-bp-status"), "other");
  assert.equal(badge?.textContent, "BP ≠#2");
  assert.equal(
    badge?.classList.contains("oep-scoreboard-best-position--other"),
    true,
  );
  assert.equal(
    badge?.hasAttribute("title"),
    false,
    "native title tooltip omitted when styled hover card is used",
  );

  // Hovering the badge opens the compact popover with formatted score details.
  badge.dispatchEvent(new window.MouseEvent("mouseover", { bubbles: true }));
  const popover = window.document.querySelector(".oep-bp-popover");
  assert.ok(popover, "popover is mounted");
  assert.equal(popover.classList.contains("oep-bp-popover--visible"), true);
  assert.equal(
    popover.querySelector(".oep-bp-popover__link")?.getAttribute("href"),
    "https://osu.ppy.sh/scores/14002",
  );
  const text = popover.textContent || "";
  assert.match(text, /BP #2/);
  assert.match(text, /99\.12%/);
  assert.equal(
    popover.querySelector(".oep-bp-popover__grade")?.textContent,
    "S",
  );
  assert.match(text, /612\.35pp/);
  assert.match(text, /1,234x/);
  assert.match(text, /DT 1\.35×/);
  assert.match(text, /HD/);
  assert.match(text, /1,023,456/);
  assert.match(text, /2026-12-10/);
  assert.equal(
    popover.querySelector(".oep-score-stats__val--300")?.textContent,
    "500",
  );
  assert.equal(
    popover.querySelector(".oep-score-stats__val--100")?.textContent,
    "5",
  );
  assert.equal(
    popover.querySelector(".oep-score-stats__val--miss")?.textContent,
    "0",
  );

  // Disposing cleans up the popover element.
  disposeScoreboardBestPositions();
  assert.equal(window.document.querySelector(".oep-bp-popover"), null);
});

test("HTTP 429 triggers a shared cooldown and auto-retries deferred rows after it ends", async () => {
  const attempts = new Map();
  const { root } = setup(
    makeRow(901, 13001) + makeRow(902, 13002),
    async (u) => {
      const n = (attempts.get(u) || 0) + 1;
      attempts.set(u, n);
      // First hit returns 429 with a short Retry-After so the retry runs in-test.
      if (n === 1) {
        return {
          ok: false,
          status: 429,
          headers: { get: (k) => (k === "Retry-After" ? "0.05" : null) },
          json: async () => ({}),
        };
      }
      const id = u === 901 ? 13001 : 13002;
      return { ok: true, json: async () => [{ id }] };
    },
  );

  syncBeatmapScoreboardBestPositions(root);
  FakeIO.all.at(-1).showAll();
  await flush();

  const rows = root.querySelectorAll(".beatmap-scoreboard-table__body-row");
  assert.equal(rows[0].getAttribute("data-oep-bp-status"), "cooldown");
  assert.equal(rows[1].getAttribute("data-oep-bp-status"), "cooldown");
  assert.equal(
    rows[0].querySelector(".oep-scoreboard-best-position")?.textContent,
    "BP ↻",
  );
  assert.equal(
    rows[0]
      .querySelector(".oep-scoreboard-best-position")
      ?.classList.contains("oep-scoreboard-best-position--cooldown"),
    true,
  );

  // Extra refresh during cooldown does not hammer the endpoint.
  const duringCooldown = [...attempts.values()].reduce((a, b) => a + b, 0);
  syncBeatmapScoreboardBestPositions(root);
  FakeIO.all.at(-1)?.showAll();
  await flush();
  assert.equal(
    [...attempts.values()].reduce((a, b) => a + b, 0),
    duringCooldown,
    "429 cooldown blocks immediate retries",
  );

  // Wait past Retry-After: deferred rows retry automatically and recover.
  await new Promise((r) => setTimeout(r, 100));
  await flush();
  assert.equal(rows[0].getAttribute("data-oep-bp-status"), "loaded");
  assert.equal(rows[1].getAttribute("data-oep-bp-status"), "loaded");
  assert.deepEqual(
    [...root.querySelectorAll(".oep-scoreboard-best-position")].map(
      (b) => b.textContent,
    ),
    ["BP #1", "BP #1"],
  );
  disposeScoreboardBestPositions();
});
