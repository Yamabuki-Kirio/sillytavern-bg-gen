(async () => {
    let version = '';
    try {
        const manifestUrl = new URL('./manifest.json', import.meta.url);
        const res = await fetch(`${manifestUrl.href}?_=${Date.now()}`, { cache: 'no-store' });
        if (res.ok) {
            const manifest = await res.json();
            if (manifest?.version) {
                version = String(manifest.version);
            }
        }
    } catch {
        // fallback to timestamp below
    }

    const cacheBust = version || String(Date.now());
    const appUrl = new URL(`./app.js?v=${encodeURIComponent(cacheBust)}`, import.meta.url);
    await import(appUrl.href);
})();
