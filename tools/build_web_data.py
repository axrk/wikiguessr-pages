"""Export the data the browser needs for the Articles mode (js/articles.js) into data/articles/.

Run it with a Python that has spaCy (fr_core_news_md), simplemma and numpy, from a checkout of the original Python
Wikiguessr that holds data/models/frwac.f16.npy:

    /path/to/wikiguessr/.venv/bin/python tools/build_web_data.py /path/to/wikiguessr

Outputs (all gzip, read in the browser with DecompressionStream):
  lex.tsv.gz        simplemma French dictionary: "form<TAB>lemma", in dictionary order (spell-check + lemmas)
  lemx.tsv.gz       extra "word<TAB>lemma" for vocabulary words whose simplemma lemma the dictionary lookup alone misses
  spacy.words.gz    one line per spaCy vector row: the lowercase words that borrow that row (space separated)
  spacy.vec.gz      int8, rows x 300, each row a unit vector scaled by 127
  frwac.words.gz    the FRWAC_N most frequent frWac words, one per line
  frwac.vec.gz      int8, FRWAC_N x 500, unit vectors scaled by 127
  meta.json         spaCy stop words, categories, curated topic titles, vector shapes
"""
import gzip
import json
import re
import sys
from pathlib import Path

import numpy as np

SRC = Path(sys.argv[1]).resolve()
OUT = Path(__file__).resolve().parent.parent / "data" / "articles"
FRWAC_N = 50000
sys.path.insert(0, str(SRC))

OUT.mkdir(parents=True, exist_ok=True)


def gz(name: str, data: bytes) -> None:
    with gzip.GzipFile(OUT / name, "wb", compresslevel=9, mtime=0) as f:
        f.write(data)
    print(f"{name}: {(OUT / name).stat().st_size / 1e6:.2f} MB")


def unit_i8(m: np.ndarray) -> bytes:
    m = np.asarray(m, dtype="float32")
    m = m / (np.linalg.norm(m, axis=1, keepdims=True) + 1e-9)
    return np.clip(np.round(m * 127), -127, 127).astype("int8").tobytes()


import simplemma
import spacy
from simplemma.strategies.dictionaries import DefaultDictionaryFactory
from spacy.lang.fr.stop_words import STOP_WORDS

from categories import CATEGORIES
from topics import TOPICS

# ---- lexicon + lemmas ----
d = DefaultDictionaryFactory().get_dictionary("fr")
dict_lemma = {}
lines = []
for form, lem in d.items():
    lem = lem if isinstance(lem, str) else lem.decode()
    lines.append(f"{form}\t{'' if lem == form else lem}")
    dict_lemma.setdefault(form, lem)
gz("lex.tsv.gz", "\n".join(lines).encode())

# ---- spaCy md ----
nlp = spacy.load("fr_core_news_md", exclude=["tok2vec", "tagger", "parser", "attribute_ruler", "lemmatizer", "ner", "morphologizer", "senter"])
voc = nlp.vocab
rows: dict[int, list[str]] = {}
for h, r in voc.vectors.key2row.items():
    try:
        s = voc.strings[h]
    except KeyError:
        continue
    if s == s.lower() and s.isalnum():
        rows.setdefault(r, []).append(s)
n_rows = voc.vectors.shape[0]
gz("spacy.words.gz", "\n".join(" ".join(sorted(rows.get(r, []))) for r in range(n_rows)).encode())
gz("spacy.vec.gz", unit_i8(voc.vectors.data))

# ---- frWac (top N by frequency; the vocab file is frequency-ordered) ----
mdir = SRC / "data" / "models"
fw_words = (mdir / "frwac.vocab.txt").read_text(encoding="utf-8").split("\n")
mat = np.load(mdir / "frwac.f16.npy", mmap_mode="r")
keep = [i for i, w in enumerate(fw_words[:FRWAC_N * 2]) if w and w == w.lower() and w.isalnum()][:FRWAC_N]
fw_kept = [fw_words[i] for i in keep]
gz("frwac.words.gz", "\n".join(fw_kept).encode())
gz("frwac.vec.gz", unit_i8(np.asarray(mat[keep], dtype="float32")))

# ---- lemma extras: vocabulary words where simplemma disagrees with "dictionary lookup, else the word itself" ----
vocab_words = set(fw_kept)
for ws in rows.values():
    vocab_words.update(ws)
vocab_words.update(f.lower() for f in d if f.isalpha())
extra = []
for w in sorted(vocab_words):
    pred = dict_lemma.get(w, w)
    real = simplemma.lemmatize(w, lang="fr")
    if real != pred:
        extra.append(f"{w}\t{real}")
gz("lemx.tsv.gz", "\n".join(extra).encode())
print("lemma extras:", len(extra), "of", len(vocab_words))

# ---- meta ----
seen, topics = set(), []
for block in TOPICS.values():
    for t in re.split(r"[;\n]", block):
        t = t.strip()
        if t and t not in seen:
            seen.add(t)
            topics.append(t)
meta = {"stop_words": sorted(STOP_WORDS), "categories": CATEGORIES, "topics": topics,
        "spacy": {"rows": n_rows, "dim": int(voc.vectors.shape[1])}, "frwac": {"n": len(fw_kept), "dim": int(mat.shape[1])}}
(OUT / "meta.json").write_text(json.dumps(meta, ensure_ascii=False, separators=(",", ":")), encoding="utf-8")
print("meta.json", (OUT / "meta.json").stat().st_size)
