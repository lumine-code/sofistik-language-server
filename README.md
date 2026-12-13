# sofistik-language-server

Provides SOFiSTiK CADINP language services over LSP.

> **NOTE**: This package is not an official SOFiSTiK product and is not affiliated with or endorsed by SOFiSTiK AG.

## Features

- **Context finder**: indexes logical records in JavaScript without Tree-sitter, WebAssembly or native modules.
- **Language information**: preserves schema order in completion, shows record keys, compact parameter positions and declaration previews on hover, and provides ordered record signatures.
- **Navigation**: shows document symbols as programs containing commands and declarations, and finds workspace symbols, variable and macro definitions, references and static include targets.
- **Indexing progress**: reports background workspace indexing and file counts through standard LSP work-done progress while open-buffer language features remain available.
- **Diagnostics**: reports unsupported releases, preprocessor problems, variable uses without known declarations and verified module context checks.
- **Preprocessor preview**: returns the same expanded CADINP source analyzed by the linter.
- **Enum highlighting**: supplements the editor grammar with context-specific enum member tokens.
- **Calculation logs**: imports existing error-position logs on request without running SOFiSTiK.
- **Offline operation**: runs without an installed SOFiSTiK release or network access.

## Installation

Install the library from an immutable Git commit:

```sh
npm install github:lumine-code/sofistik-language-server#<commit-sha>
```

The server is distributed through Git pins and is not published to the npm registry. The ide-sofistik adapter includes and launches it using the editor's Node runtime.

## Usage

```sh
sofistik-language-server --stdio
```

One process indexes and watches the files directly in its CADINP project directory. The server uses the first folder in `initialize.workspaceFolders`, falling back to its working directory when the client supplies no folder. Each saved source uses the `sofistik.def` beside it. `SOF_VERSION = 2027` selects the release for files in that directory. Without a sibling declaration, the newest release installed under `C:\Program Files\SOFiSTiK` applies, then the newest schema included in sofistik-schema. File headers do not select a release, language or edition. Untitled documents use the installed or bundled fallback without reading a definition.

`SOF_LANGUAGE = EN` or `DE` and `SOF_EDITION = professional` or `educational` in the same definition select the language and edition; the defaults are English and professional. These are integration declarations used by the Lumine packages, not a claim that SOFiSTiK itself interprets these fields. Every consumer uses the lightweight resolver from sofistik-context directly; no environment service or installation-path setting is required.

Included files use their own directory's release, language and edition while retaining the caller's lexical module and variable scope for fragment navigation. A changed or deleted definition refreshes only documents in its directory and clears their imported calculation diagnostics; installation changes are checked on subsequent requests and saves.

The server consumes the `sofistik` workspace configuration section: `textCase` is `upper` or `lower`, and `encoding` defaults to `utf-8` for closed files. Open documents always use the client's text. Unsupported declared releases are reported rather than silently substituted.

File includes resolve relative to the source containing the directive, including nested includes. The server loads and watches explicit dependencies outside the project directory individually. Navigation and preprocessing use the same canonical URI and prefer a buffer open in the session to its disk copy.

Closed inputs and include fragments retain a compact navigation index; full token indexes are kept only for open documents. Inputs larger than 32 MiB are excluded from language services to prevent generated outputs from exhausting the server's memory. Skipped disk inputs are reported in the server log, and opening an oversized input shows a diagnostic. Reducing its size restores language services automatically.

Semantic tokens classify only confidently resolved, unquoted enum values as `enumMember`. Quoted values keep the editor grammar's string highlighting. Dynamic includes, CDB values and unevaluated preprocessing may leave navigation ambiguous; this finder does not execute CADINP or replace the calculation programs' validation.

Document symbols use a PROG → command hierarchy with complete structural ranges and precise name selections. Repeated explicit commands remain separate entries, while omitted-keyword rows, tables and `$$` continuations belong to the preceding command. Recognized module tails after END remain within their program, and incomplete programs end at the next header, root statement or end of the buffer. Comments, quoted text and TEXT prose do not create command entries. Commented `$PROG` headers form a scope boundary without a visible program entry. Variable and macro declarations remain available within their containing program or command; workspace symbols and definition lookup retain their declaration-based behavior.

Variable statements (`LET`, `STO`, `RCL`, `DEL`, `PRT` and `DBG` with hash-variable arguments) end an active table before the statement. The table's command symbol stops before the variable statement, and later records no longer inherit its columns or enum values until a new explicit command or table header. Variable statements within ordinary non-tabular commands remain within those commands' structural ranges. `#INCLUDE` and `#UNDEF` directives do not end a table.

Parameter hover shows the record context and positional slot on its first line, such as `ASE · GRP · VAL /2`, followed by the complete catalogue enum list when available. Values following a named parameter advance through the subsequent slots: `GRP NUMB 57 OFF SPRI` in WING resolves to `NUMB /1`, `OPTI /2` and `ETYP /3`. Comma-separated alternatives share one slot: both `BEAM` and `GLN` in `GRP NUMB 31+#grp YES BEAM,GLN` are `ETYP /3`, with separate completion, hover and enum tokens. Lists wrap naturally without truncation. Release, language and raw catalogue type codes are omitted. A uniquely resolved variable or macro reference shows its source declaration instead; modules, record names and empty space do not produce metadata-only tooltips.

`workspace/executeCommand` with `sofistik.readCalculationDiagnostics` and arguments `[{ "uri": "file:///path/model.dat" }]` reads the corresponding `.error_positions` JSONL. Static and imported diagnostics are published together; editing the source clears the imported findings. Log import never starts a calculation.

