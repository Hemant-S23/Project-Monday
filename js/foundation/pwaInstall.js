/**
 * PROJECT MONDAY — CHROME PWA INSTALL & SERVICE WORKER CONTROLLER
 * Enables 1-click Chrome Desktop & Android installation and guarantees fresh builds.
 */

export function initPwaSupport() {
  if (typeof window === 'undefined') return;

  // 1. Register Service Worker cleanly with automatic new-version activation
  if ('serviceWorker' in navigator) {
    window.addEventListener('load', () => {
      navigator.serviceWorker.register('/sw.js', { scope: '/' })
        .then((reg) => {
          reg.update().catch(() => {});
          if (reg.waiting) {
            reg.waiting.postMessage({ type: 'SKIP_WAITING' });
          }
          reg.addEventListener('updatefound', () => {
            const nextWorker = reg.installing;
            if (!nextWorker) return;
            nextWorker.addEventListener('statechange', () => {
              if (nextWorker.state === 'installed' && navigator.serviceWorker.controller) {
                nextWorker.postMessage({ type: 'SKIP_WAITING' });
              }
            });
          });
        })
        .catch(() => {});
    });
  }

  // 2. Capture native Chrome install prompt
  let deferredPrompt = null;
  const isStandalone = window.matchMedia('(display-mode: standalone)').matches || window.navigator.standalone === true;

  const updateInstallButtons = (visible) => {
    document.querySelectorAll('[data-pwa-install]').forEach((btn) => {
      btn.style.display = visible ? '' : 'none';
    });
  };

  if (isStandalone) {
    updateInstallButtons(false);
    return;
  }

  window.addEventListener('beforeinstallprompt', (e) => {
    e.preventDefault();
    deferredPrompt = e;
    window.__mondayPwaPrompt = e;
    updateInstallButtons(true);
  });

  window.addEventListener('appinstalled', () => {
    deferredPrompt = null;
    window.__mondayPwaPrompt = null;
    updateInstallButtons(false);
  });

  document.addEventListener('click', async (e) => {
    const btn = e.target.closest('[data-pwa-install]');
    if (!btn || !deferredPrompt) return;
    e.preventDefault();
    try {
      await deferredPrompt.prompt();
      const choice = await deferredPrompt.userChoice;
      if (choice && choice.outcome === 'accepted') {
        updateInstallButtons(false);
      }
      deferredPrompt = null;
      window.__mondayPwaPrompt = null;
    } catch (_) {}
  });
}

initPwaSupport();
