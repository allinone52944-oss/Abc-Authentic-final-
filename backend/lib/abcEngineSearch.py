import json
import sqlite3
import sys
import time
import unicodedata


def normalize(text):
    value = unicodedata.normalize("NFC", str(text or "")).casefold()
    value = value.replace("য়", "য").translate(str.maketrans("ীূষশণৎ", "িুসসনত"))
    return " ".join("".join(
        ch if unicodedata.category(ch)[0] in "LMN" else " "
        for ch in value
    ).split())


def build(path):
    with sqlite3.connect(path) as db:
        db.execute("PRAGMA journal_mode=OFF")
        db.execute("PRAGMA synchronous=OFF")
        db.execute("""CREATE TABLE records (
            row_id INTEGER PRIMARY KEY, name TEXT, guardian TEXT, mother TEXT,
            gender TEXT, preview TEXT NOT NULL
        )""")
        def rows():
            for raw in sys.stdin.buffer:
                item = json.loads(raw)
                yield (item["rowIndex"], normalize(item["name"]), normalize(item["father"]),
                       normalize(item["mother"]), item["gender"],
                       json.dumps(item, ensure_ascii=False, separators=(",", ":")))
        db.executemany("INSERT INTO records VALUES (?, ?, ?, ?, ?, ?)", rows())


def search(path):
    start = time.monotonic()
    query = json.load(sys.stdin.buffer)
    where = []
    params = []
    for field in ("name", "guardian", "mother"):
        for token in normalize(query.get(field)).split():
            where.append(f"instr({field}, ?) > 0")
            params.append(token)
    if not where:
        print(json.dumps({"results": [], "took_ms": 0}))
        return
    if query.get("gender"):
        where.append("gender = ?")
        params.append(query["gender"])
    with sqlite3.connect("file:" + path + "?mode=ro", uri=True) as db:
        sql = "SELECT preview FROM records WHERE " + " AND ".join(where) + " ORDER BY row_id LIMIT 30"
        results = [json.loads(row[0]) for row in db.execute(sql, params)]
        print(json.dumps({"results": results, "took_ms": round((time.monotonic() - start) * 1000)}))


if __name__ == "__main__":
    mode, filename = sys.argv[1:]
    if mode == "build":
        build(filename)
    elif mode == "search":
        search(filename)
    else:
        raise SystemExit(2)
