# Building Cinderdeck

Cinderdeck opens its bundled agent interface. The project picker groups conversations by folder. Native Cinderdeck owns the Dock identity, menu bar, capture permissions, History shortcut, and Sparkle updates. The embedded desktop process handles projects, agent providers, threads, terminals, and previews.

The native host starts the bundled Electron executable with a dedicated `T3Runtime` compatibility directory and Chromium profile. This keeps the previous AgentRuntime store available to earlier builds. The host sends window and shutdown commands through an inherited pipe. Closing the pipe also shuts down the child.

## Build and assemble

Clone the Cinderdeck repository normally. The maintained agent runtime source is included as tracked files under `agent-runtime/`, with full history and licenses. Use Xcode 26.2 or later and Rust/Cargo. The builder installs frozen dependencies and bootstraps the supported Node toolchain inside the clone when needed. It does not fetch a different harness revision.

```bash
./scripts/build-unified.sh \
  --output-dir /absolute/path/to/a/delivery-directory \
  --configuration Debug --arch arm64
```

The command runs the runtime's existing desktop artifact builder with `CINDERDECK_NATIVE_SHELL_BUILD=1`, targeting an unpacked macOS app. Node's directory and the runtime's `node_modules/.bin` lead that build's `PATH`. It builds native Cinderdeck at the same time, with the documented Xcode performance-inliner workaround and without an index store, then copies both products into a fresh staging directory and verifies the executable and bundle identifiers before signing.

Debug builds keep the three most recently used runtime builds in `.build/runtime-cache`. A build is reused only when everything that shapes it is unchanged: the runtime checkout's Git-visible files and ignored `.env` files, the Node, Rust and Swift toolchains, the architecture, the `DECKHAND_`, `VITE_`, `EXPO_PUBLIC_`, `CSC_`, `APPLE_`, `APP_VERSION` and `NODE_OPTIONS` environment, the build scripts, and the commit and dirty state embedded for About. A native-only change therefore skips the runtime build. A new commit rebuilds the runtime once. Release builds always rebuild it. Pass `--no-runtime-cache` or set `CINDERDECK_RUNTIME_CACHE=0` to force a rebuild.

To assemble already-built products for manual validation, supply either or both prebuilt apps:

```bash
./scripts/build-unified.sh \
  --output-dir /absolute/path/to/a/fresh-delivery-directory \
  --configuration Debug --arch arm64 \
  --native-app '/absolute/path/to/Cinderdeck Debug.app' \
  --runtime-app /absolute/path/to/Cinderdeck.app
```

The inputs are copied; they are not modified. Missing prebuilt products are built normally. `--arch` accepts `arm64`, `x64`, or `universal`, and supplied products must contain the requested architecture. `--dry-run` validates inputs and prints the plan without building, copying, or signing. Existing output apps are refused. A failed build retains its staging directory and logs for inspection.

This command does not install, launch, replace a live app, reset permissions, create a certificate, or publish an update. It produces one app for manual validation. `build_and_run.sh` and `install-local.sh` use this same packager by default. `--runtime-source` is an optional maintainer override, never a prerequisite for a clone.

## Signing

Debug defaults to ad-hoc signing for disposable manual output. Such builds do not establish a persistent permission identity. To preserve a local certificate identity, explicitly provide an existing identity through `--signing-identity` or `CINDERDECK_SIGNING_IDENTITY`. Release requires an exact existing certificate name or SHA-1 fingerprint; it refuses ad-hoc signing and does not create a missing certificate.

```bash
./scripts/build-unified.sh \
  --output-dir /absolute/path/to/a/fresh-release-directory \
  --configuration Release --arch arm64 \
  --signing-identity 'Your Existing Code Signing Identity'
```

`CINDERDECK_SIGNING_KEYCHAIN` selects an existing keychain; it defaults to the login keychain. The packager signs nested Mach-O code and bundles inside-out, first the runtime, then native helpers including Sparkle, then the outer app. It preserves existing helper entitlements, permits Electron's executable memory, and resolves the native entitlement bundle-ID variables for the selected configuration. Local/ad-hoc identities require library-validation exceptions for the internal Electron runtime and native Sparkle loading. Apple-issued signatures retain the declared entitlements without adding that local exception.

The completed bundle and its runtime receive strict recursive signature checks. Release also requires a certificate-based designated requirement. Local signing uses `--timestamp=none`. Distribution sets `CINDERDECK_SIGNING_TIMESTAMP=--timestamp` for Developer ID signatures, including nested runtime code. This command does not notarize, assess Gatekeeper acceptance, generate a signed Sparkle feed, or validate a public release. Follow the release/signing procedures separately before distribution.

