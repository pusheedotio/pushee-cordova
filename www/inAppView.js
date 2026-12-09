'use strict';

/**
 * In-app messages: rendering, plain DOM in a shadow root of the app's WebView (the app's CSS does not
 * reach in, and the message's does not leak out). Ported from the Web SDK (public/sdk/pushee-web.js,
 * "In-app messages: rendering"); differences for an app: the layer keeps clear of the notch and the
 * home indicator (`env(safe-area-inset-*)`), and Android's back button dismisses like Escape.
 *
 * Every text from the message goes in with textContent (never innerHTML), the image only from
 * https (checked by the decoder), colors only as validated #RRGGBB(AA).
 */

const { inAppTexts } = require('./inAppModel');

const SAFE = (side) => `max(16px,env(safe-area-inset-${side}))`;

const CSS =
  ':host{all:initial}' +
  '.layer{position:fixed;inset:0;z-index:2147483000;display:flex;justify-content:center;' +
  `box-sizing:border-box;padding:16px;padding:${SAFE('top')} ${SAFE('right')} ${SAFE('bottom')} ${SAFE('left')};` +
  'font:15px/1.45 system-ui,-apple-system,"Segoe UI",Roboto,sans-serif;' +
  '-webkit-tap-highlight-color:transparent;animation:pushee-in .2s ease-out}' +
  '.layer *{box-sizing:border-box}' +
  '.modal,.card,.fullscreen{background:var(--l-overlay)}' +
  '.modal{align-items:center}.card{align-items:flex-end}' +
  '.banner_top{align-items:flex-start;pointer-events:none}' +
  '.banner_bottom{align-items:flex-end;pointer-events:none}' +
  '.fullscreen{padding:0}' +
  '.box{position:relative;pointer-events:auto;display:flex;flex-direction:column;gap:12px;' +
  'width:100%;max-width:400px;max-height:100%;overflow:auto;padding:20px;border-radius:16px;' +
  'background:var(--l-bg);color:var(--l-fg);box-shadow:0 16px 40px rgba(15,23,42,.25)}' +
  '.box:focus{outline:none}' +
  '.card .box{max-width:480px}' +
  '.banner_top .box,.banner_bottom .box{max-width:560px;flex-direction:row;align-items:center;' +
  'padding:12px 14px;border-radius:12px}' +
  '.fullscreen .box{max-width:none;height:100%;border-radius:0;justify-content:center;' +
  'align-items:center;text-align:center;' +
  'padding:max(48px,env(safe-area-inset-top)) 24px max(48px,env(safe-area-inset-bottom))}' +
  '.fullscreen .text,.fullscreen .buttons{width:100%;max-width:480px}' +
  '.image{display:block;width:100%;max-height:220px;object-fit:cover;border-radius:10px}' +
  '.fullscreen .image{max-width:480px;max-height:45vh}' +
  '.banner_top .image,.banner_bottom .image{width:48px;height:48px;flex:none;border-radius:8px}' +
  '.text{display:flex;flex-direction:column;gap:4px;min-width:0;flex:1}' +
  '.title{margin:0;font-size:18px;font-weight:700;overflow-wrap:anywhere}' +
  '.banner_top .title,.banner_bottom .title{font-size:15px}' +
  '.body{margin:0;overflow-wrap:anywhere;white-space:pre-line}' +
  '.box.closable .text{padding-right:28px}' +
  '.buttons{display:flex;flex-direction:column;gap:8px}' +
  '.banner_top .buttons,.banner_bottom .buttons{flex-direction:row;flex:none}' +
  'button{font:inherit;cursor:pointer;margin:0}' +
  'button:focus-visible{outline:2px solid currentColor;outline-offset:2px}' +
  '.btn{font-weight:600;border-radius:10px;padding:10px 16px;min-height:44px;border:1px solid transparent}' +
  '.primary{background:var(--l-btn-bg);color:var(--l-btn-fg)}' +
  '.secondary{background:transparent;color:var(--l-fg);border-color:currentColor}' +
  '.btn:active{filter:brightness(.92)}' +
  '.close{position:absolute;top:6px;right:6px;width:44px;height:44px;border:0;border-radius:50%;' +
  'background:transparent;color:var(--l-fg);font-size:22px;line-height:1;opacity:.75}' +
  '@media (prefers-color-scheme:dark){.modal,.card,.fullscreen{background:var(--d-overlay)}' +
  '.box{background:var(--d-bg);color:var(--d-fg)}.primary{background:var(--d-btn-bg);color:var(--d-btn-fg)}' +
  '.secondary,.close{color:var(--d-fg)}}' +
  '@keyframes pushee-in{from{opacity:0}to{opacity:1}}' +
  '@media (prefers-reduced-motion:reduce){.layer{animation:none}}';

/** Layouts that block the app: focus is trapped inside. */
function isBlocking(layout) {
  return layout === 'modal' || layout === 'fullscreen' || layout === 'card';
}

/**
 * Puts one message on screen. handlers: { language, closeLabel, onButton(buttonId), onDismiss() }.
 * Returns { host, root, close() }. `doc` defaults to the WebView's document.
 */
