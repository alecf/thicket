# Read the JSON that Dump.lean writes, and answer measurement 2 of
# docs/plans/2026-12-06-lean-support.md.
#
#   python3 -I analyze_dumps.py <mathlib4 dir> <dumps dir> <sample.txt> <judge-set.json>
#
# 1. Time per file over the sample.
# 2. The elaborator's local/global verdict against the spelling guess in
#    tactic_dups.py, over the identifiers inside the judged groups.
# 3. Whether each judged group still matches with real syntax kinds (L0) and
#    with elaborator-driven renaming (L1).
import bisect, json, os, re, sys, collections

LOCAL = re.compile(r"^(h[\w'₀-₉]*|this|[a-zA-ZͰ-Ͽ][₀-₉']*|[a-z]\d)$")
# The kinds a tactic block arrives as. `tacticSeq1Indented` follows `by`;
# `cdot` is a `·` bullet.
BLOCK_KINDS = {"Lean.Parser.Tactic.tacticSeq1Indented", "Lean.cdot"}


class Node:
    __slots__ = ("tag", "kind", "start", "end", "kids")

    def __init__(self, tag, kind, start, end):
        self.tag, self.kind, self.start, self.end, self.kids = tag, kind, start, end, []


def build(flat):
    """Rebuild the trees from Dump.lean's preorder list."""
    roots, i = [], 0

    def take():
        nonlocal i
        e = flat[i]; i += 1
        if e[0] == "n":
            n = Node("n", e[1], e[2], e[3])
            for _ in range(e[4]): n.kids.append(take())
            return n
        if e[0] in ("a", "i"): return Node(e[0], e[1], e[2], e[3])
        return Node("m", "", 0, 0)

    while flat[i][0] != "end": roots.append(take())
    return roots


def walk(n):
    yield n
    for k in n.kids: yield from walk(k)


def verdicts(idents):
    """(start, end) -> 'local' or 'global'. A local reading anywhere wins."""
    v = {}
    for a, b, what in idents:
        if what == "end": continue
        k = (a, b)
        v[k] = "local" if what == "local" or v.get(k) == "local" else "global"
    return v


def resolve(x, verdict):
    """Verdict for an identifier leaf. A dotted name such as `ν.singularPart`
    gets its verdict from its head, which the elaborator records alone.
    None for `[anonymous]`, the identifier inside a `hygieneInfo` node, which
    is not source text, and for names the elaborator recorded nothing about."""
    if x.kind == "[anonymous]": return "synthetic"
    v = verdict.get((x.start, x.end))
    if v: return v
    head = x.kind.split(".")[0]
    return "local-head" if verdict.get((x.start, x.start + len(head.encode()))) == "local" else None


def stream(n, verdict, level):
    """Token stream of a subtree. L1 renames locals by first occurrence."""
    out, names = [], {}

    def go(x):
        if x.tag == "n":
            if x.kind != "null": out.append(x.kind)
            for k in x.kids: go(k)
        elif x.tag == "a": out.append("A:" + x.kind)
        elif x.tag == "i":
            v = resolve(x, verdict)
            if v == "synthetic": return
            if level == 1 and v == "local":
                out.append("$%d" % names.setdefault(x.kind, len(names)))
            elif level == 1 and v == "local-head":
                head, rest = x.kind.split(".", 1)
                out.append("$%d.%s" % (names.setdefault(head, len(names)), rest))
            else: out.append("I:" + x.kind)
    go(n)
    return tuple(out)


def leaves(n):
    return [x for x in walk(n) if x.tag in ("a", "i")]


