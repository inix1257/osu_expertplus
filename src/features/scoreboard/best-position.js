/**
 * Best-performance position badges (e.g. `BP #12`) next to scoreboard player
 * names, fetched lazily as rows come near the viewport through the shared
 * low-priority limiter queue in `OsuExpertPlus.api`.
 */

import { createLogger } from "../../core/log.js";
import {
  modAcronym,
  modRateLabel,
  RATE_DISPLAY,
  sortModsForDisplay,
} from "../../osu/mods.js";
import {
  ACCURACY_FORMAT,
  formatAccuracy,
  formatCombo,
  scoreGrade,
  statsCells,
} from "../../osu/score.js";
import { el, settingIds, settings } from "../legacy.js";
import {
  getBeatmapPageBeatmapId,
  getBeatmapPageRuleset,
  isScoreboardRowHidden,
  SCOREBOARD_ROW_SEL,
} from "./context.js";
import {
  SCOREBOARD_GLOBAL_RANK_BADGE_CLASS,
  scoreboardRowUserId,
} from "./global-rank.js";

export const SCOREBOARD_BEST_POSITION_BADGE_CLASS =
  "oep-scoreboard-best-position";

const SCOREBOARD_BEST_POSITION_LIMIT = 100;
const SCOREBOARD_BEST_POSITION_CACHE_TTL_MS = 10 * 60 * 1000;
const SCOREBOARD_BEST_POSITION_ERROR_BACKOFF_MS = 60 * 1000;
const SCOREBOARD_BEST_POSITION_MAX_COOLDOWN_MS = 5 * 60 * 1000;
const BADGE_SCORE_ATTR = "data-oep-bp-score";
const ROW_STATUS_ATTR = "data-oep-bp-status";
const SCORE_LINK_SEL = "a.beatmap-scoreboard-table__cell-content--score[href]";
const POPOVER_CLASS = "oep-bp-popover";
const POPOVER_VISIBLE_CLASS = "oep-bp-popover--visible";
const POPOVER_HIDE_DELAY_MS = 100;

const log = createLogger("scoreboard/best-position");

/**
 * @typedef {{
 *   position: number,
 *   scoreId: string|null,
 *   grade: string,
 *   pp: number|null,
 *   accuracy: string,
 *   combo: string,
 *   mods: { acronym: string, rate: string }[],
 *   stats: { value: number, className: string }[],
 *   totalScore: string,
 *   date: string,
 * }} OtherBpEntry
 * @typedef {{
 *   positions: Map<string, number>|null,
 *   byBeatmap: Map<string, OtherBpEntry>|null,
 *   ts: number,
 *   error?: boolean,
 * }} BestPositionCacheEntry
 * @type {Map<string, BestPositionCacheEntry>}
 */
const _bestPositionCache = new Map();

/** @type {WeakMap<HTMLElement, OtherBpEntry>}  Badge -> alternate BP score card data. */
const _badgeOtherBpData = new WeakMap();

/** @type {HTMLElement|null} */
let _bpPopover = null;
/** @type {HTMLElement|null} */
let _bpPopoverAnchor = null;
let _bpPopoverHideTimer = 0;
let _bpPopoverEventsBound = false;

/** @typedef {{ row: HTMLElement, userLink: HTMLElement, userId: number, scoreId: string, mode: string, beatmapId: string|null }} BestPositionWaiter */
/** @type {Map<string, BestPositionWaiter[]>} */
const _bestPositionWaiters = new Map();

/** @type {Map<string, object>}  key -> token for the active request */
const _bestPositionInFlight = new Map();

/** Module-level cooldown after a 429 so queued rows don't keep hitting it. */
let _bestPositionCooldownUntil = 0;

/** @type {Set<HTMLElement>}  Rows deferred during a 429 cooldown, retried when it ends. */
const _bestPositionRetryQueue = new Set();

let _bestPositionRetryTimer = 0;

