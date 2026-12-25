// Unit tests for src/utils/kana_romaji.ts (run after `npm run build`):
//   node scripts/kana-romaji-test.js
const assert = require('assert');
const fs = require('fs');
const path = require('path');
const { kanaToRomaji, hasJapanese } = require('../dist/utils/kana_romaji');

const cases = [
  ['カクメイ', 'Kakumei'],
  ['シヨウ', 'Shiyou'],
  ['サクラ', 'Sakura'],
  ['タンタントウ', 'Tantantou'],
  ['カッコ', 'Kakko'],
  ['マッチ', 'Matchi'],
  ['カー', 'Kaa'],
  ['シンアイ', "Shin'ai"],
  ['キャプテン', 'Kyaputen'],
  ['シャドウ', 'Shadou'],
  ['ロン', 'Ron'],
  ['ヲ', 'Wo'],
  ['ヴァンパイア', 'Vanpaia'],
  ['loveloveシユカア', 'Loveloveshiyukaa'],
  ['PUTYOURFAITHINME', 'PUTYOURFAITHINME'],
  ['', ''],
];
for (const [input, expected] of cases) {
  assert.strictEqual(kanaToRomaji(input), expected, `kanaToRomaji(${JSON.stringify(input)})`);
}

assert.strictEqual(hasJapanese('唱'), true);
assert.strictEqual(hasJapanese('革命'), true);
assert.strictEqual(hasJapanese('サクラ'), true);
assert.strictEqual(hasJapanese('BRILLIANT 2U'), false);
assert.strictEqual(hasJapanese(''), false);

// Real DB spot-check: 唱 (mcode 38799) carries title_yomi シヨウ in the game mdb.
const mdbPath = path.resolve(__dirname, '../../linux-server-deploy/plugins/mdx-3.2.3-fork/webui/uploads/mdb_title.xml');
if (fs.existsSync(mdbPath)) {
  const xml = fs.readFileSync(mdbPath, 'utf8');
  const block = xml.match(/<music>\s*<mcode[^>]*>38799<\/mcode>[\s\S]*?<\/music>/);
  assert.ok(block, 'mcode 38799 block found in mdb_title.xml');
  const yomi = block[0].match(/<title_yomi>([^<]*)<\/title_yomi>/)[1];
  assert.strictEqual(kanaToRomaji(yomi), 'Shiyou');
  console.log('mdb spot-check: 38799 唱 -> ' + yomi + ' -> Shiyou');
} else {
  console.log('mdb spot-check skipped (staging mdb_title.xml not present)');
}

console.log('kana-romaji: all ' + (cases.length + 5) + ' assertions passed');
