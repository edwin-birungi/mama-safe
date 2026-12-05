'use strict';
// Makes text safe for every phone. Curly quotes, long dashes, accents and emoji can show as "?" on basic
// handsets, and a single such character turns an SMS into the costlier 70-character kind.
// Only plain printable characters are kept; everything else becomes its closest plain form or is dropped.
const MAP = new Map([
  ['‘', "'"], ['’', "'"], ['‚', ','], ['‛', "'"], ['“', '"'], ['”', '"'], ['„', '"'],
  ['–', '-'], ['—', '-'], ['−', '-'], ['…', '...'], [' ', ' '], ['•', '*'], ['·', '-'],
  ['×', 'x'], ['→', '->'], ['←', '<-'], ['°', ' deg'], ['æ', 'ae'], ['Æ', 'AE'], ['ø', 'o'], ['Ø', 'O'], ['ß', 'ss']
]);
function plain(text) {
  return String(text == null ? '' : text)
    .replace(/[^\x00-\x7F]/g, (ch) => MAP.get(ch) ?? ch)
    .normalize('NFD').replace(/[̀-ͯ]/g, '')   // e + accent -> e
    .replace(/[^\n\x20-\x7E]/g, '')                       // drop emoji and anything else not plain
    .replace(/[ \t]{2,}/g, ' ');
}
module.exports = { plain };
