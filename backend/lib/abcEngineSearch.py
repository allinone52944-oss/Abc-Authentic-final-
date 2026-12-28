import json
from functools import lru_cache
import contextlib
import sqlite3
import zlib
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


BLOCK = 2048
COLUMNS = {"name": 0, "guardian": 1, "mother": 2}


def build(path):
    # Separate narrow search blocks from the larger, already redacted previews.
    # The worker never receives the protected number or date.
    with contextlib.closing(sqlite3.connect(path)) as db:
        db.execute("PRAGMA journal_mode=OFF")
        db.execute("PRAGMA synchronous=OFF")
        db.execute("CREATE TABLE keys (start INTEGER PRIMARY KEY, data BLOB NOT NULL)")
        db.execute("CREATE TABLE cards (start INTEGER PRIMARY KEY, data BLOB NOT NULL)")
        cached = lru_cache(maxsize=8192)(normalize)
        keys, cards = [], []
        count = 0

        def flush():
            for table, rows in (("keys", keys), ("cards", cards)):
                compressed = zlib.compress(b"\n".join(rows), 4)
                db.execute(f"INSERT INTO {table} VALUES (?,?)", (count - len(rows), compressed))
                rows.clear()

        for raw in sys.stdin.buffer:
            item = json.loads(raw)
            if item["rowIndex"] != count or item["gender"] not in ("male", "female"):
                raise ValueError("Invalid row order or gender")
            fields = [cached(item[k]) for k in ("name", "father", "mother")]
            keys.append("\t".join(fields + [item["gender"]]).encode())
            cards.append(raw.rstrip(b"\r\n"))
            count += 1
            if len(keys) == BLOCK:
                flush()
        if keys:
            flush()
        if len(sys.argv) > 3 and count != int(sys.argv[3]):
            raise ValueError("Incomplete area")
        db.execute("PRAGMA user_version=2")
        db.commit()


def compact_previews(db, groups, gender, limit, seen):
    checks = [(COLUMNS[field], tuple(s.encode() for s in variants)) for field, variants in groups]
    # A required term can rule out entire blocks before splitting any lines.
    _, anchors = max(checks, key=lambda c: min(map(len, c[1])))
    sex = gender.encode() if gender else None
    matches = []
    for start, packed in db.execute("SELECT start,data FROM keys ORDER BY start"):
        data = zlib.decompress(packed)
        if not any(term in data for term in anchors):
            continue
        previews = None
        for offset, line in enumerate(data.split(b"\n")):
            if len(anchors) == 1 and anchors[0] not in line:
                continue
            fields = line.split(b"\t")
            if (sex and fields[3] != sex) or start + offset in seen:
                continue
            if not all(any(term in fields[col] for term in terms) for col, terms in checks):
                continue
            if previews is None:
                blob, = db.execute("SELECT data FROM cards WHERE start=?", (start,)).fetchone()
                previews = zlib.decompress(blob).split(b"\n")
            matches.append((start + offset, previews[offset]))
            if len(matches) == limit:
                return matches
    return matches


def find_previews(db, groups, gender, limit, seen=()):
    if db.execute("PRAGMA user_version").fetchone()[0] == 2:
        return compact_previews(db, groups, gender, limit, seen)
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
    mode, filename = sys.argv[1:3]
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
