/-
Elaborate one Lean file and print, as one JSON object:

- `nodes`: the syntax tree in preorder. A node is `["n", kind, start, end, children]`,
  an atom `["a", text, start, end]`, an identifier `["i", name, start, end]`,
  and a missing node `["m"]`. Positions are UTF-8 byte offsets.
- `idents`: what the elaborator resolved each identifier to, by byte range.
  `local` is a free variable: a hypothesis, binder or `let`. `global` is a constant.
- `headerMs` and `elabMs`: wall time to load the imports and to elaborate the body.
  Timing goes to the measurement only. A thicket report would never print it.
- `errors`: the count of error messages.

Run under the project's environment, so that LEAN_PATH finds the imports:

  lake env lean --run Dump.lean Mathlib/Foo/Bar.lean
-/
import Lean
open Lean Elab

def esc (s : String) : String := Json.compress (Json.str s)

partial def dumpStx (out : IO.FS.Stream) : Syntax → IO Unit
  | .missing => out.putStr "[\"m\"],"
  | .node _ kind args => do
    let s := (Syntax.node .none kind args).getPos?.map (·.byteIdx) |>.getD 0
    let e := (Syntax.node .none kind args).getTailPos?.map (·.byteIdx) |>.getD s
    out.putStr s!"[\"n\",{esc kind.toString},{s},{e},{args.size}],"
    for a in args do dumpStx out a
  | stx@(.atom _ val) => do
    let s := stx.getPos?.map (·.byteIdx) |>.getD 0
    let e := stx.getTailPos?.map (·.byteIdx) |>.getD s
    out.putStr s!"[\"a\",{esc val},{s},{e}],"
  | stx@(.ident _ _ val _) => do
    let s := stx.getPos?.map (·.byteIdx) |>.getD 0
    let e := stx.getTailPos?.map (·.byteIdx) |>.getD s
    out.putStr s!"[\"i\",{esc val.toString},{s},{e}],"

def moduleNameOf (path : System.FilePath) : Name :=
  let parts := (path.withExtension "").components
  parts.foldl (fun n p => Name.mkStr n p) .anonymous

unsafe def main (args : List String) : IO UInt32 := do
  let [path] := args | IO.eprintln "usage: Dump <file.lean>"; return 2
  let input ← IO.FS.readFile path
  let inputCtx := Parser.mkInputContext input path
  let t0 ← IO.monoNanosNow
  let (header, parserState, messages) ← Parser.parseHeader inputCtx
  enableInitializersExecution
  let (env, messages) ← processHeader header {} messages inputCtx
    (mainModule := moduleNameOf path)
  let t1 ← IO.monoNanosNow
  let opts := Elab.async.set {} false
  let cmdState := Command.mkState env messages opts
  let s ← IO.processCommands inputCtx parserState cmdState
  let t2 ← IO.monoNanosNow
  let out ← IO.getStdout
  let errors := s.commandState.messages.toList.filter (·.severity == .error) |>.length
  out.putStr s!"\{\"file\":{esc path},\"headerMs\":{(t1 - t0) / 1000000},\"elabMs\":{(t2 - t1) / 1000000},\"errors\":{errors},\"nodes\":["
  dumpStx out header
  for c in s.commands do dumpStx out c
  out.putStr "[\"end\"]],\"idents\":["
  for tree in s.commandState.infoState.trees do
    tree.visitM' (postNode := fun _ info _ => do
      if let .ofTermInfo ti := info then
        if ti.stx.isIdent then
          if let (some a, some b) := (ti.stx.getPos?, ti.stx.getTailPos?) then
            let verdict := match ti.expr.consumeMData with
              | .fvar _ => some "\"local\""
              | .const n _ => some s!"\"global:{(esc n.toString).drop 1}"
              | _ => none
            if let some v := verdict then
              out.putStr s!"[{a.byteIdx},{b.byteIdx},{v}],")
  out.putStr "[0,0,\"end\"]]}\n"
  return 0
