'use strict';

/**
 * In-app messages: the model (decoding the server's list) and the evaluation (triggers, schedule,
 * frequency, priority). See docs/in-app-messages.md ("What the SDK does") and
 * docs/sdk-contract.md#in-app-messages.
 *
 * Ported from the Web SDK (public/sdk/pushee-web.js, "In-app messages: model, decoding and
 * evaluation"): a Cordova app is a WebView, so the same JavaScript decides and renders. Keep the two
 * in step when the rules change. The server decides status, audience, language and used-up
 * `once` / `max_times`; this code decides triggers, schedule (again), frequency and priority.
 */

const NAME = /^[A-Za-z0-9_.:-]{1,64}$/;
const HEX_COLOR = /^#(?:[0-9A-Fa-f]{6}|[0-9A-Fa-f]{8})$/;
const NUMERIC = /^-?[0-9]+(\.[0-9]+)?$/;
const TRIGGER_VALUE_MAX_LENGTH = 256;
const LAYOUTS = ['modal', 'banner_top', 'banner_bottom', 'fullscreen', 'card'];
const OPS = ['eq', 'neq', 'gt', 'lt', 'exists'];
const DEFAULT_COLORS = {
  background: '#FFFFFF',
  text: '#111827',
  buttonBackground: '#4F46E5',
  buttonText: '#FFFFFF',
  overlay: '#00000080',
};

/** Thrown while decoding: the message is not displayable (unknown kind, unusable field). */
class Skip extends Error {}

function obj(value) {
  if (value === null || typeof value !== 'object' || Array.isArray(value)) throw new Skip();
  return value;
}

function str(value) {
  if (typeof value !== 'string' || value === '') throw new Skip();
  return value;
}

function num(value, fallback) {
  if (value === null || value === undefined) return fallback;
  if (typeof value !== 'number' || !Number.isFinite(value)) throw new Skip();
  return value;
}

function time(value) {
  if (value === null || value === undefined) return null;
  const ms = typeof value === 'string' ? Date.parse(value) : NaN;
  if (Number.isNaN(ms)) throw new Skip();
  return ms;
}

function scalar(value) {
  return typeof value === 'string' || typeof value === 'boolean' || (typeof value === 'number' && Number.isFinite(value));
}

function textOrNull(value) {
  return typeof value === 'string' && value !== '' ? value : null;
}

/** Images load only from https. */
function safeImageUrl(value) {
  return typeof value === 'string' && /^https:\/\//i.test(value) ? value : null;
}

function schemeOf(url) {
  const match = /^([A-Za-z][A-Za-z0-9+.-]*):/.exec(String(url).trim());
  return match ? match[1].toLowerCase() : null;
}

/**
 * Whether the SDK may open `url` itself: only `http(s)`. Anything else (javascript:, data:, a custom
 * scheme) is refused; a `deep_link` with another scheme can still go to setDeepLinkHandler().
 */
function isSafeInAppUrl(url) {
  if (typeof url !== 'string') return false;
  const scheme = schemeOf(url);
  return scheme === 'https' || scheme === 'http';
}

/** `deep_link` URLs the SDK accepts at all (the native SDKs' rule): no code or file schemes. */
function isAcceptableDeepLink(url) {
  const scheme = schemeOf(url);
  return scheme !== null && scheme !== 'javascript' && scheme !== 'data' && scheme !== 'file' && scheme !== 'vbscript' && scheme !== 'blob';
}

function decodeCondition(raw) {
  const c = obj(raw);
  switch (c.type) {
    case 'session_start':
      return { type: 'session_start' };
    case 'event':
      return { type: 'event', name: str(c.name) };
    case 'session_time': {
      const seconds = num(c.seconds, null);
      if (seconds === null || seconds < 0) throw new Skip();
      return { type: 'session_time', seconds };
    }
    case 'trigger': {
      if (!OPS.includes(c.op)) throw new Skip();
      let value = null;
      if (c.op !== 'exists') {
        if (!scalar(c.value)) throw new Skip();
        value = c.value;
      }
      return { type: 'trigger', key: str(c.key), op: c.op, value };
    }
    default:
      throw new Skip();
  }
}

function decodeFrequency(raw) {
  const f = obj(raw);
  if (f.type !== 'once' && f.type !== 'every_session' && f.type !== 'interval') throw new Skip();
  const hours = num(f.hours, null);
  if (f.type === 'interval' && (hours === null || hours <= 0)) throw new Skip();
  return { type: f.type, hours, maxTimes: num(f.max_times, null) };
}

function decodeColors(raw) {
  if (raw === null || typeof raw !== 'object') return null;
  const pick = (key, fallback) => (typeof raw[key] === 'string' && HEX_COLOR.test(raw[key]) ? raw[key] : fallback);
  return {
    background: pick('background', DEFAULT_COLORS.background),
    text: pick('text', DEFAULT_COLORS.text),
    buttonBackground: pick('button_background', DEFAULT_COLORS.buttonBackground),
    buttonText: pick('button_text', DEFAULT_COLORS.buttonText),
    overlay: pick('overlay', DEFAULT_COLORS.overlay),
  };
}

