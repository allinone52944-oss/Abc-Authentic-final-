import json
from functools import lru_cache
import contextlib
import sqlite3
import sys
import time
import unicodedata
from pathlib import Path

with Path(__file__).with_name("abcEngineNameAliases.json").open(encoding="utf-8") as aliases:
    NAME_ALIASES = json.load(aliases)

BN_EQUIVALENTS = str.maketrans("ীূষশণৎ", "িুসসনত")


def normalize(text):
    value = unicodedata.normalize("NFC", str(text or "")).casefold()
    value = value.replace("য়", "য").translate(BN_EQUIVALENTS)
    return " ".join("".join(
        ch if unicodedata.category(ch)[0] in "LMN" else " "
        for ch in value
    ).split())


def add_text_index(db):
    if db.execute('SELECT 1 FROM sqlite_master WHERE name = ?', ('terms',)).fetchone():
        return
    db.execute("CREATE VIRTUAL TABLE IF NOT EXISTS terms USING fts5(name, guardian, mother, content='', tokenize='trigram')")
    db.execute('INSERT INTO terms(rowid, name, guardian, mother) SELECT row_id, name, guardian, mother FROM records')


def build(path):
    with contextlib.closing(sqlite3.connect(path)) as db:
        db.execute("PRAGMA journal_mode=OFF")
        db.execute("PRAGMA synchronous=OFF")
        db.execute("""CREATE TABLE records (
            row_id INTEGER PRIMARY KEY, name TEXT, guardian TEXT, mother TEXT,
            gender TEXT, preview TEXT NOT NULL
        )""")
        cached = lru_cache(maxsize=8192)(normalize)
        def rows():
            for raw in sys.stdin.buffer:
                preview = raw.decode("utf-8").strip()
                item = json.loads(preview)
                yield (item["rowIndex"], cached(item["name"]), cached(item["father"]),
                       cached(item["mother"]), item["gender"],
                       preview)
        db.executemany("INSERT INTO records VALUES (?, ?, ?, ?, ?, ?)", rows())
        add_text_index(db)
        db.commit()


def find_previews(db, groups, gender, limit, seen=()):
    where = []
    params = []
    phrases = []
    for field, spellings in groups:
        where.append("(" + " OR ".join(f"instr({field}, ?) > 0" for _ in spellings) + ")")
        params.extend(spellings)
        if all(len(spelling) >= 3 for spelling in spellings):
            phrases.append("(" + " OR ".join(f'{field} : "{spelling}"' for spelling in spellings) + ")")
    if gender:
        where.append("gender = ?")
        params.append(gender)
    if seen:
        where.append("row_id NOT IN (" + ", ".join("?" for _ in seen) + ")")
        params.extend(seen)
    if phrases and db.execute("SELECT 1 FROM sqlite_master WHERE name = 'terms'").fetchone():
        where.insert(0, "row_id IN (SELECT rowid FROM terms WHERE terms MATCH ?)")
        params.insert(0, " AND ".join(phrases))
    sql = "SELECT row_id, preview FROM records WHERE " + " AND ".join(where) + " ORDER BY row_id LIMIT ?"
    return db.execute(sql, [*params, limit]).fetchall()


def search(path):
    start = time.monotonic()
    query = json.load(sys.stdin.buffer)
    original = [(field, (token,)) for field in ("name", "guardian", "mother")
                for token in normalize(query.get(field)).split()]
    matches = []
    if original:
        preferred = [(field, tuple(dict.fromkeys(map(normalize, NAME_ALIASES.get(tokens[0], tokens)))))
                     for field, tokens in original]
        gender = query.get("gender")
        with contextlib.closing(sqlite3.connect("file:" + path + "?mode=ro", uri=True)) as db:
            matches = find_previews(db, preferred, gender, 30)
            if preferred != original and len(matches) < 30:
                seen = [row_id for row_id, _ in matches]
                matches.extend(find_previews(db, original, gender, 30 - len(matches), seen))
    results = [json.loads(preview) for _, preview in matches]
    print(json.dumps({"results": results, "took_ms": round((time.monotonic() - start) * 1000)}))


if __name__ == "__main__":
    mode, filename = sys.argv[1:]
    if mode == "build":
        build(filename)
    elif mode == "index":
        with contextlib.closing(sqlite3.connect(filename)) as db:
            add_text_index(db)
            db.commit()
    elif mode == "search":
        search(filename)
    else:
        raise SystemExit(2)