/** @type {IntersectionObserver|null} */
let _bestPositionIo = null;

/** @type {Set<Element>} */
const _bestPositionObserved = new Set();

/** @type {AbortController|null} */
let _bestPositionAbort = null;

/**
 * @param {string} mode
 * @param {number} userId
 */
function bestPositionCacheKey(mode, userId) {
  return `${mode}|${userId}`;
}

/**
 * @param {HTMLElement} row
 * @returns {string|null}
 */
function scoreboardRowScoreId(row) {
  const link = row.querySelector(SCORE_LINK_SEL);
  const href = link?.getAttribute("href") || "";
  return href.match(/\/scores\/(?:[^/]+\/)?(\d+)/)?.[1] || null;
}

/** @param {HTMLElement} userLink */
function bestPositionBadgeOf(userLink) {
  const host = userLink.parentElement || userLink;
  return host.querySelector(`.${SCOREBOARD_BEST_POSITION_BADGE_CLASS}`);
}

/** @param {HTMLElement} userLink */
function rankBadgeOf(userLink) {
  const host = userLink.parentElement || userLink;
  return host.querySelector(`.${SCOREBOARD_GLOBAL_RANK_BADGE_CLASS}`);
}

const BADGE_STATE_META = Object.freeze({
  loaded: {
    className: SCOREBOARD_BEST_POSITION_BADGE_CLASS,
    title: "Position in best performance",
  },
  other: {
    className: `${SCOREBOARD_BEST_POSITION_BADGE_CLASS} ${SCOREBOARD_BEST_POSITION_BADGE_CLASS}--other`,
    title: "Different score on this map is in best performance",
  },
  miss: {
    className: `${SCOREBOARD_BEST_POSITION_BADGE_CLASS} ${SCOREBOARD_BEST_POSITION_BADGE_CLASS}--miss`,
    text: "BP ✕",
    title: "Not in top 100 best performance",
  },
  pending: {
    className: `${SCOREBOARD_BEST_POSITION_BADGE_CLASS} ${SCOREBOARD_BEST_POSITION_BADGE_CLASS}--pending`,
    text: "BP …",
    title: "Loading best performance position…",
  },
  cooldown: {
    className: `${SCOREBOARD_BEST_POSITION_BADGE_CLASS} ${SCOREBOARD_BEST_POSITION_BADGE_CLASS}--cooldown`,
    text: "BP ↻",
    title: "Rate limited (429) — retrying automatically",
  },
  error: {
    className: `${SCOREBOARD_BEST_POSITION_BADGE_CLASS} ${SCOREBOARD_BEST_POSITION_BADGE_CLASS}--error`,
    text: "BP !",
    title: "Failed to load best performance position",
  },
});

/**
 * Extract compact score details for the hover card without retaining raw API objects.
 * @param {object} score
 * @param {number} position
 * @returns {OtherBpEntry}
 */
function buildOtherBpEntry(score, position) {
  const pp = score?.pp != null ? Number(score.pp) : NaN;
  const combo = score?.max_combo != null ? Number(score.max_combo) : NaN;
  const total = Number(score?.total_score ?? score?.score);
  const dateRaw = String(score?.ended_at || score?.created_at || "");
  const mods = Array.isArray(score?.mods)
    ? sortModsForDisplay(score.mods)
        .map((m) => {
          const acronym = modAcronym(m);
          if (!acronym) return null;
          return { acronym, rate: modRateLabel(m, RATE_DISPLAY.scoreboard) };
        })
        .filter(Boolean)
    : [];
  const stats =
    score?.statistics && typeof score.statistics === "object"
      ? statsCells(score, { classes: "scoreboard", legacyOsuGreat: "300" }).map(
          ({ value, className }) => ({ value, className }),
        )
      : [];
  return {
    position,
    scoreId: score?.id != null ? String(score.id) : null,
    grade: score?.rank != null ? scoreGrade(score, { sanitize: true }) : "",
    pp: Number.isFinite(pp) ? pp : null,
    accuracy:
      score?.accuracy != null
        ? formatAccuracy(score.accuracy, ACCURACY_FORMAT.scoreboard)
        : "",
    combo: Number.isFinite(combo) && combo > 0 ? formatCombo(combo) : "",
    mods,
    stats,
    totalScore:
      Number.isFinite(total) && total > 0 ? total.toLocaleString("en-US") : "",
    date: /^\d{4}-\d{2}-\d{2}/.test(dateRaw) ? dateRaw.slice(0, 10) : "",
  };
}

