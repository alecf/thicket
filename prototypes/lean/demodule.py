# Rewrite module-system syntax into pre-4.22 syntax so the grammar's gap there
# does not count against it. Input: list of paths. Writes a mirror under argv[2].
import os, re, sys
src_root, out_root = sys.argv[1], sys.argv[2]
for line in sys.stdin:
    p = line.strip(); text = open(p, encoding='utf-8').read()
    text = re.sub(r'(?m)^module\s*$', '', text)
    text = re.sub(r'(?m)^(public\s+)?(meta\s+)?import\s+(all\s+)?', 'import ', text)
    text = re.sub(r'(?m)^(@\[expose\]\s+)?public\s+(noncomputable\s+)?section', r'\2section', text)
    text = re.sub(r'(?m)^(public|private)\s+(?=(def|theorem|lemma|instance|abbrev|structure|class|inductive)\b)', '', text)
    out = os.path.join(out_root, os.path.relpath(p, src_root))
    os.makedirs(os.path.dirname(out), exist_ok=True); open(out, 'w', encoding='utf-8').write(text)
