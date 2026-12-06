// Parse each Lean file named on stdin and report how much of it the grammar
// failed on. Output: path \t bytes \t error_bytes \t error_nodes \t missing_nodes
#include <stdio.h>
#include <stdlib.h>
#include <string.h>
#include <tree_sitter/api.h>
const TSLanguage *tree_sitter_lean(void);

static long err_bytes, err_nodes, missing;
static void walk(TSNode n) {
  if (ts_node_is_missing(n)) { missing++; return; }
  if (ts_node_is_error(n)) {
    err_nodes++; err_bytes += ts_node_end_byte(n) - ts_node_start_byte(n); return;
  }
  if (!ts_node_has_error(n)) return;
  uint32_t c = ts_node_child_count(n);
  for (uint32_t i = 0; i < c; i++) walk(ts_node_child(n, i));
}
int main(void) {
  TSParser *p = ts_parser_new();
  if (!ts_parser_set_language(p, tree_sitter_lean())) { fprintf(stderr, "abi\n"); return 1; }
  char path[4096];
  while (fgets(path, sizeof path, stdin)) {
    path[strcspn(path, "\n")] = 0;
    FILE *f = fopen(path, "rb"); if (!f) continue;
    fseek(f, 0, SEEK_END); long len = ftell(f); fseek(f, 0, SEEK_SET);
    char *buf = malloc(len + 1); fread(buf, 1, len, f); fclose(f);
    TSTree *t = ts_parser_parse_string(p, NULL, buf, len);
    err_bytes = err_nodes = missing = 0;
    walk(ts_tree_root_node(t));
    printf("%s\t%ld\t%ld\t%ld\t%ld\n", path, len, err_bytes, err_nodes, missing);
    ts_tree_delete(t); free(buf);
  }
  return 0;
}