`workspace/executeCommand` with `sofistik.expandPreprocessor` and arguments `[{ "uri": "file:///path/model.dat" }]` returns `{ uri, version, text, complete, uncertainties }` for an open document, including untitled buffers. It waits for and reuses the current analysis, with adjacent `sofistik.def` declarations and open include buffers taking precedence over disk copies. `text` is the expanded source; `complete` is false when unresolved input, unsupported directives or limits leave the expansion uncertain, and `uncertainties` lists their kinds and expanded offsets. A source change during the request returns `ContentModified` rather than outdated text. No calculation programs or runtime CADINP expressions are executed.

## Linting

The server schedules analysis 100 ms after the latest source change; opening or saving a document starts analysis immediately. One persistent worker expands CADINP preprocessor directives in memory, then checks the resulting programs in source order. While analysis is pending, the client keeps its last diagnostic report rather than receiving an empty intermediate report. New reports replace it only when the affected document and its contributing include analyses are ready. Diagnostic pulls wait for the same scheduled work; completion and navigation remain available while it runs. Open include buffers override disk copies and use their open callers' preprocessing contexts. Standalone include findings become available again when the last caller closes or stops including that source. Changes to included sources and adjacent definitions invalidate dependent results, and outdated worker results are discarded.

The preprocessor supports case-insensitive `#DEFINE` substitutions, nested parameter names, blocks, repeated `#INCLUDE`, `#UNDEF`, SPS string-based `#IF` branches and legacy numeric `$BLOCK BEG` / `END` / `SET` definitions. Scalar assignments capture existing substitutions when declared; block bodies execute when included. Legacy `name=value` assignments are recognized between programs, and `PROJECT` and `PROJEKT` name the same current project. Lines beginning with CADINP variables remain ordinary table data. The server never executes `SYS`, `APPLY` or calculation programs. Unresolved input and runtime-generated sources reduce certainty instead of producing invented variable or context errors. Source and expansion limits bound memory and work.

Variable checks distinguish ordered local `LET` declarations, persistent `STO` exports, `DEL`, external `RCL`, built-in names, arrays and conditional control flow. They report missing declarations in the analyzed input, rather than asserting that an existing CDB lacks a variable. Runtime CADINP expressions are not evaluated. Local variables reset at a new `PROG`; intermediate `END` input blocks reset command contexts such as the active load case while retaining local variables. Module caches include incoming persistent symbols, the selected schema and rule version. Compact lexical records are reused when the expanded program is unchanged or only one program body changes.

Native `IF` and `LOOP` checks use the expanded caller context to detect orphan controls, incorrect nesting, missing conditions and unclosed blocks. Intermediate `END` records preserve control scope; the next `PROG` or end of input is a confirmed boundary. Bare `LOOP` retains its documented default iteration limit. Unsupported releases, unknown modules and unresolved input do not produce invented structural errors.

G310 reports repeated decimal points in numeric atoms such as `1.00.0` or `1..2`, including atoms inside arithmetic and values produced by macros. Native parameter prefixes distinguish numeric input from names, paths and text. Operators and valid generation/repetition markers are preserved; quoted strings, unit contents and general exponent validation remain outside this narrow check. Numeric findings use the same precise source mapping and `noqa` selectors as other static rules.

G311 checks inline generators after preprocessing: exactly one primary generator `(start end increment)` must occur in each logical record; secondary generators use `(start increment)`. Both `LC (1 11 1) TITL (101 111)` and `LC (1 11) TITL (101 111 1)` are valid; `LC (1 11 1) TITL (101 111 1)` and `LC (1 11)` are not. Separate item markers retain the next positional generator, so `BEAM - (101 120 1) (102 1) NCS 1 KR posy` is valid. G312 reports a recognized inline generator with at least two arguments that lacks its closing `)`, such as `LC (1 11) TITL (101 111`. These checks inspect syntax without evaluating argument expressions and retain precise source ranges and the usual `noqa` suppression scope.

G313 reports a trailing comma in a value list, such as `AREA QGRP 51, TYPE DTXY` or `LET#a 1,`. A list may continue across `$$` lines. The finding selects the comma, while subsequent named parameters and enum values retain their language services even when the preceding list is malformed.

Findings point to the offending variable, literal value or record in the original source, including included files. Substituted text points to its complete `$(...)` use and links the definitions used during expansion; composite tokens include the adjacent copied source text. Reusable blocks point to the failing invocation and link the exact body location, so separate calls retain their own context. Program headers remain independent suppression anchors without adding boilerplate related links to each finding. Inactive preprocessor branches produce no module findings. Existing calculation-log imports retain their original calculation codes and are independent of the static linter.

Static diagnostic codes use a short module prefix and three digits, such as G101, AQ001 and SL001. G identifies general checks. Add NOQA = G101,SL001 to the adjacent sofistik.def to suppress selected codes, or NOQA = ALL for all static findings. Source comments ! noqa: G101 and $ noqa: G101 apply at the original offending line; a pragma on a program header applies to its variable and module checks, and one on an invocation applies to that expansion. Preprocessing failures use the offending line, invocation or project selector. A module selector such as SL selects all its rules; AQ and AQB remain distinct. Quoted text is not a pragma.

```text
SOF_VERSION = 2027
NOQA = SL001
```

```text
+PROG ASE
GRP NO #imported VAL FULL ! noqa: G101
END
```

The release-specific ERR catalogue covers 124 rule families with native EN/DE bindings, including the SLAB load case check introduced in 2027. The runtime compiles only the selected release and module into command buckets; each rule's supported releases are explicit. See [the complete rule and prefix catalogue](docs/lint-rules.md) and [the source audit](docs/err-rule-audit.json).

See [the internal architecture](docs/architecture.md) for component ownership, analysis snapshots and the shared structural corpus.

## Contributing

Got ideas to make this package better, found a bug, or want to help add new features? Just drop your thoughts on GitHub. Any feedback is welcome!