function renderInAppMessage(message, handlers, doc) {
  const document = doc || globalThis.document;
  const content = message.content;
  const texts = inAppTexts(content, handlers.language);
  const blocking = isBlocking(content.layout);
  const light = content.colors;
  const dark = content.darkColors || content.colors;

  const el = (tag, className, text) => {
    const node = document.createElement(tag);
    if (className) node.className = className;
    if (text !== undefined && text !== null) node.textContent = text;
    return node;
  };

  const host = document.createElement('div');
  host.setAttribute('data-pushee-in-app', message.id);
  const root = typeof host.attachShadow === 'function' ? host.attachShadow({ mode: 'open' }) : host;
  // A <style> element is inline CSS, which a CSP without 'unsafe-inline' in style-src (the Cordova
  // default) refuses; a constructed stylesheet adopted by the shadow root is not. Old WebViews fall back.
  let style = null;
  if (root !== host && 'adoptedStyleSheets' in root && typeof globalThis.CSSStyleSheet === 'function') {
    const sheet = new globalThis.CSSStyleSheet();
    sheet.replaceSync(CSS);
    root.adoptedStyleSheets = [sheet];
  } else {
    style = document.createElement('style');
    style.textContent = CSS;
  }

  const layer = el('div', `layer ${content.layout}`);
  [
    ['bg', 'background'],
    ['fg', 'text'],
    ['btn-bg', 'buttonBackground'],
    ['btn-fg', 'buttonText'],
    ['overlay', 'overlay'],
  ].forEach(([name, key]) => {
    layer.style.setProperty(`--l-${name}`, light[key]);
    layer.style.setProperty(`--d-${name}`, dark[key]);
  });

  const box = el('div', `box${content.closeButton ? ' closable' : ''}`);
  box.setAttribute('role', 'dialog');
  box.setAttribute('aria-modal', blocking ? 'true' : 'false');
  box.tabIndex = -1;

  if (content.imageUrl !== null) {
    const img = el('img', 'image');
    img.alt = '';
    img.referrerPolicy = 'no-referrer';
    img.src = content.imageUrl;
    box.appendChild(img);
  }
  const text = el('div', 'text');
  if (texts.title !== null) {
    const title = el('h2', 'title', texts.title);
    title.id = 'pushee-iam-title';
    text.appendChild(title);
    box.setAttribute('aria-labelledby', 'pushee-iam-title');
  }
  if (texts.body !== null) {
    const body = el('p', 'body', texts.body);
    body.id = 'pushee-iam-body';
    text.appendChild(body);
    box.setAttribute('aria-describedby', 'pushee-iam-body');
  }
  if (texts.title === null) box.setAttribute('aria-label', texts.body || handlers.closeLabel);
  box.appendChild(text);

  const focusable = [];
  if (content.buttons.length > 0) {
    const row = el('div', 'buttons');
    content.buttons.forEach((button) => {
      const b = el('button', `btn ${button.style}`, texts.buttons[button.id]);
      b.type = 'button';
      b.setAttribute('data-button-id', button.id);
      b.addEventListener('click', () => handlers.onButton(button.id));
      row.appendChild(b);
      focusable.push(b);
    });
    box.appendChild(row);
  }
  if (content.closeButton) {
    const close = el('button', 'close', '×');
    close.type = 'button';
    close.setAttribute('aria-label', handlers.closeLabel);
    close.addEventListener('click', () => handlers.onDismiss());
    box.appendChild(close);
    focusable.push(close);
  }
  layer.appendChild(box);

  if (content.layout === 'modal' || content.layout === 'card') {
    // A tap on the overlay (outside the box) dismisses.
    layer.addEventListener('click', (event) => {
      if (event.target === layer) handlers.onDismiss();
    });
  }

  const activeInside = () => (root !== host && root.activeElement !== undefined ? root.activeElement : document.activeElement) || null;

  const onKey = (event) => {
    if (event.key === 'Escape' || event.key === 'Esc') {
      if (typeof event.preventDefault === 'function') event.preventDefault();
      handlers.onDismiss();
      return;
    }
    if (event.key !== 'Tab' || !blocking) return;
    // Focus trap (hardware keyboards, switch access): Tab and Shift+Tab cycle through the buttons.
    if (typeof event.preventDefault === 'function') event.preventDefault();
    if (focusable.length === 0) {
      box.focus();
      return;
    }
    const index = focusable.indexOf(activeInside());
    const next = event.shiftKey
      ? index <= 0
        ? focusable.length - 1
        : index - 1
      : index < 0 || index === focusable.length - 1
        ? 0
        : index + 1;
    focusable[next].focus();
  };
  // Android's back button closes the message instead of leaving the page (Cordova `backbutton`).
  const onBack = () => handlers.onDismiss();

  const previousFocus = document.activeElement || null;
  if (style !== null) root.appendChild(style);
  root.appendChild(layer);
  document.body.appendChild(host);
  document.addEventListener('keydown', onKey, true);
  document.addEventListener('backbutton', onBack, false);
  if (blocking) {
    const target = focusable[0] || box;
    try {
      target.focus({ preventScroll: true });
    } catch (e) {
      // focus() without options in old WebViews
    }
  }

  return {
    host,
    root,
    close() {
      document.removeEventListener('keydown', onKey, true);
      document.removeEventListener('backbutton', onBack, false);
      if (host.parentNode) host.parentNode.removeChild(host);
      if (blocking && previousFocus !== null && typeof previousFocus.focus === 'function') {
        try {
          previousFocus.focus({ preventScroll: true });
        } catch (e) {
          // The element is gone: focus stays in the app.
        }
      }
    },
  };
}

module.exports = { CSS, isBlocking, renderInAppMessage };
