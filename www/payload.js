'use strict';

function str(value) {
  return typeof value === 'string' && value !== '' ? value : null;
}

function parseActions(value) {
  let list = value;
  if (typeof value === 'string') {
    try {
      list = JSON.parse(value);
    } catch (e) {
      return [];
    }
  }
  if (!Array.isArray(list)) return [];
  const out = [];
  for (const item of list) {
    if (item === null || typeof item !== 'object') continue;
    const id = str(item.id);
    const title = str(item.title);
    if (id !== null && title !== null) out.push({ id, title });
  }
  return out;
}

function stringify(value) {
  return typeof value === 'string' ? value : JSON.stringify(value);
}

function asObject(value) {
  return value !== null && typeof value === 'object' && !Array.isArray(value) ? value : {};
}

/** Schemes the SDK never opens, even though the server already refuses them (contract, push options). */
const UNSAFE_SCHEMES = ['javascript', 'data', 'file', 'vbscript', 'blob', 'about', 'content', 'intent'];

/**
 * The launch URL as the SDK may open it, or `null` when it is empty, unparsable, has no scheme,
 * uses an unsafe scheme, or is an `http(s)` URL without a host.
 */
function safeLaunchUrl(value) {
  if (typeof value !== 'string') return null;
  const raw = value.trim();
  // Control characters and whitespace inside a URL are never legitimate.
  if (raw === '' || raw.length > 2048 || /[\u0000-\u0020\u007f]/.test(raw)) return null;
  const match = /^([A-Za-z][A-Za-z0-9+.-]*):/.exec(raw);
  if (match === null) return null;
  const scheme = match[1].toLowerCase();
  if (UNSAFE_SCHEMES.indexOf(scheme) !== -1) return null;
  if (typeof URL === 'function') {
    let parsed;
    try {
      parsed = new URL(raw);
    } catch (e) {
      return null;
    }
    if ((scheme === 'http' || scheme === 'https') && parsed.hostname === '') return null;
    if (parsed.username !== '' || parsed.password !== '') return null;
  } else if ((scheme === 'http' || scheme === 'https') && !/^https?:\/\/[^/?#]+/i.test(raw)) {
    return null;
  }
  return raw;
}

/** iOS background push: `aps` holds `content-available: 1` and no alert (contract, push options). */
function isSilentAps(aps) {
  const available = aps['content-available'];
  if (available !== 1 && available !== '1' && available !== true) return false;
  return aps.alert === undefined || aps.alert === null || aps.alert === '';
}

/**
 * iOS `userInfo`: `aps` holds the alert, `pushee` holds `id`, `image`, `actions` and `url`, and the
 * customer's data keys are top-level strings next to them (contract, "iOS (APNs)").
 */
function parseIosPayload(userInfo, title, body) {
  const pushee = asObject(userInfo.pushee);
  const aps = asObject(userInfo.aps);
  const alert = asObject(aps.alert);
  const data = {};
  for (const key of Object.keys(userInfo)) {
    if (key === 'aps' || key.startsWith('pushee')) continue;
    data[key] = stringify(userInfo[key]);
  }
  return {
    notificationId: str(pushee.id),
    title: title !== undefined && title !== null ? title : str(alert.title),
    body: body !== undefined && body !== null ? body : str(alert.body),
    imageUrl: str(pushee.image),
    data,
    actions: parseActions(pushee.actions),
    launchUrl: str(pushee.url),
    silent: isSilentAps(aps),
  };
}

/**
 * Android FCM `data` map: all values are strings; `pushee_id`, `pushee_image`, `pushee_actions`
 * (a JSON string), `pushee_silent` and the display keys are Pushee's; every other key is the
 * customer's (contract, "Android (FCM HTTP v1)"). `pushee_url` (the launch URL) stays in `data` too.
 * Intent extras of a background tap may also carry FCM's own `google.*` / `gcm.*` keys; they are dropped.
 */
function parseAndroidPayload(dataMap, title, body) {
  const data = {};
  for (const key of Object.keys(dataMap)) {
    if ((key.startsWith('pushee') && key !== 'pushee_url') || key.startsWith('google.') || key.startsWith('gcm.') || key === 'from' || key === 'collapse_key') continue;
    const value = dataMap[key];
    if (value === null || value === undefined) continue;
    data[key] = stringify(value);
  }
  return {
    notificationId: str(dataMap.pushee_id),
    title: title === undefined ? null : title,
    body: body === undefined ? null : body,
    imageUrl: str(dataMap.pushee_image),
    data,
    actions: parseActions(dataMap.pushee_actions),
    launchUrl: str(dataMap.pushee_url),
    silent: dataMap.pushee_silent === 'true' || dataMap.pushee_silent === true,
  };
}

function parsePayload(platform, payload, title, body) {
  return platform === 'ios' ? parseIosPayload(payload, title, body) : parseAndroidPayload(payload, title, body);
}

module.exports = { parseIosPayload, parseAndroidPayload, parsePayload, safeLaunchUrl };