function decodeAction(raw) {
  const a = obj(raw);
  switch (a.type) {
    case 'dismiss':
    case 'request_push_permission':
      return { type: a.type };
    case 'open_url': {
      const url = str(a.url);
      if (!isSafeInAppUrl(url)) throw new Skip();
      return { type: 'open_url', url };
    }
    case 'deep_link': {
      const url = str(a.url);
      if (!isAcceptableDeepLink(url)) throw new Skip();
      return { type: 'deep_link', url };
    }
    case 'set_tag': {
      const value = a.value === undefined ? null : a.value;
      if (value !== null && !scalar(value)) throw new Skip();
      return { type: 'set_tag', key: str(a.key), value };
    }
    case 'track_event': {
      const name = str(a.name);
      if (!NAME.test(name)) throw new Skip();
      return { type: 'track_event', name };
    }
    default:
      throw new Skip();
  }
}

function decodeButton(raw) {
  const b = obj(raw);
  return { id: str(b.id), label: str(b.label), style: b.style === 'secondary' ? 'secondary' : 'primary', action: decodeAction(b.action) };
}

/** `localized` (only when a server sends it): language tag -> { title, body, buttons }. */
function decodeLocalized(raw) {
  const out = {};
  if (raw === null || typeof raw !== 'object' || Array.isArray(raw)) return out;
  Object.keys(raw).forEach((tag) => {
    const texts = raw[tag];
    if (texts !== null && typeof texts === 'object' && !Array.isArray(texts)) out[tag.toLowerCase()] = texts;
  });
  return out;
}

function decodeContent(raw) {
  const c = obj(raw);
  if (!LAYOUTS.includes(c.layout)) throw new Skip();
  const buttons = Array.isArray(c.buttons) ? c.buttons.map(decodeButton) : [];
  const dismissAfter = num(c.dismiss_after_seconds, null);
  const content = {
    layout: c.layout,
    title: textOrNull(c.title),
    body: textOrNull(c.body),
    imageUrl: safeImageUrl(textOrNull(c.image_url)),
    colors: decodeColors(c.colors) || Object.assign({}, DEFAULT_COLORS),
    darkColors: decodeColors(c.dark_colors),
    buttons: buttons.slice(0, 3),
    closeButton: typeof c.close_button === 'boolean' ? c.close_button : true,
    dismissAfterSeconds: dismissAfter !== null && dismissAfter > 0 ? dismissAfter : null,
    localized: decodeLocalized(c.localized),
  };
  if (content.title === null && content.body === null && content.imageUrl === null) throw new Skip();
  return content;
}

/** One message of the list, or null when this SDK cannot show it (the rest stays usable). */
function decodeInAppMessage(raw) {
  try {
    const m = obj(raw);
    const st = m.state !== null && typeof m.state === 'object' ? m.state : {};
    let lastShown = null;
    try {
      lastShown = time(st.last_shown_at);
    } catch (e) {
      lastShown = null;
    }
    return {
      id: str(m.id),
      priority: num(m.priority, 0),
      triggers: Array.isArray(m.triggers) ? m.triggers.map(decodeCondition) : [],
      frequency: decodeFrequency(m.frequency),
      startsAt: time(m.starts_at),
      endsAt: time(m.ends_at),
      content: decodeContent(m.content),
      serverShownCount: typeof st.shown_count === 'number' && Number.isFinite(st.shown_count) ? st.shown_count : 0,
      serverLastShownAt: lastShown,
    };
  } catch (e) {
    return null; // not displayable, or anything unexpected: never break the list
  }
}

/** The displayable messages of a list and their raw JSON (what the cache keeps). */
function decodeInAppList(items) {
  const messages = [];
  const raw = [];
  const seen = new Set();
  (Array.isArray(items) ? items : []).forEach((item) => {
    const message = decodeInAppMessage(item);
    if (message === null || seen.has(message.id)) return;
    seen.add(message.id);
    messages.push(message);
    raw.push(item);
  });
  return { messages, raw };
}

/**
 * The texts for `language`: the server already localizes them (the `language` query), so this only
 * matters for a `localized` map in the message. `de-AT` -> `de-at`, then `de`, then the defaults,
 * field by field (like the server).
 */