function clearPopoverHideTimer() {
  if (_bpPopoverHideTimer) window.clearTimeout(_bpPopoverHideTimer);
  _bpPopoverHideTimer = 0;
}

function hideBpPopover() {
  clearPopoverHideTimer();
  _bpPopoverAnchor = null;
  if (_bpPopover) {
    _bpPopover.classList.remove(POPOVER_VISIBLE_CLASS);
    _bpPopover.setAttribute("aria-hidden", "true");
  }
}

function positionBpPopover(popover, anchor) {
  const r = anchor.getBoundingClientRect();
  const margin = 8;
  popover.style.left = "0px";
  popover.style.top = "0px";
  const pw = popover.offsetWidth;
  const ph = popover.offsetHeight;
  let left = r.right + margin;
  if (left + pw > window.innerWidth - margin) {
    left = Math.max(margin, r.left - pw - margin);
  }
  let top = r.top + r.height / 2 - ph / 2;
  top = Math.min(Math.max(margin, top), window.innerHeight - ph - margin);
  popover.style.left = `${left}px`;
  popover.style.top = `${top}px`;
}

/** @returns {HTMLElement} */
function ensureBpPopover() {
  if (!_bpPopover || !_bpPopover.isConnected) {
    _bpPopover = el("div", {
      class: POPOVER_CLASS,
      role: "tooltip",
      "aria-hidden": "true",
    });
    document.body.appendChild(_bpPopover);
  }
  return _bpPopover;
}

/**
 * @param {HTMLElement} badge
 * @param {OtherBpEntry} data
 */
function showBpPopover(badge, data) {
  clearPopoverHideTimer();
  const popover = ensureBpPopover();
  popover.textContent = "";

  const head = el(
    "div",
    { class: `${POPOVER_CLASS}__head` },
    el("span", { class: `${POPOVER_CLASS}__label` }, `BP #${data.position}`),
    el("span", { class: `${POPOVER_CLASS}__sub` }, "Other score on this map"),
  );
  if (data.scoreId) {
    head.appendChild(
      el(
        "a",
        {
          class: `${POPOVER_CLASS}__link`,
          href: `https://osu.ppy.sh/scores/${data.scoreId}`,
          target: "_blank",
          rel: "noopener noreferrer",
        },
        "View ↗",
      ),
    );
  }
  popover.appendChild(head);

  const main = el("div", { class: `${POPOVER_CLASS}__main` });
  if (data.grade) {
    main.appendChild(
      el("span", { class: `${POPOVER_CLASS}__grade` }, data.grade),
    );
  }
  if (data.pp != null) {
    main.appendChild(
      el("span", { class: `${POPOVER_CLASS}__pp` }, `${data.pp.toFixed(2)}pp`),
    );
  }
  if (data.accuracy) main.appendChild(el("span", {}, data.accuracy));
  if (data.combo) main.appendChild(el("span", {}, data.combo));
  const modsWrap = el("span", { class: `${POPOVER_CLASS}__mods` });
  if (data.mods.length) {
    for (const m of data.mods) {
      modsWrap.appendChild(
        el(
          "span",
          { class: `${POPOVER_CLASS}__mod` },
          m.rate ? `${m.acronym} ${m.rate}` : m.acronym,
        ),
      );
    }
  } else {
    modsWrap.appendChild(el("span", { class: `${POPOVER_CLASS}__mod` }, "NM"));
  }
  main.appendChild(modsWrap);
  popover.appendChild(main);

  const meta = el("div", { class: `${POPOVER_CLASS}__meta` });
  if (data.stats.length) {
    const statsWrap = el("span", { class: `${POPOVER_CLASS}__stats` });
    for (const s of data.stats) {
      statsWrap.appendChild(
        el("span", { class: s.className }, String(s.value)),
      );
    }
    meta.appendChild(statsWrap);
  }
  const footParts = [data.totalScore, data.date].filter(Boolean);
  if (footParts.length) {
    meta.appendChild(
      el("span", { class: `${POPOVER_CLASS}__foot` }, footParts.join(" · ")),
    );
  }
  if (meta.childNodes.length) popover.appendChild(meta);

  _bpPopoverAnchor = badge;
  popover.classList.add(POPOVER_VISIBLE_CLASS);
  popover.setAttribute("aria-hidden", "false");
  positionBpPopover(popover, badge);
}