def main(root, dumps, sample_path, judge_path):
    def load(rel):
        p = os.path.join(dumps, rel + ".json")
        if not os.path.exists(p) or os.path.getsize(p) == 0: return None
        return json.load(open(p, encoding="utf-8"))

    # 1. Time per file.
    sample = [l.strip() for l in open(sample_path) if l.strip()]
    got = [(f, load(f)) for f in sample]
    ok = [(f, d) for f, d in got if d]
    print("sample", len(sample), "dumped", len(ok), "failed", len(sample) - len(ok))
    for key in ("headerMs", "elabMs"):
        xs = sorted(d[key] for _, d in ok)
        print(f"{key}: median {xs[len(xs)//2]} p90 {xs[int(len(xs)*.9)]} max {xs[-1]} sum {sum(xs)}")
    tot = sorted(d["headerMs"] + d["elabMs"] for _, d in ok)
    print(f"total per file: median {tot[len(tot)//2]} p90 {tot[int(len(tot)*.9)]} mean {sum(tot)/len(tot):.0f}")
    print("files with errors", sum(1 for _, d in ok if d["errors"]))
    kb = sum(os.path.getsize(os.path.join(root, f)) for f, _ in ok) / 1024
    print(f"elab ms per source KiB: {sum(d['elabMs'] for _, d in ok)/kb:.1f}")

    # 2 and 3. The judged groups.
    groups = json.load(open(judge_path))
    guess_vs = collections.Counter(); unresolved = collections.Counter()
    survive = collections.Counter(); detail = []
    cache = {}
    for g in groups:
        keys0, keys1, found = [], [], 0
        for path, a, b in g["locs"]:
            if path not in cache:
                d = load(path)
                if d is None: cache[path] = None
                else:
                    text = open(os.path.join(root, path), "rb").read()
                    starts = [0] + [i + 1 for i, c in enumerate(text) if c == 10]
                    cache[path] = (build(d["nodes"]), verdicts(d["idents"]), starts)
            if cache[path] is None: continue
            trees, verdict, starts = cache[path]
            line = lambda off: bisect.bisect_right(starts, off)  # 1-based
            best = None
            for t in trees:
                for n in walk(t):
                    if n.tag == "n" and n.kind in BLOCK_KINDS and n.end > n.start \
                            and a <= line(n.start) <= a + 1 and line(max(n.start, n.end - 1)) == b:
                        if best is None or n.end - n.start > best.end - best.start: best = n
            if best is None: continue
            found += 1
            keys0.append(stream(best, verdict, 0)); keys1.append(stream(best, verdict, 1))
            for x in leaves(best):
                if x.tag != "i": continue
                v = resolve(x, verdict)
                if v == "synthetic": continue
                if v is None: unresolved[x.kind] += 1; v = "none"
                if v == "local-head": v = "local"
                guess = "local" if LOCAL.match(x.kind) else "global"
                guess_vs[(guess, v)] += 1
        m0 = len(set(keys0)) == 1 and found == len(g["locs"])
        m1 = len(set(keys1)) == 1 and found == len(g["locs"])
        survive[(g["level"], found == len(g["locs"]), m0, m1)] += 1
        detail.append((g["id"], g["level"], len(g["locs"]), found, m0, m1))

    print("\nidentifier verdicts in judged blocks (guess, elaborator):")
    for k, n in sorted(guess_vs.items()): print(" ", k, n)
    print("unresolved identifiers:", sum(unresolved.values()), "most common:", unresolved.most_common(12))
    print("\njudged groups: (level, all copies located, L0 match, L1 match) -> count")
    for k, n in sorted(survive.items()): print(" ", k, n)
    for row in detail:
        if not (row[4] or row[5]) or row[3] != row[2]: print("  miss", row)


