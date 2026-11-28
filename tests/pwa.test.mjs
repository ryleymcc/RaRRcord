import { test } from 'node:test';
import assert from 'node:assert/strict';
import { existsSync, readFileSync } from 'node:fs';

const file = p => new URL('../public' + p, import.meta.url);

test('PWA manifest is installable and every icon it lists exists', () => {
  const manifest = JSON.parse(readFileSync(file('/manifest.webmanifest'), 'utf8'));
  assert.equal(manifest.start_url, '/');
  assert.equal(manifest.display, 'standalone');
  assert.ok(manifest.name && manifest.short_name);
  for (const icon of manifest.icons) assert.ok(existsSync(file(icon.src)), icon.src + ' is missing');
  const sizes = manifest.icons.filter(i => i.type === 'image/png').map(i => i.sizes);
  assert.ok(sizes.includes('192x192') && sizes.includes('512x512'));
  assert.ok(manifest.icons.some(i => i.purpose === 'maskable'));
});

test('service worker precaches only files that exist and never handles the API', () => {
  const sw = readFileSync(file('/sw.js'), 'utf8');
  const precache = JSON.parse(sw.match(/const PRECACHE = (\[[^\]]*\])/)[1]);
  for (const p of precache) assert.ok(existsSync(file(p)), p + ' is missing');
  assert.match(sw, /startsWith\("\/api\/"\)/);
  const layout = readFileSync(new URL('../app/layout.tsx', import.meta.url), 'utf8');
  assert.match(layout, /rel="manifest" href="\/manifest.webmanifest"/);
  assert.match(layout, /src="\/pwa.js"/);
  assert.match(readFileSync(file('/pwa.js'), 'utf8'), /register\("\/sw.js"/);
});
