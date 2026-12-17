# Pirate-token

## Console version (recommended) — `piratetoken.console.js`

No userscript manager needed. Paste straight into the DevTools console:

1. Open https://www.fortnite.com/item-shop and make sure you're signed in
   with the account that has Pirate Shop Access.
2. Press **F12** → **Console** tab.
3. Chrome shows a "Don't paste code into the DevTools Console" warning the
   first time — type `allow pasting` and press Enter once, then paste the
   whole contents of `piratetoken.console.js` and press Enter.
4. Claiming starts automatically; a dashboard tracks progress. Bundles are
   claimed first, then singles, then one retry pass over failures.

Controls (in the console, after pasting):

```js
PirateToken.start()          // claim everything free now
PirateToken.stop()           // stop the current run
PirateToken.status()         // progress snapshot
PirateToken.claim("Skin")    // claim just one free offer by name
PirateToken.failed()         // list anything that failed, with the reason
PirateToken.report()         // copyable summary incl. runtime — paste this back when reporting failures
PirateToken.help()
```

Optional, run *before* pasting:

```js
PIRATE_NO_AUTOSTART = true                      // dashboard only, claim on Start
PIRATE_CFG = { concurrency: 8, maxConcurrency: 10 }
```

Safety: with Pirate Shop Access active, **every unowned card is queued** —
bundles and Jam Packs included, even when their listing price in the shop
data isn't 0 (bundle prices there lag the token). Every purchase is sent
with `expectedTotalPrice=0`, so the server refuses anything that isn't
actually free, and your V-Bucks balance is checked before/after the run
(and after bundles) as a second guard. If the token doesn't look active,
only offers priced at 0 are queued. Jam Tracks/Jam Packs that only appear
on "View All" category pages are fetched on the first read too.

### What changed vs the userscript (`piratetoken.js`, kept as-is)

- **No Tampermonkey/Greasemonkey APIs** (`GM_*` don't exist in a console
  paste): in-memory state, single tab, no worker tabs.
- **Fixed a decoder bug**: the userscript referenced an undefined
  `TS_CONST`, so any negative index in the shop data (undefined fields)
  threw, fast mode failed, and it silently fell back to slow tab-clicking.
- **Faster**: shop + layout data fetched in parallel; each offer annotated
  once (name/price/placeholder scan cached) instead of re-walking its whole
  subtree on every check; rendering coalesced to one pass per frame instead
  of re-filtering all items on every state change; no storage round-trip
  per claim.
- **Adaptive claiming**: concurrency auto-tunes (halves on 429/5xx,
  grows on success streaks), `Retry-After` honoured, CSRF renewal doesn't
  burn retries, shorter stop-aware backoffs.
- **DOM fallback stays in-tab**: if the shop data can't be read, FREE
  cards on the page are resolved to offers via their `.data` pages and
  claimed through the same API — no new tabs, no button clicking.

## Userscript version — `piratetoken.js`

The original Tampermonkey/Violentmonkey script (auto-claims on
fortnite.com/item-shop via the shop's data API, with a click-through
worker-tab fallback). Unchanged.