function inAppTexts(content, language) {
  const tags = [];
  if (typeof language === 'string' && language !== '') {
    const lower = language.toLowerCase();
    tags.push(lower);
    const base = lower.split('-')[0];
    if (base !== lower) tags.push(base);
  }
  const pick = (read, fallback) => {
    for (const tag of tags) {
      const texts = content.localized && content.localized[tag];
      const value = texts ? read(texts) : null;
      if (typeof value === 'string' && value !== '') return value;
    }
    return fallback;
  };
  const buttons = {};
  content.buttons.forEach((button) => {
    buttons[button.id] = pick((t) => (t.buttons !== null && typeof t.buttons === 'object' ? t.buttons[button.id] : null), button.label);
  });
  return { title: pick((t) => t.title, content.title), body: pick((t) => t.body, content.body), buttons };
}

/** `eq` / `neq` compare as strings: numbers in their shortest form (`7.0` is `7`). */
function triggerString(value) {
  if (typeof value === 'number') return value === 0 ? '0' : String(value);
  return String(value);
}

/** `gt` / `lt` compare numerically; anything that is not a number never matches. */
function triggerNumber(value) {
  if (typeof value === 'number') return Number.isFinite(value) ? value : null;
  if (typeof value === 'string' && NUMERIC.test(value)) return Number(value);
  return null;
}

function hasTrigger(triggers, key) {
  return Object.prototype.hasOwnProperty.call(triggers, key);
}

/** ctx: { now, moment ({ type, name } or null), triggers, sessionStartedAt, session, local }. */
function conditionHolds(condition, ctx) {
  const moment = ctx.moment;
  switch (condition.type) {
    case 'session_start':
      return moment !== null && moment !== undefined && moment.type === 'session_start';
    case 'event':
      return moment !== null && moment !== undefined && moment.type === 'event' && moment.name === condition.name;
    case 'session_time':
      return ctx.sessionStartedAt !== null && ctx.now - ctx.sessionStartedAt >= condition.seconds * 1000;
    case 'trigger': {
      const set = hasTrigger(ctx.triggers, condition.key);
      const local = set ? ctx.triggers[condition.key] : undefined;
      switch (condition.op) {
        case 'exists':
          return set;
        case 'eq':
          return set && condition.value !== null && triggerString(local) === triggerString(condition.value);
        case 'neq':
          return !set || condition.value === null || triggerString(local) !== triggerString(condition.value);
        case 'gt':
        case 'lt': {
          const a = triggerNumber(local);
          const b = triggerNumber(condition.value);
          if (a === null || b === null) return false;
          return condition.op === 'gt' ? a > b : a < b;
        }
        default:
          return false;
      }
    }
    default:
      return false;
  }
}

function withinSchedule(message, now) {
  if (message.startsAt !== null && now < message.startsAt) return false;
  return !(message.endsAt !== null && now >= message.endsAt);
}

/** Uses the larger shown count and the later last-shown time of this device and the server. */
function frequencyAllows(message, local, session, now) {
  const count = Math.max(local ? local.count : 0, message.serverShownCount);
  const lastLocal = local ? local.last : null;
  const serverLast = message.serverLastShownAt;
  const last = lastLocal === null ? serverLast : serverLast === null ? lastLocal : Math.max(lastLocal, serverLast);
  const f = message.frequency;
  if (f.type === 'once') return count === 0;
  if (f.maxTimes !== null && count >= f.maxTimes) return false;
  if (f.type === 'every_session') return !local || local.session !== session;
  return last === null || now - last >= (f.hours || 0) * 3600000;
}

/** Ids compare numerically when both are digits, else as strings. */
function compareIds(a, b) {
  if (/^\d+$/.test(a) && /^\d+$/.test(b) && a.length !== b.length) return a.length - b.length;
  return a < b ? -1 : a > b ? 1 : 0;
}

function isEligible(message, ctx) {
  return (
    withinSchedule(message, ctx.now) &&
    message.triggers.every((c) => conditionHolds(c, ctx)) &&
    frequencyAllows(message, ctx.local[message.id], ctx.session, ctx.now)
  );
}

/** The message to show now: the highest `priority` that is eligible, ties to the smallest id. */
function selectInAppMessage(messages, ctx) {
  let best = null;
  messages.forEach((message) => {
    if (!isEligible(message, ctx)) return;
    if (best === null || message.priority > best.priority || (message.priority === best.priority && compareIds(message.id, best.id) < 0)) {
      best = message;
    }
  });
  return best;
}

/** The distinct `session_time` thresholds of a list, in milliseconds. */
function sessionTimeThresholds(messages) {
  const out = new Set();
  messages.forEach((m) =>
    m.triggers.forEach((c) => {
      if (c.type === 'session_time') out.add(c.seconds * 1000);
    }),
  );
  return Array.from(out);
}

module.exports = {
  NAME,
  TRIGGER_VALUE_MAX_LENGTH,
  LAYOUTS,
  DEFAULT_COLORS,
  isSafeInAppUrl,
  isAcceptableDeepLink,
  decodeInAppMessage,
  decodeInAppList,
  inAppTexts,
  triggerString,
  conditionHolds,
  withinSchedule,
  frequencyAllows,
  selectInAppMessage,
  sessionTimeThresholds,
};
