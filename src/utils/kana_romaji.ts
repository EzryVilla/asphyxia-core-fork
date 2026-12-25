/**
 * Kana -> romaji (Hepburn-style) for Japanese song titles, using the game's
 * own title_yomi reading from the music DB. No external dependencies.
 * Browser mirror lives in the mdx plugin's webui/js/common.js (ddrRomajiSub);
 * keep the two tables/algorithm in sync.
 *
 * Note: title_yomi is the game's sort key and uses historical kana spelling
 * (e.g. 唱 -> シヨウ -> "Shiyou", not modern "Shō"); we transliterate it
 * literally rather than guessing modern pronunciations.
 */

const BASIC: Record<string, string> = {
  あ: 'a', い: 'i', う: 'u', え: 'e', お: 'o',
  か: 'ka', き: 'ki', く: 'ku', け: 'ke', こ: 'ko',
  さ: 'sa', し: 'shi', す: 'su', せ: 'se', そ: 'so',
  た: 'ta', ち: 'chi', つ: 'tsu', て: 'te', と: 'to',
  な: 'na', に: 'ni', ぬ: 'nu', ね: 'ne', の: 'no',
  は: 'ha', ひ: 'hi', ふ: 'fu', へ: 'he', ほ: 'ho',
  ま: 'ma', み: 'mi', む: 'mu', め: 'me', も: 'mo',
  や: 'ya', ゆ: 'yu', よ: 'yo',
  ら: 'ra', り: 'ri', る: 'ru', れ: 're', ろ: 'ro',
  わ: 'wa', ゐ: 'wi', ゑ: 'we', を: 'wo', ん: 'n',
  が: 'ga', ぎ: 'gi', ぐ: 'gu', げ: 'ge', ご: 'go',
  ざ: 'za', じ: 'ji', ず: 'zu', ぜ: 'ze', ぞ: 'zo',
  だ: 'da', ぢ: 'ji', づ: 'zu', で: 'de', ど: 'do',
  ば: 'ba', び: 'bi', ぶ: 'bu', べ: 'be', ぼ: 'bo',
  ぱ: 'pa', ぴ: 'pi', ぷ: 'pu', ぺ: 'pe', ぽ: 'po',
  ゔ: 'vu',
  ぁ: 'a', ぃ: 'i', ぅ: 'u', ぇ: 'e', ぉ: 'o',
  ゃ: 'ya', ゅ: 'yu', ょ: 'yo',
  ゕ: 'ka', ゖ: 'ke',
};

const DIGRAPH: Record<string, string> = {
  きゃ: 'kya', きゅ: 'kyu', きょ: 'kyo',
  しゃ: 'sha', しゅ: 'shu', しょ: 'sho',
  ちゃ: 'cha', ちゅ: 'chu', ちょ: 'cho',
  にゃ: 'nya', にゅ: 'nyu', にょ: 'nyo',
  ひゃ: 'hya', ひゅ: 'hyu', ひょ: 'hyo',
  みゃ: 'mya', みゅ: 'myu', みょ: 'myo',
  りゃ: 'rya', りゅ: 'ryu', りょ: 'ryo',
  ぎゃ: 'gya', ぎゅ: 'gyu', ぎょ: 'gyo',
  じゃ: 'ja', じゅ: 'ju', じょ: 'jo',
  びゃ: 'bya', びゅ: 'byu', びょ: 'byo',
  ぴゃ: 'pya', ぴゅ: 'pyu', ぴょ: 'pyo',
  ふぁ: 'fa', ふぃ: 'fi', ふぇ: 'fe', ふぉ: 'fo',
  てぃ: 'ti', でぃ: 'di', とぅ: 'tu', どぅ: 'du',
  うぃ: 'wi', うぇ: 'we', うぉ: 'wo',
  ゔぁ: 'va', ゔぃ: 'vi', ゔぇ: 've', ゔぉ: 'vo',
  しぇ: 'she', じぇ: 'je', ちぇ: 'che',
};

export function hasJapanese(s: string): boolean {
  return /[぀-ヿ㐀-䶿一-鿿]/.test(s);
}

function moraAt(s: string, i: number): { romaji: string; len: number } | null {
  const two = s.substr(i, 2);
  if (DIGRAPH[two]) return { romaji: DIGRAPH[two], len: 2 };
  const one = BASIC[s[i]];
  if (one) return { romaji: one, len: 1 };
  return null;
}

export function kanaToRomaji(input: string): string {
  let s = '';
  for (const ch of input) {
    const c = ch.codePointAt(0)!;
    s += (c >= 0x30a1 && c <= 0x30f6) ? String.fromCharCode(c - 0x60) : ch;
  }

  let out = '';
  let sokuon = false;
  for (let i = 0; i < s.length; i++) {
    const ch = s[i];
    if (ch === 'っ') { sokuon = true; continue; }
    if (ch === 'ー') {
      const last = out[out.length - 1];
      if (last && 'aeiou'.includes(last)) out += last;
      continue;
    }
    const m = moraAt(s, i);
    if (!m) { out += ch; sokuon = false; continue; }
    i += m.len - 1;

    let romaji = m.romaji;
    if (sokuon) {
      out += romaji.startsWith('ch') ? 't' : romaji[0];
      sokuon = false;
    }
    if (romaji === 'n') {
      const next = moraAt(s, i + 1);
      if (next && /^[aeiouy]/.test(next.romaji)) romaji = "n'";
    }
    out += romaji;
  }
  return out ? out[0].toUpperCase() + out.slice(1) : out;
}
