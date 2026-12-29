// 把纯静态站点复制到 dist/，供 GitHub Pages 上传。
const fs = require('fs');
const path = require('path');

const ROOT = path.resolve(__dirname, '..');
const DIST = path.join(ROOT, 'dist');
fs.rmSync(DIST, { recursive: true, force: true });
fs.mkdirSync(path.join(DIST, 'data'), { recursive: true });

for (const f of ['index.html', 'styles.css', 'app.js', 'favicon.svg']) {
  fs.copyFileSync(path.join(ROOT, f), path.join(DIST, f));
}
const dataDir = path.join(ROOT, 'data');
for (const f of fs.readdirSync(dataDir)) {
  if (f.endsWith('.json')) fs.copyFileSync(path.join(dataDir, f), path.join(DIST, 'data', f));
}
console.log('[build] dist/ ready:', fs.readdirSync(DIST).join(', '));
