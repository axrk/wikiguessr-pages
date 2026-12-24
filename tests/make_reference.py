"""Record the Python original's answers for a fixed list of guesses on fixture articles (tests/fixtures/reference.json).

    OFFLINE=1 /path/to/wikiguessr/.venv/bin/python tests/make_reference.py /path/to/wikiguessr

The Node test (tests/articles.test.mjs) replays the same guesses with js/articles.js and compares.
"""
import json
import os
import random
import sys
from pathlib import Path

os.environ["OFFLINE"] = "1"
SRC = Path(sys.argv[1]).resolve()
sys.path.insert(0, str(SRC))
os.chdir(SRC)
import server  # noqa: E402

HERE = Path(__file__).resolve().parent
ARTICLES = ["Karachi", "Ginkgo biloba", "Catherine de Médicis", "République centrafricaine"]
cache = {x[0]: x[1] for x in json.loads((SRC / ".articles_cache.json").read_text(encoding="utf-8"))}
GENERIC = ["histoire", "guerre", "roi", "ville", "animal", "métier", "france", "paris", "1900", "2000", "1550", "musique", "art",
           "science", "président", "armée", "eau", "famille", "pays", "fleuve", "capitale", "oiseau", "arbre", "feuille", "plante",
           "inde", "afrique", "allemagne", "londres", "religion", "mere", "peintre", "félin", "vin", "mer", "ocean", "oceanie",
           "arbres", "chevaux", "politique", "econmie", "population"]
rnd = random.Random(7)
out = {}
for title in ARTICLES:
    text = cache[title]
    g = server.Game(title, text)
    pool = sorted({w.lower() for w in g.words if len(w) >= 4})
    guesses = GENERIC + rnd.sample(pool, 14)
    res = []
    for w in guesses:
        res.append(g.guess_one(w))
    out[title] = {"text": text, "guesses": guesses, "results": res}
(HERE / "fixtures").mkdir(exist_ok=True)
(HERE / "fixtures" / "reference.json").write_text(json.dumps(out, ensure_ascii=False), encoding="utf-8")
print({t: len(v["guesses"]) for t, v in out.items()})
