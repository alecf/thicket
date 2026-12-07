"""Dump grimp's import edges for one package, for Task 1.2.

Usage:
    PYTHONPATH=<import root> python python-resolve-grimp.py <package> <out.json> [--no-type-checking]

With --no-type-checking, grimp drops imports under `if TYPE_CHECKING:`. That
checks the resolver's type-only classification as well as its targets.

Writes one record per (importer, imported, line): every direct import grimp
finds between modules of the package. External packages are left out,
because the thicket resolver drops them too (D7).

grimp is used only here, to check the hand-written resolver. The product
never runs Python.
"""

import json
import sys

import grimp

package, out = sys.argv[1], sys.argv[2]
exclude_type_checking = "--no-type-checking" in sys.argv[3:]
graph = grimp.build_graph(
    package, cache_dir=None, exclude_type_checking_imports=exclude_type_checking
)
records = []
for importer in sorted(graph.modules):
    for imported in sorted(graph.find_modules_directly_imported_by(importer)):
        for detail in graph.get_import_details(importer=importer, imported=imported):
            records.append(
                {
                    "importer": importer,
                    "imported": imported,
                    "line": detail["line_number"],
                    "text": detail["line_contents"],
                }
            )
records.sort(key=lambda r: (r["importer"], r["imported"], r["line"]))
with open(out, "w") as f:
    json.dump({"modules": sorted(graph.modules), "edges": records}, f, indent=1)
print(f"{package}: {len(graph.modules)} modules, {len(records)} import sites")
