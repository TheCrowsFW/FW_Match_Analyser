# FinalWhistle Match Analyser — Hardened

This is an immutable hardened-source snapshot of [BillyMcSkintos/FW_Match_Analyser](https://github.com/BillyMcSkintos/FW_Match_Analyser), published under Billy McSkintos's MIT license. Branch `hardened-0.8.1` carries display version `0.8.1-local` and supersedes—but does not rewrite—the earlier `hardened-0.8.0` snapshot.

The snapshot completes Firefox compatibility on the hardened Chrome base from `hardened-0.8.0`: one source tree now runs in both Chrome and Firefox. It adds dual MV3 background declarations (Chrome service worker, Firefox ordered background scripts), a native `browser`/`chrome` API boundary, protocol-neutral exact-viewer sender validation covering `chrome-extension:` and `moz-extension:`, and fail-closed trusted-only session-storage setup for both documented `setAccessLevel` call shapes. The analysis layer, parser, formulas, and permissions are unchanged from `hardened-0.8.0`.

Not included in this snapshot:

- Upstream's broader `tabs`, host-permission, persistent-storage, and automatic page-control model.
- The current upstream player-statistics tables, which need a separate metric/attribution review.
- A signed/AMO Firefox release. Firefox support here is source for temporary developer loading only.
- Any private operating material, match capture, account data, or deployment history.

## Hardened boundary

| Surface | Hardened behavior |
|---|---|
| Permissions | `activeTab`, `scripting`, and `storage` only; no host permissions and no `tabs` permission |
| Tab selection | Only the exact tab whose toolbar action the user clicked, bound to a nonce and canonical URL |
| Page behavior | Read-only extraction; no synthesized click, focus, form action, or DOM mutation |
| Storage | Native `storage.session` only, per viewer, with 30-minute expiry and viewer-close cleanup. Chrome locks it to trusted contexts via `setAccessLevel`; Firefox's session area is trusted-extension-context-only by default and is accepted only after positive Firefox identification; unknown runtimes fail closed |
| Network | CSP `connect-src 'none'`; no outbound runtime request, remote script, or telemetry |
| Inputs | Exact versioned schemas plus character, line, token, opportunity, phase, and message budgets |
| Dynamic keys | `Map` or null-prototype registries, including hostile names such as `__proto__` |
| Rendering | Page-derived text escaped and bounded; diagnostics omit the full narrative; JPGs are reconstructed locally without capture/download permissions |

## Install for local review

This repository is source, not a signed store package for either browser.

### Chrome

1. Open `chrome://extensions` and enable **Developer mode**.
2. Choose **Load unpacked** and select this checked-out branch folder.
3. Open a completed report at the exact route `https://www.finalwhistle.org/en/match/{UUID}`.
4. Finish playback, show Telemetry, and click the extension toolbar action on that report tab.

### Firefox

1. Open `about:debugging` and choose **This Firefox**.
2. Choose **Load Temporary Add-on…** and select `manifest.json` in this checked-out branch folder.
3. Use the same match-report flow as Chrome. The temporary add-on unloads when Firefox fully quits; reload it the same way next session.

Statistics are supplementary in this release: if the source panel is unavailable, the analyser warns but can still process a valid Narrative/Telemetry pair.

## Verify

No dependencies or build step are required:

```sh
npm run verify
```

The snapshot passes JavaScript syntax checks, **127 tests**, and a **21-file static security audit** with zero runtime network, dynamic-execution, or persistent-storage sinks. Fixtures are synthetic/anonymized and contain no real player or club identities.

## License

MIT; see [LICENSE](LICENSE). Upstream authorship: Billy McSkintos. Hardening, adapted regressions, and presentation additions are provided under the same license.
