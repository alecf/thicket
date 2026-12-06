# Import graph of a Lean project from file headers only. The header is the
# leading run of comments, blank lines, `module`, and import lines.
import re, sys, collections
sys.setrecursionlimit(100000)
IMPORT = re.compile(r'^(public\s+)?(meta\s+)?import\s+(all\s+)?([\w.]+)')
def header_imports(text):
    out = []; i = 0; n = len(text)
    while i < n:
        if text.startswith('/-', i):
            depth = 0
            while i < n:
                if text.startswith('/-', i): depth += 1; i += 2
                elif text.startswith('-/', i): depth -= 1; i += 2
                    # nested block comments
                else: i += 1
                if depth == 0: break
            continue
        j = text.find('\n', i); j = n if j < 0 else j
        line = text[i:j].strip()
        if line == '' or line.startswith('--') or line == 'module' or line.startswith('module '):
            i = j + 1; continue
        m = IMPORT.match(line)
        if not m: break
        out.append((bool(m.group(1)), bool(m.group(2)), m.group(4))); i = j + 1
    return out
def scc(nodes, adj):
    idx = {}; low = {}; st = []; on = set(); out = []; c = [0]
    def go(v):
        idx[v] = low[v] = c[0]; c[0] += 1; st.append(v); on.add(v)
        for w in sorted(adj.get(v, ())):
            if w not in idx: go(w); low[v] = min(low[v], low[w])
            elif w in on: low[v] = min(low[v], idx[w])
        if low[v] == idx[v]:
            comp = []
            while True:
                w = st.pop(); on.discard(w); comp.append(w)
                if w == v: break
            out.append(sorted(comp))
    for v in sorted(nodes):
        if v not in idx: go(v)
    return [x for x in out if len(x) > 1]
root = sys.argv[1]; files = [l.strip() for l in sys.stdin]
mod = lambda p: p[len(root)+1:-5].replace('/', '.')
mods = {mod(p) for p in files}; edges = collections.defaultdict(set)
kinds = collections.Counter(); external = 0
for p in files:
    for pub, meta, tgt in header_imports(open(p, encoding='utf-8').read()):
        kinds[('public' if pub else 'private') + (' meta' if meta else '')] += 1
        if tgt in mods: edges[mod(p)].add(tgt)
        else: external += 1
print('files', len(files), 'imports by kind', dict(sorted(kinds.items())), 'external', external)
print('internal edges', sum(len(v) for v in edges.values()), 'file-level cycles', len(scc(mods, edges)))
for depth in (2, 3, 4):
    g = lambda m: '.'.join(m.split('.')[:depth])
    adj = collections.defaultdict(set)
    for a, bs in edges.items():
        for b in bs:
            if g(a) != g(b): adj[g(a)].add(g(b))
    nodes = {g(m) for m in mods}; s = scc(nodes, adj)
    print(f'depth {depth}: {len(nodes)} modules, {len(s)} tangles, largest {sorted(len(x) for x in s)[-3:]}, modules in tangles {sum(len(x) for x in s)}')
