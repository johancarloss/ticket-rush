"""Summarizes the REQ lines of entrada.js: totals per kind and status, and what happened inside a time window.

    python3 analisar.py <console.log> [--janela INICIO_S FIM_S]   window in seconds from the first request
"""
import argparse
import collections
import re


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
            errors = sum(n for s, n in c.items() if s == 0 or s >= 500)
            codes = ", ".join(f"{s}: {n}" for s, n in sorted(c.items()))
            print(f"  {kind}: {total} requisições ({codes}); erro (5xx ou sem resposta) {100 * errors / total:.2f}%")
        print(f"  identidade forjada que passou: {forged}")

    summary(f"teste inteiro ({(max(r[0] for r in rows) - start) / 1000:.0f} s)", rows)
    for s, e in a.janela:
        summary(f"janela {s:.0f}-{e:.0f} s", [r for r in rows if s * 1000 <= r[0] - start < e * 1000])


if __name__ == "__main__":
    main()