function scheduleHideBpPopover() {
  clearPopoverHideTimer();
  _bpPopoverHideTimer = window.setTimeout(hideBpPopover, POPOVER_HIDE_DELAY_MS);
}

function onBpPointerOver(e) {
  const target = e.target instanceof Element ? e.target : null;
  if (!target) return;
  if (_bpPopover && _bpPopover.contains(target)) {
    clearPopoverHideTimer();
    return;
  }
  const badge = target.closest(
    `.${SCOREBOARD_BEST_POSITION_BADGE_CLASS}--other`,
  );
  if (!(badge instanceof HTMLElement)) return;
  const data = _badgeOtherBpData.get(badge);
  if (data) showBpPopover(badge, data);
}

function onBpPointerOut(e) {
  const related = e.relatedTarget instanceof Node ? e.relatedTarget : null;
  if (
    related &&
    ((_bpPopover && _bpPopover.contains(related)) ||
      (_bpPopoverAnchor && _bpPopoverAnchor.contains(related)))
  ) {
    return;
  }
  if (_bpPopoverAnchor) scheduleHideBpPopover();
}

function bindBpPopoverEvents() {
  if (_bpPopoverEventsBound) return;
  _bpPopoverEventsBound = true;
  document.addEventListener("mouseover", onBpPointerOver);
  document.addEventListener("mouseout", onBpPointerOut);
}

function unbindBpPopoverEvents() {
  if (!_bpPopoverEventsBound) return;
  _bpPopoverEventsBound = false;
  document.removeEventListener("mouseover", onBpPointerOver);
  document.removeEventListener("mouseout", onBpPointerOut);
}

/**
 * @param {BestPositionCacheEntry} entry
 * @param {string} scoreId
 * @param {string|null} beatmapId
 * @returns {{ status: "loaded"|"other"|"miss", position?: number, other?: OtherBpEntry }}
 */
function resolveCachedScoreState(entry, scoreId, beatmapId) {
  const exact = entry.positions?.get(scoreId);
  if (exact != null) return { status: "loaded", position: exact };
  if (beatmapId) {
    const other = entry.byBeatmap?.get(beatmapId);
    if (other) {
      return {
        status: "other",
        position: other.position,
        other,
      };
    }
  }
  return { status: "miss" };
}

/**
 * @param {HTMLElement} row
 * @param {HTMLElement} userLink
 * @param {string} scoreId
 * @param {"pending"|"loaded"|"other"|"miss"|"cooldown"|"error"} status
 * @param {number|null} [position]  1-based BP rank for "loaded" / "other"
 * @param {OtherBpEntry|null} [other]  alternate BP score card data for "other"
 */
