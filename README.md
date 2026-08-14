# FinalWhistle Match Analyser — Hardened

A hardened build of [BillyMcSkintos/FW_Match_Analyser](https://github.com/BillyMcSkintos/FW_Match_Analyser) (MIT). One-time snapshot, version `0.6.0-local` — shared so the refinements can be inspected and reused. Not a maintained fork.

Same feature set as upstream 0.2.6 — opportunity list with the 0–90′ match timeline, pitch chain visualization with click-to-pin and paired starting/counter paths, Statistics, Phases, Squad, and color-coded Narrative/Telemetry — plus local JPG export (full 1920×1080 workspace, whole-match overview, or compact pinned possession) with no extra permission.

## What "hardened" means

The trust model is deliberately stricter than upstream:

| Surface | Upstream 0.2.6 | This build |
|---|---|---|
| Permissions | `activeTab`, `scripting`, `storage`, `tabs` + `https://*.finalwhistle.org/*` host access | `activeTab`, `scripting`, `storage` only — no host permissions, no `tabs` |
| Which tab is read | Most recently accessed FinalWhistle tab | Only the exact tab whose toolbar icon you clicked, bound by nonce + URL |
| Page interaction | Synthesizes fast-forward/Telemetry clicks | Fully read-only — never clicks, focuses, or mutates the page |
| Scrape data | Persistent `chrome.storage.local` | `chrome.storage.session` only, per-viewer, 30-minute TTL, cleared on viewer close |
| Network | Not restricted by CSP | CSP `connect-src 'none'` — outbound connections denied |
| Inputs | Unbounded | Character/line/token/opportunity/phase budgets; malformed input fails loudly |
| Registries | Plain `{}` objects keyed by player names | `Map`/null-prototype registries (hostile names like `__proto__` are safe) |
| Escaping | Escape-then-decorate | Cursor-based colorization; every page-derived token escaped and length-bounded |
| Messaging | Untyped messages | Versioned schemas validated on both ends; unknown shapes rejected |
| Keyboard | Mouse only | Rows, tabs, filter pills, and timeline markers are keyboard-operable with ARIA state |

Parser semantics match upstream 0.2.6 (trailing terminal-event merge, shot/penalty-taker identity, keeper `FUMBLED` outcome, injury `LIGHT`/`SEVERE`/`UNKNOWN` with half-time persistence, per-step attacking/defending attribution, stream-match-confidence warnings), reimplemented on top of the bounded parser. Analysis formulas were not otherwise changed.

## Install (unpacked)

1. Open `chrome://extensions` and enable **Developer mode**.
2. **Load unpacked** → select this folder.
3. Open a completed report at `https://www.finalwhistle.org/en/match/{UUID}`, reveal Telemetry/Statistics once, then click the extension icon.

## Verify

No dependencies, no build step:

```sh
npm run verify
```

Runs `node --check` on every file, 45 parser/security/presentation tests, and a static audit (permissions, CSP, sink scan, PNG structure).

## License

MIT, per the upstream project — see [LICENSE](LICENSE). Upstream authorship: Billy McSkintos. Hardening and additional tests by the snapshot author.
