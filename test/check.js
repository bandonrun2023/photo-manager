// 无界面检查：node test/check.js （需先用 make-images.py 生成 /tmp/pm-test/photos）
const fs = require('fs'), path = require('path'), assert = require('assert');
const notes = require('../src/notes'), sc = require('../src/scanner'), { wgs84ToGcj02 } = require('../src/gcj');
(async () => {
  const [lng, lat] = wgs84ToGcj02(116.4074, 39.9042); assert(Math.abs(lng - 116.4137) < 0.003 && Math.abs(lat - 39.9059) < 0.003, 'gcj');
  const dir = process.argv[2] || '/tmp/pm-test/photos'; const cache = {};
  const r = await sc.scan(dir, cache); const gps = Object.values(cache).filter((c) => c.lat !== undefined);
  console.log('扫描', r.all.length, '带GPS', gps.length); assert(gps.length === r.all.length - 1);
  const f = path.join(dir, 'IMG_北京_000.jpg');
  notes.write(f, { tags: ['旅行', '北京'], note: '天安门\n第二行', meta: { taken: cache[f].taken, latitude: cache[f].lat, longitude: cache[f].lng, camera: cache[f].camera } });
  const txt = fs.readFileSync(notes.mdPath(f), 'utf8'); console.log(txt);
  const b = notes.read(f); assert.deepStrictEqual(b.tags, ['旅行', '北京']); assert.strictEqual(b.note, '天安门\n第二行');
  console.log('OK');
})();