def rank_dumped(root, dumps, files, text_groups):
    """Rank every tactic block in the dumped files with real syntax, and compare
    with the text scan restricted to the same files. Same score and subsumption
    as tactic_dups.py. Tokens are leaves, so sizes are comparable."""
    groups = {0: collections.defaultdict(list), 1: collections.defaultdict(list)}
    for path in files:
        p = os.path.join(dumps, path + ".json")
        if not os.path.exists(p) or os.path.getsize(p) == 0: continue
        d = json.load(open(p, encoding="utf-8"))
        text = open(os.path.join(root, path), "rb").read()
        starts = [0] + [i + 1 for i, c in enumerate(text) if c == 10]
        line = lambda off: bisect.bisect_right(starts, off)
        verdict = verdicts(d["idents"])
        for t in build(d["nodes"]):
            for n in walk(t):
                if n.tag != "n" or n.kind not in BLOCK_KINDS or n.end <= n.start: continue
                lv = leaves(n)
                if len(lv) < 15 or line(n.end - 1) == line(n.start): continue
                loc = (path, line(n.start), line(n.end - 1))
                groups[0][stream(n, verdict, 0)].append((loc, len(lv)))
                groups[1][stream(n, verdict, 1)].append((loc, len(lv)))
    found, seen0 = [], set()
    for level, k in ((0, 0.9), (1, 0.6)):
        for key, items in groups[level].items():
            locs = sorted({x[0] for x in items})
            if len(locs) < 2: continue
            if level == 1 and frozenset(locs) in seen0: continue
            if level == 0: seen0.add(frozenset(locs))
            n = items[0][1]
            found.append(dict(level=level, tokens=n, copies=len(locs), locs=locs,
                              score=n ** 1.5 * (len(locs) - 1) ** k))
    found.sort(key=lambda f: (-f["score"], f["locs"]))
    kept = []
    for x in found:
        # Non-strict containment: a `·` bullet and the block inside it span the
        # same lines, and the lower-ranked of the two must go.
        if not any(all(any(a[0] == b[0] and b[1] <= a[1] and a[2] <= b[2]
                           for b in y["locs"]) for a in x["locs"]) for y in kept):
            kept.append(x)
    fileset = set(files)
    text_in = [g for g in text_groups if all(l[0] in fileset for l in g["locs"])]
    # A copy is "the same" when it starts on the line after the text scan's `by`
    # line, or on the bullet line itself, and ends on the same line.
    def same(a, b):
        return a[0] == b[0] and a[2] == b[2] and b[1] <= a[1] <= b[1] + 1
    def matches(x, g):
        return len(x["locs"]) == len(g["locs"]) and all(any(same(a, b) for b in g["locs"]) for a in x["locs"])
    print(f"\nreal-syntax groups in {len(files)} dumped files: {len(kept)} "
          f"(L0 {sum(1 for x in kept if x['level']==0)}, L1-only {sum(1 for x in kept if x['level']==1)})")
    print(f"text-scan groups wholly inside those files: {len(text_in)}")
    real_only = [x for x in kept if not any(matches(x, g) for g in text_in)]
    text_only = [g for g in text_in if not any(matches(x, g) for x in kept)]
    # A group whose copies overlap a group on the other side is a boundary
    # variant: the same code, cut at a different node. Only the rest are new.
    def overlaps(x, g):
        return all(any(a[0] == b[0] and a[1] <= b[2] and b[1] <= a[2] for b in g["locs"]) for a in x["locs"])
    new = [x for x in real_only if not any(overlaps(x, g) for g in text_in)]
    gone = [g for g in text_only if not any(overlaps(g, x) for x in kept)]
    for x in new: x["new"] = True
    for g in gone: g["gone"] = True
    print(f"real-syntax groups with no exact text-scan twin: {len(real_only)} ({len(new)} new, the rest boundary variants)")
    print(f"text-scan groups with no exact real-syntax twin: {len(text_only)} ({len(gone)} gone, the rest boundary variants)")
    return kept, real_only, text_only


if __name__ == "__main__":
    main(*sys.argv[1:5])
    if len(sys.argv) > 6:
        files = [l.strip() for l in open(sys.argv[5]) if l.strip()]
        text_groups = json.load(open(sys.argv[6]))
        for g in text_groups:
            g["locs"] = [tuple(l[0]) if isinstance(l[0], list) else tuple(l) for l in g["locs"]]
        kept, real_only, text_only = rank_dumped(sys.argv[1], sys.argv[2], files, text_groups)
        json.dump(dict(kept=kept[:60], real_only=real_only[:60], text_only=text_only[:60]),
                  open(sys.argv[7] if len(sys.argv) > 7 else "rank-dumped.json", "w"), indent=1)
