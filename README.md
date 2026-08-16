# FinalWhistle Match Analyser — Hardened

This is an immutable hardened-source snapshot of [BillyMcSkintos/FW_Match_Analyser](https://github.com/BillyMcSkintos/FW_Match_Analyser), published under Billy McSkintos's MIT license. Branch `hardened-0.8.0` carries display version `0.8.0-local` and supersedes—but does not rewrite—the earlier `hardened-0.6.0` snapshot.

The snapshot brings the safe Chrome functionality from upstream `main` at `4773c29` onto the stricter hardened base: the Analysis layer, observed kickoff tactics, compact diagnostics, extra-time phases through 120′, offside traps, rebound/woodwork shot chains, newer narrative wording, recovery-path rendering, and bounded local JPG export.

Not included in this snapshot:

- Upstream's broader `tabs`, host-permission, persistent-storage, and automatic page-control model.
- The current upstream player-statistics tables, which need a separate metric/attribution review.
- Firefox compatibility. This branch is the verified Chrome line; Firefox work is intentionally isolated from it.
- Any private operating material, match capture, account data, or deployment history.

## Hardened boundary

| Surface | Hardened behavior |
|---|---|
| Permissions | `activeTab`, `scripting`, and `storage` only; no host permissions and no `tabs` permission |
| Tab selection | Only the exact tab whose toolbar action the user clicked, bound to a nonce and canonical URL |
| Page behavior | Read-only extraction; no synthesized click, focus, form action, or DOM mutation |
| Storage | `chrome.storage.session` only, per viewer, with 30-minute expiry and viewer-close cleanup |
| Network | CSP `connect-src 'none'`; no outbound runtime request, remote script, or telemetry |
| Inputs | Exact versioned schemas plus character, line, token, opportunity, phase, and message budgets |
| Dynamic keys | `Map` or null-prototype registries, including hostile names such as `__proto__` |
| Rendering | Page-derived text escaped and bounded; diagnostics omit the full narrative; JPGs are reconstructed locally without capture/download permissions |

## Install for local review

This repository is source, not a signed Chrome Web Store package.

1. Open `chrome://extensions` and enable **Developer mode**.
2. Choose **Load unpacked** and select this checked-out branch folder.
3. Open a completed report at the exact route `https://www.finalwhistle.org/en/match/{UUID}`.
4. Finish playback, show Telemetry, and click the extension toolbar action on that report tab.

Statistics are supplementary in this release: if the source panel is unavailable, the analyser warns but can still process a valid Narrative/Telemetry pair.

## Verify

No dependencies or build step are required:

```sh
npm run verify
```

The snapshot passes JavaScript syntax checks, **119 tests**, and an **18-file static security audit** with zero runtime network, dynamic-execution, or persistent-storage sinks. Fixtures are synthetic/anonymized and contain no real player or club identities.

## License

MIT; see [LICENSE](LICENSE). Upstream authorship: Billy McSkintos. Hardening, adapted regressions, and presentation additions are provided under the same license.
