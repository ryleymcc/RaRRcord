// Registers the service worker that makes RaRRcord installable. Loaded as a file so the CSP allows it.
if ("serviceWorker" in navigator && window.isSecureContext) {
  window.addEventListener("load", () => {
    navigator.serviceWorker.register("/sw.js", { scope: "/" }).catch(() => {
      // The app works the same without it; it just can't be installed or show the offline page.
    });
  });
}