## Runtime source integration

The runtime incorporates the complete source delta through `12b9845d1c5aec2bfede36b313adfc5098a2fb93`. The merge preserves Cinderdeck’s native host lifecycle, app identity, capture History, local renderer authentication and whole-app updates. Provider recordings, native registrations, auth discriminators and persisted keys remain compatible. Vendor reference repositories, hosted workflows, marketing, deployment infrastructure and standalone installers are outside the bundled product. Source provenance is recorded in `agent-runtime/upstream-integration.json`; it is not a patch policy or a claim of live provider/device validation.

Selected fixes beyond that baseline cover Bitbucket Cloud SSH remotes, Git-compatible UTF-8 ignore wildcards, and bounded local reflog probes for checkpoint authorship. The integration ledger records the exact ported commits and the remaining pending upstream commits; the full-source baseline has not advanced.

Additional selected fixes restrict forge credentials to their intended hosts, validate canonical preview targets and dependencies, reject path-bearing secret names, hash replay markers, enforce authorization on retried agent launches, and preserve indexed files when checkpoint capture cannot read them. New temporary worktree branches use `cinderdeck/`; existing branch names remain recognized. Checkpoint object stores include the destination pack directory required by Git batch-fsync publication.

Build with the pinned Node 26.13.1 and pnpm 12.14.0 toolchain using the whole-app builder above. Run package typechecks and focused runtime checks locally.

The November 23 selected fixes keep terminal palette queries out of replayed history, reject malformed shortcut separators, drop unreadable optional RPC fields before JSON encoding, suppress automatic Git maintenance in runtime subprocesses, preserve Unicode when Claude summaries are truncated, and open composer file links containing punctuation. The ledger retains the unchanged full-source baseline and exact pending inventory.

The November 26 selected fixes preserve whole Unicode characters after terminal escapes, escape literal punctuation when converting SSH clone URLs, ignore inherited object properties in shortcut conditions, report always-active shortcut conflicts, recognize mixed-case shell wrappers in command display, and derive plan titles from headings outside code. Project-file helper symbols and the script hook use Cinderdeck names; the existing configuration filename and schema URL remain compatible. The branding check also rejects application display names split across lines and the retired project-file symbol names. These are selected ports; the full-source baseline remains unchanged.

The November 29 selected fixes preserve command output after interrupted or cancelled terminal escapes, recognize plan headings after a leading byte-order mark, keep whole Unicode characters in truncated local traces, and preserve significant whitespace in review-comment and file-mention paths across desktop and companion serialization. Branding validation rejects upstream display names with channel suffixes as well as the base name. The ledger records the exact ports and pending inventory; the full-source baseline remains unchanged.

The December 2 selected fixes preserve exact filenames in directory listings, search results and ignored-file metadata across the desktop/companion wire; infer HTTP for canonical wildcard preview addresses; reject lone commas in lenient JSON; and preserve Codex citation, follow-up and artifact offsets after a leading byte-order mark. HTML product titles and headings now receive the same strict branding checks as other display names. Ordinary helper symbols for MCP presentation, provider adapters, themes, file icons and test homes use Cinderdeck names; their protocol strings, environment names, theme IDs and stored paths remain unchanged. The branding guard also rejects upstream uppercase helper declarations and obsolete help fragments. Connection diagnostics link to the existing Cinderdeck guide headings at their actual repository path. These are selected ports with the full-source baseline unchanged; the ledger records exact incorporated and pending revisions.

The December 5 selected fixes keep imported conversation summaries contiguous after truncating a newer turn, preserve empty CRLF lines when indenting composer code, and reject option-like hostnames in userless SCP remotes. The SSH fix preserves the existing path grammar. Branding validation now rejects wrapped uppercase helper declarations and TypeScript type, interface and enum declarations. The ledger records the exact selected ports and pending inventory; the full-source baseline remains unchanged.

## Icon verification

The runtime's three Icon Composer documents use the native Cinderdeck artwork in `assets/cinderdeck-icon.png`. Repository validation rejects different source artwork, additional hidden graphic files, and document layers that do not reference that artwork. The icon exporter checks all 42 generated assets, including macOS renditions and the canonical production copies.

Use an installed Icon Composer that supports design generation 26. If it is outside the standard application folders, set `ICON_COMPOSER_TOOL` to its `Contents/Executables/ictool` path before running `pnpm icons:check`. This does not change the selected Xcode installation or launch an app.