function applyRowState(
  row,
  userLink,
  scoreId,
  status,
  position = null,
  other = null,
) {
  if (row.getAttribute(ROW_STATUS_ATTR) !== status) {
    row.setAttribute(ROW_STATUS_ATTR, status);
  }
  if (!(userLink instanceof HTMLElement)) return;
  const meta = BADGE_STATE_META[status];
  const text =
    status === "loaded"
      ? `BP #${position}`
      : status === "other"
        ? `BP ≠#${position}`
        : meta.text;
  let badge = bestPositionBadgeOf(userLink);
  if (!(badge instanceof HTMLElement)) {
    badge = el("span", { class: meta.className });
    const anchor = rankBadgeOf(userLink) || userLink;
    anchor.insertAdjacentElement("afterend", badge);
  } else if (badge.className !== meta.className) {
    badge.className = meta.className;
  }
  if (status === "other" && other) {
    // Use the styled hover popover instead of a native browser title tooltip.
    badge.removeAttribute("title");
    badge.setAttribute(
      "aria-label",
      `Different score on this map is BP #${position}`,
    );
    _badgeOtherBpData.set(badge, other);
    bindBpPopoverEvents();
  } else {
    badge.removeAttribute("aria-label");
    _badgeOtherBpData.delete(badge);
    if (_bpPopoverAnchor === badge) hideBpPopover();
    if (badge.getAttribute("title") !== meta.title) {
      badge.setAttribute("title", meta.title);
    }
  }
  badge.setAttribute(BADGE_SCORE_ATTR, scoreId);
  if (badge.textContent !== text) badge.textContent = text;
}

/**
 * @param {string} mode
 * @param {number} userId
 * @returns {BestPositionCacheEntry|undefined}  undefined when absent or expired
 */
function getFreshCacheEntry(mode, userId) {
  const entry = _bestPositionCache.get(bestPositionCacheKey(mode, userId));
  if (!entry) return undefined;
  const ttl = entry.error
    ? SCOREBOARD_BEST_POSITION_ERROR_BACKOFF_MS
    : SCOREBOARD_BEST_POSITION_CACHE_TTL_MS;
  if (Date.now() - entry.ts >= ttl) return undefined;
  return entry;
}

/** @returns {AbortSignal|undefined} */
function currentAbortSignal() {
  if (typeof AbortController !== "function") return undefined;
  if (!_bestPositionAbort || _bestPositionAbort.signal.aborted) {
    _bestPositionAbort = new AbortController();
  }
  return _bestPositionAbort.signal;
}

/**
 * @param {BestPositionWaiter[]|undefined} waiters
 * @param {HTMLElement} row
 * @param {number} userId
 * @param {string} scoreId
 * @param {string} mode
 * @param {string|null} beatmapId
 */
function hasWaiter(waiters, row, userId, scoreId, mode, beatmapId) {
  return Boolean(
    waiters?.some(
      (w) =>
        w.row === row &&
        w.userId === userId &&
        w.scoreId === scoreId &&
        w.mode === mode &&
        w.beatmapId === beatmapId,
    ),
  );
}

/** @param {Response} resp */
function cooldownMsFromResponse(resp) {
  const retryAfter = Number(resp.headers?.get?.("Retry-After"));
  if (Number.isFinite(retryAfter) && retryAfter > 0) {
    return Math.min(
      retryAfter * 1000,
      SCOREBOARD_BEST_POSITION_MAX_COOLDOWN_MS,
    );
  }
  return SCOREBOARD_BEST_POSITION_ERROR_BACKOFF_MS;
}

function scheduleCooldownRetry() {
  if (_bestPositionRetryTimer) return;
  const delayMs = Math.max(0, _bestPositionCooldownUntil - Date.now());
  _bestPositionRetryTimer = window.setTimeout(flushCooldownRetries, delayMs);
}

