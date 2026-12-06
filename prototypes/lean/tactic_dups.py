# Find repeated tactic blocks in Lean files by text. No parser.
# A block is the indented run after a line ending in `by`, or after a `·` bullet.
# L0: whitespace-normalized text. L1: also renames local-looking names
# (h*, single letters with subscripts/primes), keeping lemma names.
# Score mirrors thicket: tokens^1.5 * (copies-1)^k, k=0.9 at L0, 0.6 at L1.
import json, re, sys, collections
TOK = re.compile(r"[A-Za-z_Ͱ-Ͽᴀ-ᶿ][\w.'₀-ₜͰ-Ͽ!?]*|\d+|\S")
LOCAL = re.compile(r"^(h[\w'₀-₉]*|this|[a-zA-ZͰ-Ͽ][₀-₉']*|[a-z]\d)$")
def indent(s): return len(s) - len(s.lstrip(' '))
def strip_comment(s): return re.sub(r'--.*$', '', s)
def blocks(lines):
    for i, raw in enumerate(lines):
        line = strip_comment(raw).rstrip()
        st = line.lstrip()
        if line.endswith(' by') or line.endswith(':= by'):
            base = indent(line); j = i + 1; body = []
            while j < len(lines) and lines[j].strip() and indent(lines[j]) > base:
                body.append(strip_comment(lines[j]).strip()); j += 1
            if body: yield i, j, body
        elif st.startswith('· '):
            base = indent(line); j = i + 1; body = [st[2:].strip()]
            while j < len(lines) and lines[j].strip() and indent(lines[j]) > base:
                body.append(strip_comment(lines[j]).strip()); j += 1
            yield i, j, body
def main(root, paths, out):
    groups = {0: collections.defaultdict(list), 1: collections.defaultdict(list)}
    for p in paths:
        lines = open(p, encoding='utf-8').read().split('\n')
        for a, b, body in blocks(lines):
            if len(body) < 2: continue
            toks = TOK.findall(' '.join(body))
            if len(toks) < 15: continue
            loc = (p[len(root)+1:], a + 1, b)
            groups[0][' '.join(toks)].append(loc)
            l1 = []; names = {}
            for t in toks:
                if LOCAL.match(t): t = names.setdefault(t, f'$%d' % len(names))
                l1.append(t)
            groups[1][' '.join(l1)].append((loc, len(toks)))
    found = []
    seen0 = set()
    for key, locs in groups[0].items():
        files = {l[0] for l in locs}
        if len(locs) >= 2:
            n = len(key.split()); found.append(dict(level=0, tokens=n, copies=len(locs), files=len(files),
                score=n**1.5 * (len(locs)-1)**0.9, text=key, locs=locs)); seen0.add(frozenset(locs))
    for key, items in groups[1].items():
        locs = [x[0] for x in items]
        if len(locs) < 2 or frozenset(locs) in seen0: continue
        n = len(key.split()); found.append(dict(level=1, tokens=n, copies=len(locs), files=len({l[0] for l in locs}),
            score=n**1.5 * (len(locs)-1)**0.6, text=key, locs=locs))
    found.sort(key=lambda f: (-f['score'], f['text']))
    json.dump(found, open(out, 'w'), indent=1)
    print('L0 groups', sum(1 for f in found if f['level']==0), 'L1-only groups', sum(1 for f in found if f['level']==1))
    print('fragments in L0 groups', sum(f['copies'] for f in found if f['level']==0))
if __name__ == '__main__':
    root = sys.argv[1]; main(root, [l.strip() for l in sys.stdin], sys.argv[2])
