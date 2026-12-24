// Replays the guesses recorded from the Python original (tests/make_reference.py) with js/articles.js and compares.
//   node tests/articles.test.mjs
import { createRequire } from 'node:module';
import { fileURLToPath } from 'node:url';
import path from 'node:path';
import fs from 'node:fs';

const root = path.resolve(path.dirname(fileURLToPath(import.meta.url)), '..');
const A = createRequire(import.meta.url)(path.join(root, 'js/articles.js'));
A.setRoot(root);
await A.loadCore(); await A.loadVectors();
const ref = JSON.parse(fs.readFileSync(path.join(root, 'tests/fixtures/reference.json'), 'utf8'));

const setOf = r => new Set(r.matches.map(m => m.i));
let total = 0, same = { matches: 0, already: 0, corrected: 0, hintSet: 0, hintTop: 0, best: 0, all: 0 };
const diffs = [];
for (const [title, d] of Object.entries(ref)) {
  const g = new A.Game(title, d.text);
  g.buildMatrices();
  d.guesses.forEach((w, k) => {
    const py = d.results[k], js = g.guessOne(w);
    total++;
    const m = JSON.stringify([...setOf(py)].sort((a, b) => a - b)) === JSON.stringify([...setOf(js)].sort((a, b) => a - b));
    const al = py.already === js.already, co = py.corrected_from === js.corrected_from && py.word === js.word;
    const hs = JSON.stringify(py.hints.map(h => h.i).sort((a, b) => a - b)) === JSON.stringify(js.hints.map(h => h.i).sort((a, b) => a - b));
    const top = a => a.hints.length ? Math.max(...a.hints.map(h => h.s)) : null;
    const ht = (top(py) === null && top(js) === null) || (top(py) !== null && top(js) !== null && Math.abs(top(py) - top(js)) <= 0.02);
    const b = (py.best === null && js.best === null) || (py.best !== null && js.best !== null && Math.abs(py.best - js.best) <= 0.02);
    same.matches += m; same.already += al; same.corrected += co; same.hintSet += hs; same.hintTop += ht; same.best += b;
    if (m && al && co && hs && ht && b) same.all++;
    else diffs.push({ title, w, py: { word: py.word, already: py.already, hints: py.hints.length, top: top(py), best: py.best, nm: py.matches.length }, js: { word: js.word, already: js.already, hints: js.hints.length, top: top(js), best: js.best, nm: js.matches.length } });
  });
}
const pct = x => (100 * x / total).toFixed(1) + '%';
console.log(`guesses: ${total}`);
for (const [k, v] of Object.entries(same)) console.log(`  ${k.padEnd(10)} ${v}/${total}  ${pct(v)}`);
if (diffs.length) { console.log('differences:'); for (const x of diffs) console.log(' ', JSON.stringify(x)); }
if (same.matches < total || same.already < total) { console.error('FAIL: exact matching differs'); process.exit(1); }
if (same.all / total < 0.9) { console.error('FAIL: less than 90% identical'); process.exit(1); }