/** @param {HTMLElement} row */
function deferRowForRetry(row) {
  _bestPositionRetryQueue.add(row);
  const userLink = row.querySelector("a.js-usercard");
  const scoreId = scoreboardRowScoreId(row);
  if (userLink instanceof HTMLElement && scoreId) {
    applyRowState(row, userLink, scoreId, "cooldown");
  } else if (row.getAttribute(ROW_STATUS_ATTR) !== "cooldown") {
    row.setAttribute(ROW_STATUS_ATTR, "cooldown");
  }
  scheduleCooldownRetry();
}

function flushCooldownRetries() {
  _bestPositionRetryTimer = 0;
  if (!settings().isEnabled(settingIds().SCOREBOARD_BEST_POSITION)) {
    _bestPositionRetryQueue.clear();
    return;
  }
  if (Date.now() < _bestPositionCooldownUntil) {
    scheduleCooldownRetry();
    return;
  }
  const rows = Array.from(_bestPositionRetryQueue);
  _bestPositionRetryQueue.clear();
  for (const row of rows) {
    if (!row.isConnected || isScoreboardRowHidden(row)) continue;
    requestBestPosition(row);
  }
}

/**
 * @param {string} key
 * @param {"error"|"cooldown"} status
 */
function markWaitersStatus(key, status) {
  const waiters = _bestPositionWaiters.get(key) || [];
  const currentMode = getBeatmapPageRuleset() || "osu";
  for (const { row, userLink, userId, scoreId, mode } of waiters) {
    if (
      mode !== currentMode ||
      !row.isConnected ||
      scoreboardRowUserId(row) !== userId ||
      scoreboardRowScoreId(row) !== scoreId
    ) {
      continue;
    }
    if (status === "cooldown") deferRowForRetry(row);
    else applyRowState(row, userLink, scoreId, status);
  }
}

/**
 * @param {string} key
 * @param {BestPositionCacheEntry} entry
 */
function notifyWaiters(key, entry) {
  const waiters = _bestPositionWaiters.get(key) || [];
  _bestPositionWaiters.delete(key);
  if (
    !entry.positions ||
    !settings().isEnabled(settingIds().SCOREBOARD_BEST_POSITION)
  ) {
    return;
  }
  const currentMode = getBeatmapPageRuleset() || "osu";
  const currentBeatmapId = getBeatmapPageBeatmapId();
  for (const { row, userLink, userId, scoreId, mode, beatmapId } of waiters) {
    if (
      mode !== currentMode ||
      beatmapId !== currentBeatmapId ||
      !row.isConnected ||
      !userLink.isConnected ||
      scoreboardRowUserId(row) !== userId ||
      scoreboardRowScoreId(row) !== scoreId
    ) {
      continue;
    }
    const resolved = resolveCachedScoreState(entry, scoreId, beatmapId);
    applyRowState(
      row,
      userLink,
      scoreId,
      resolved.status,
      resolved.position ?? null,
      resolved.other ?? null,
    );
  }
}

/**
 * Fetch a player's top 100 best plays once via the shared low-priority limiter
 * queue (no hardcoded sleep, cancelled on page leave via AbortSignal).
 * @param {HTMLElement} row
 */
