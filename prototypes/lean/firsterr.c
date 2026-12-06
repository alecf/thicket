// For each file on stdin, print the source line where the first ERROR or MISSING node starts.
#include <stdio.h>
#include <stdlib.h>
#include <string.h>
#include <tree_sitter/api.h>
const TSLanguage *tree_sitter_lean(void);
static long best;
static void walk(TSNode n) {
  if (ts_node_is_missing(n) || ts_node_is_error(n)) {
    long s = ts_node_start_byte(n); if (best < 0 || s < best) best = s; return; }
  if (!ts_node_has_error(n)) return;
  for (uint32_t i = 0; i < ts_node_child_count(n); i++) walk(ts_node_child(n, i));
}
int main(void) {
  TSParser *p = ts_parser_new(); ts_parser_set_language(p, tree_sitter_lean());
  char path[4096];
  while (fgets(path, sizeof path, stdin)) {
    path[strcspn(path, "\n")] = 0;
    FILE *f = fopen(path, "rb"); if (!f) continue;
    fseek(f, 0, SEEK_END); long len = ftell(f); fseek(f, 0, SEEK_SET);
    char *buf = malloc(len + 1); if (fread(buf, 1, len, f) != (size_t)len) return 1; buf[len] = 0; fclose(f);
    TSTree *t = ts_parser_parse_string(p, NULL, buf, len);
    best = -1; walk(ts_tree_root_node(t));
    if (best >= 0) { long a = best; while (a > 0 && buf[a-1] != '\n') a--;
      long b = best; while (b < len && buf[b] != '\n') b++;
      printf("%s\t%.*s\n", path, (int)(b - a), buf + a); }
    ts_tree_delete(t); free(buf);
  }
}
