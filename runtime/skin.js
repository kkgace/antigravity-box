/**
 * AntigravityBox — Google Material 3 界面增强层（L2）。
 * 只增强字体栈、输入框圆角、聚焦四色底部细线与细滚动条；绝不覆写主题颜色令牌或修改 overflow。
 */
const STYLE_ID = '__agbox_google_skin__';
const RESTRICTED_SKIN_ROUTE =
  /^\/(?:onboarding|oauth|auth|login|sign-in|api|browser|preview)(?:\/|$)/i;

const GOOGLE_SKIN_CSS = `
:root {
  --font-sans: "Google Sans Flex", "Google Sans", "Google Sans Text", Roboto, "Noto Sans SC", "Microsoft YaHei UI", system-ui, -apple-system, BlinkMacSystemFont, "Segoe UI", "Helvetica Neue", Arial, sans-serif;
  --nux-composer-radius: var(--nux-radius-2xl, 24px);
}
.surface-composer {
  border-radius: var(--nux-composer-frame-radius, 24px);
  transition: box-shadow 180ms cubic-bezier(0.2, 0, 0, 1), border-color 180ms cubic-bezier(0.2, 0, 0, 1);
}
.surface-composer::after {
  content: "";
  position: absolute;
  left: 20px;
  right: 20px;
  bottom: 0;
  height: 2px;
  border-radius: 999px;
  background: linear-gradient(90deg, #4285F4 0%, #EA4335 34%, #FBBC04 67%, #34A853 100%);
  opacity: 0;
  transform: scaleX(0.92);
  transition: opacity 180ms cubic-bezier(0.2, 0, 0, 1), transform 220ms cubic-bezier(0.2, 0, 0, 1);
  pointer-events: none;
  z-index: 2;
}
.surface-composer:focus-within::after {
  opacity: 0.92;
  transform: scaleX(1);
}
* {
  scrollbar-width: thin;
  scrollbar-color: color-mix(in srgb, var(--foreground, currentColor) 22%, transparent) transparent;
}
@media (prefers-reduced-motion: reduce) {
  .surface-composer,
  .surface-composer::after {
    transition: none !important;
  }
}
`;

function initAntigravityBoxSkin() {
  if (typeof document === 'undefined') return;
  const boot = globalThis.__AGBOX_SKIN_BOOT__ || {};
  const runtimeId = String(boot.runtimeId || 'skin-v1');
  const pathname = typeof location !== 'undefined' && typeof location.pathname === 'string'
    ? location.pathname
    : '/';

  if (RESTRICTED_SKIN_ROUTE.test(pathname)) {
    globalThis.__AGBOX_SKIN_V1__?.dispose?.();
    return;
  }

  const existing = globalThis.__AGBOX_SKIN_V1__;
  if (existing?.active && existing.runtimeId === runtimeId && document.getElementById(STYLE_ID)) {
    return;
  }
  existing?.dispose?.();

  let waitObserver = null;

  const stopWaiting = () => {
    if (waitObserver) {
      try {
        waitObserver.disconnect();
      } catch {}
      waitObserver = null;
    }
  };

  const insertStyle = () => {
    const target = document.head || document.documentElement;
    if (!target) return false;
    let style = document.getElementById(STYLE_ID);
    if (!style) {
      style = document.createElement('style');
      style.id = STYLE_ID;
      target.appendChild(style);
    }
    if (style.textContent !== GOOGLE_SKIN_CSS) {
      style.textContent = GOOGLE_SKIN_CSS;
    }
    return true;
  };

  const mount = () => {
    if (insertStyle()) {
      stopWaiting();
      return;
    }
    if (waitObserver || typeof MutationObserver !== 'function') return;
    waitObserver = new MutationObserver(() => {
      if (insertStyle()) stopWaiting();
    });
    waitObserver.observe(document, { childList: true, subtree: true });
  };

  const dispose = () => {
    stopWaiting();
    const style = document.getElementById(STYLE_ID);
    if (style) {
      try {
        style.remove();
      } catch {}
    }
    delete globalThis.__AGBOX_SKIN_V1__;
    delete globalThis.__AGBOX_SKIN_BOOT__;
  };

  globalThis.__AGBOX_SKIN_V1__ = {
    active: true,
    runtimeId,
    mount,
    dispose,
  };
  mount();
}

initAntigravityBoxSkin();