function requestBestPosition(row) {
  if (!settings().isEnabled(settingIds().SCOREBOARD_BEST_POSITION)) return;
  if (isScoreboardRowHidden(row)) return;
  const userLink = row.querySelector("a.js-usercard");
  if (!(userLink instanceof HTMLElement)) return;
  const userId = scoreboardRowUserId(row);
  if (userId == null) return;
  const scoreId = scoreboardRowScoreId(row);
  if (!scoreId) return;
  const mode = getBeatmapPageRuleset() || "osu";
  const beatmapId = getBeatmapPageBeatmapId();
  const key = bestPositionCacheKey(mode, userId);

  const cached = getFreshCacheEntry(mode, userId);
  if (cached) {
    if (cached.positions) {
      const resolved = resolveCachedScoreState(cached, scoreId, beatmapId);
      applyRowState(
        row,
        userLink,
        scoreId,
        resolved.status,
        resolved.position ?? null,
        resolved.other ?? null,
      );
    } else {
      applyRowState(row, userLink, scoreId, "error");
    }
    return;
  }

  if (Date.now() < _bestPositionCooldownUntil) {
    deferRowForRetry(row);
    return;
  }

  let waiters = _bestPositionWaiters.get(key);
  if (!waiters) {
    waiters = [];
    _bestPositionWaiters.set(key, waiters);
  }
  if (!hasWaiter(waiters, row, userId, scoreId, mode, beatmapId)) {
    waiters.push({ row, userLink, userId, scoreId, mode, beatmapId });
  }
  applyRowState(row, userLink, scoreId, "pending");
  if (_bestPositionInFlight.has(key)) return;
  const token = {};
  _bestPositionInFlight.set(key, token);

  const signal = currentAbortSignal();
  Promise.resolve()
    .then(async () => {
      const resp = await OsuExpertPlus.api.fetchUserScoresPage(
        userId,
        "best",
        { mode, limit: SCOREBOARD_BEST_POSITION_LIMIT, offset: 0 },
        { priority: "low", signal },
      );
      if (_bestPositionInFlight.get(key) !== token || signal?.aborted) return;
      if (resp.status === 429) {
        const delayMs = cooldownMsFromResponse(resp);
        _bestPositionCooldownUntil = Math.max(
          _bestPositionCooldownUntil,
          Date.now() + delayMs,
        );
        markWaitersStatus(key, "cooldown");
        log.warn(
          `Rate limited (429) on ${key}; retrying ${_bestPositionRetryQueue.size} row(s) in ${Math.ceil(delayMs / 1000)}s`,
        );
        _bestPositionWaiters.delete(key);
        return;
      }
      if (!resp.ok) throw new Error(`best scores ${resp.status}`);
      const body = await resp.json();
      if (_bestPositionInFlight.get(key) !== token || signal?.aborted) return;
      const items = Array.isArray(body)
        ? body
        : Array.isArray(body?.items)
          ? body.items
          : [];
      /** @type {Map<string, number>} */
      const positions = new Map();
      /** @type {Map<string, OtherBpEntry>} */
      const byBeatmap = new Map();
      items.forEach((score, idx) => {
        const position = idx + 1;
        if (score?.id != null) positions.set(String(score.id), position);
        if (score?.legacy_score_id != null) {
          positions.set(String(score.legacy_score_id), position);
        }
        const bmId = score?.beatmap?.id ?? score?.beatmap_id;
        if (bmId != null && !byBeatmap.has(String(bmId))) {
          byBeatmap.set(String(bmId), buildOtherBpEntry(score, position));
        }
      });
      /** @type {BestPositionCacheEntry} */
      const entry = { positions, byBeatmap, ts: Date.now() };
      _bestPositionCache.set(key, entry);
      notifyWaiters(key, entry);
    })
    .catch((err) => {
      if (_bestPositionInFlight.get(key) !== token) return;
      if (err?.name !== "AbortError" && !signal?.aborted) {
        _bestPositionCache.set(key, {
          positions: null,
          byBeatmap: null,
          ts: Date.now(),
          error: true,
        });
        markWaitersStatus(key, "error");
        log.debug(`Lookup failed for ${key}:`, err);
      }
      _bestPositionWaiters.delete(key);
    })
    .finally(() => {
      if (_bestPositionInFlight.get(key) === token) {
        _bestPositionInFlight.delete(key);
      }
    });
}

function bestPositionIo() {
  if (!_bestPositionIo) {
    _bestPositionIo = new IntersectionObserver(
      (entries) => {
        for (const entry of entries) {
          if (!entry.isIntersecting) continue;
          _bestPositionIo?.unobserve(entry.target);
          _bestPositionObserved.delete(entry.target);
          if (entry.target instanceof HTMLElement) {
            requestBestPosition(entry.target);
          }
        }
      },
      { rootMargin: "200px 0px" },
    );
  }
  return _bestPositionIo;
}

