"""Summarizes the REQ lines of entrada.js: totals per kind and status, and what happened inside a time window.

    python3 analisar.py <console.log> [--janela INICIO_S FIM_S]   window in seconds from the first request
"""
import argparse
import collections
import re


# Same split as the course's evaluation kit (ADR-011): the system refusing on purpose is acceptable, anything else
# in the 5xx range or a request without an answer is a failure.
CONTROLLED_REFUSAL = {429, 503}


def is_error(status: int) -> bool:
    return status == 0 or (status >= 500 and status not in CONTROLLED_REFUSAL)


def main():
    ap = argparse.ArgumentParser()
    ap.add_argument("log")
    ap.add_argument("--janela", nargs=2, type=float, action="append", default=[])
    a = ap.parse_args()

    rows = []
    for line in open(a.log):
        m = re.search(r"REQ (\d+) (\w+) (\d+) ([01])", line)
        if m:
            rows.append((int(m.group(1)), m.group(2), int(m.group(3)), int(m.group(4))))
    if not rows:
        raise SystemExit("no REQ lines")
    start = min(r[0] for r in rows)

    def summary(title, sel):
        by = collections.defaultdict(collections.Counter)
        forged = 0
        for _, kind, status, f in sel:
            by[kind][status] += 1
            forged += f
        print(f"== {title}")
        for kind, c in sorted(by.items()):
            total = sum(c.values())
            refused = sum(n for s, n in c.items() if s in CONTROLLED_REFUSAL)
            errors = sum(n for s, n in c.items() if is_error(s))
            codes = ", ".join(f"{s}: {n}" for s, n in sorted(c.items()))
            print(
                f"  {kind}: {total} requisições ({codes}); recusa controlada (429/503) {100 * refused / total:.2f}%; "
                f"erro (outro 5xx ou sem resposta) {100 * errors / total:.2f}%"
            )
        print(f"  identidade forjada que passou: {forged}")

    summary(f"teste inteiro ({(max(r[0] for r in rows) - start) / 1000:.0f} s)", rows)
    for s, e in a.janela:
        summary(f"janela {s:.0f}-{e:.0f} s", [r for r in rows if s * 1000 <= r[0] - start < e * 1000])


if __name__ == "__main__":
    main()
