# Language-server architecture

The server keeps source storage, environment selection, lexical navigation, expanded analysis and calculation-log imports under separate owners. SofistikProject coordinates their lifecycle and exposes the document and navigation operations used by LSP features.

| Component | Owns |
| --- | --- |
| SourceStore | One document and generation per file identity, client URIs for open buffers, compact or full indexes, and bounded disk reads. |
| SourceResolver | Canonical include URIs and file identity; every relative include is resolved beside its owning source. |
| EnvironmentContext | Directory selections composed from sofistik-context and sofistik-schema, supported-release decisions and preprocessing definitions with their origins. |
| NavigationIndex | Raw include reachability, caller-specific lexical contexts, declaration bindings and navigation caches. |
| AnalysisService | Replaceable jobs, the persistent worker, accepted analysis results, expanded dependency tracking and diagnostic contributions. |
| AnalysisSnapshot | The entry generation, environment identity, encoding, definition input and each source actually read during analysis. |
| SourceWatches | Dynamic LSP workspace watches and shared dependency registrations, released after the last analysis stops using them. |
| CalculationDiagnostics | Existing calculation-log findings and their source/version validation. |
| lexer and structure | CADINP scanner state, logical records and the document hierarchy used by symbol projection. |

## Raw and expanded views

Raw navigation stays available while analysis is pending. It indexes the user's source without executing preprocessing, retains caller scope for included fragments and selects each fragment's own schema environment. Completion, hover, signatures, semantic tokens and source navigation use this view.

The analysis worker expands preprocessor input in source order, tracks uncertainty and source provenance, then passes that expansion through the same lexical scanner to the lint engine. Its source map remains inside the worker; only the expansion, diagnostics, dependencies and metrics cross the worker boundary. Diagnostic pulls and preprocessor previews join the same scheduled analysis.

Memory block names in `#DEFINE name` contain up to 40 characters without spaces or `$`; a leading `#` or digit is part of the literal name, as in the shipped `#hs_results` and `10steps` examples. `#INCLUDE` and `#UNDEF` match the complete name case-insensitively, so `results` and `#results` remain distinct. Raw navigation retains the leading `#` in names and selection ranges without treating a block reference as a CADINP variable. Variables inside the inserted body keep their ordinary program scope. Scalar parameters in `#DEFINE name=value` retain the separate letter-first naming rule from CADINP section 1.9.1; block definitions follow section 1.9.2.

SPS 2026 parse-only output establishes that scalar values capture existing substitutions at assignment time, including a redefinition referring to its preceding value. Forward references therefore report the missing parameter at the scalar definition. Block bodies remain deferred until insertion, including scalar definitions within them. Legacy `name=value` syntax between programs uses the same assignment path; a value containing `=` inside a program remains CADINP input. `PROJECT` and the documented German spelling `PROJEKT` are synchronized aliases whose assignments remove outer filename quotes. Only reserved directive words introduce SPS processing; a row beginning with `#A` or `#ymax/2` remains table data.

Root-command arguments remain opaque to CADINP expressions and language features. `SYS`, `+SYS`, `-SYS` and `*SYS` pass the entire remaining physical line to the shell, so `$`, `!`, `//`, `;`, `$$`, `#` and unmatched quotes remain shell text rather than comments, records, continuations or variables. `APPLY` filenames retain ordinary quoted values, comments, semicolon separators and `$$` continuations. Both commands preserve `$(...)` substitution and macro navigation; the server never executes either command or loads an `APPLY` source. Shell text cannot provide a `noqa` comment.

Legacy `$BLOCK BEG1` / `$BLOCK END1` definitions capture their original source without executing it; `$BLOCK SET1` inserts the current definition at each use, including in later programs. Numeric block identifiers occupy a separate namespace from named `#DEFINE` parameters, and redefining a block replaces its body. Insertions share modern include depth, work and expansion limits, retain the original body locations and select the outermost executing block invocation for findings. Numbered CADINP variables keep their ordinary local program scope; repeated block initialization establishes them separately in each program.

Table headers may mix bare item names with `ITEM=value` defaults. Every declared item occupies a column, including those with defaults. The scanner shares that column order with navigation features; the lint engine applies defaults to omitted or `-` fields independently for each executing row. Headers do not execute domain checks or establish command contexts.

Tree-sitter remains responsible for editor parsing, highlighting, folds and basic tags in language-sofistik. The server has no native-parser or WebAssembly runtime dependency. Both engines test the same cadinp-structure.json corpus distributed by sofistik-schema; fresh, compact and incremental server indexes and fresh/incremental Tree-sitter parses must agree on program and explicit-command selections.

## Analysis generations

A job captures an immutable entry snapshot before it is queued, then captures known source generations when its worker begins. Include reads use that captured open-buffer generation or the SourceStore's bounded disk decoder. The accepted result contains uri, version, snapshot, sources, expansion, diagnostics, dependencies and metrics; scheduler promises, timers and cancellation state remain with the job.

A result is current only while its entry text, version, complete environment identity, encoding, definition epoch and observed source generations agree with the project. Cancelling a client pull does not cancel the shared analysis. A superseded job is discarded, and later work converges on the latest source generation.

## Diagnostic publication

Source changes schedule analysis after 100 ms of quiet; opening and saving start it immediately. Invalidating an analysis removes its internal result and contributions without publishing a temporary empty report. The client retains its previous diagnostics and moves their markers with edits until a complete current report replaces them. Old source positions are never republished under a newer document version.

Publication readiness is checked per source URI, including pending callers of shared includes. A completed caller can publish its own findings while an include shared with another pending caller waits for the complete aggregate. Publication proceeds independently of file-watch registration replies. Pull reports use the same readiness check for the requested source and related documents. Removed include targets remain in the report history so their findings are retracted when the replacement analysis is accepted. Closing a source or ending an analysis without a result also releases pending publication.

Imported calculation findings are invalidated in the project as soon as the source changes. Their removal is presented with the next complete diagnostic report; a pending static analysis does not restore the imported findings.

## Invalidation

Navigation caches record candidate file dependencies even when an include is missing. An in-progress traversal validates both the documents it read and the generations of the missing candidates it observed before caching the graph. Editing, opening, closing or discovering a source invalidates the caller views that reach it. Schema changes invalidate affected source directories. Aggregate declaration views are invalidated whenever their constituent generations can change.

Expanded dependencies are tracked separately because macros, conditional branches and repeated block invocations can change the files actually read. An adjacent definition edit invalidates its directory's analyses even if it changes only preprocessing parameters or NOQA. Imported calculation findings are cleared when their source generation or selected environment changes.