/**
 * Sync BP position badges for the current scoreboard table. Off by default;
 * cached results paint immediately and uncached rows are only fetched once
 * they come near the viewport.
 * @param {HTMLElement} scoreboardRoot
 */
export function syncBeatmapScoreboardBestPositions(scoreboardRoot) {
  if (!(scoreboardRoot instanceof HTMLElement)) return;
  const rows = Array.from(scoreboardRoot.querySelectorAll(SCOREBOARD_ROW_SEL));

  for (const row of _bestPositionObserved) {
    if (!row.isConnected) {
      _bestPositionIo?.unobserve(row);
      _bestPositionObserved.delete(row);
    }
  }

  for (const row of _bestPositionRetryQueue) {
    if (!row.isConnected) _bestPositionRetryQueue.delete(row);
  }

  if (!settings().isEnabled(settingIds().SCOREBOARD_BEST_POSITION)) {
    disposeScoreboardBestPositions();
    for (const row of rows) {
      row.querySelector(`.${SCOREBOARD_BEST_POSITION_BADGE_CLASS}`)?.remove();
      row.removeAttribute(ROW_STATUS_ATTR);
    }
    return;
  }

  const mode = getBeatmapPageRuleset() || "osu";
  const beatmapId = getBeatmapPageBeatmapId();
  const io = bestPositionIo();

  for (const row of rows) {
    if (!(row instanceof HTMLElement) || isScoreboardRowHidden(row)) {
      continue;
    }
    const userLink = row.querySelector("a.js-usercard");
    if (!(userLink instanceof HTMLElement)) continue;
    const userId = scoreboardRowUserId(row);
    if (userId == null) continue;
    const scoreId = scoreboardRowScoreId(row);
    const stale = bestPositionBadgeOf(userLink);
    if (!scoreId) {
      stale?.remove();
      row.removeAttribute(ROW_STATUS_ATTR);
      continue;
    }
    if (stale && stale.getAttribute(BADGE_SCORE_ATTR) !== scoreId) {
      stale.remove();
      row.removeAttribute(ROW_STATUS_ATTR);
    }

    const cached = getFreshCacheEntry(mode, userId);
    if (cached) {
      if (cached.positions) {
        const resolved = resolveCachedScoreState(cached, scoreId, beatmapId);
        applyRowState(
          row,
          userLink,
          scoreId,
          resolved.status,
          resolved.position ?? null,
          resolved.other ?? null,
        );
      } else {
        applyRowState(row, userLink, scoreId, "error");
      }
      continue;
    }
    if (Date.now() < _bestPositionCooldownUntil) {
      deferRowForRetry(row);
      continue;
    }
    if (
      hasWaiter(
        _bestPositionWaiters.get(bestPositionCacheKey(mode, userId)),
        row,
        userId,
        scoreId,
        mode,
        beatmapId,
      )
    ) {
      continue;
    }
    if (!_bestPositionObserved.has(row)) {
      _bestPositionObserved.add(row);
      io.observe(row);
    }
  }
}

/**
 * Stops lookups for the page being left: disconnects the observer, aborts any
 * queued or in-flight low-priority requests, and drops pending waiters. Cached
 * results stay shared across pages.
 */
export function disposeScoreboardBestPositions() {
  _bestPositionIo?.disconnect();
  _bestPositionIo = null;
  _bestPositionObserved.clear();
  window.clearTimeout(_bestPositionRetryTimer);
  _bestPositionRetryTimer = 0;
  _bestPositionRetryQueue.clear();
  hideBpPopover();
  unbindBpPopoverEvents();
  _bpPopover?.remove();
  _bpPopover = null;
  _bestPositionAbort?.abort();
  _bestPositionAbort = null;
  _bestPositionWaiters.clear();
  _bestPositionInFlight.clear();
}
