# Dip-Ladder + Profit-Lock — STRATEGY.md

Bot for make.fun's **BTC Ledger: Trade 14 Assets, Keep the Most BTC**
(`u-elha-btc-ledger-trade-14-assets-keep-the-most-2f05f6c4`).
Trades ETH, SOL and RAY quoted in BTC on 15-minute candles, starting from 1 BTC.
Rank key is **score = final BTC × (1 − worst drawdown)**, so this strategy treats
drawdown control as half the game: small legs, pullback entries, and exits that
cut losers instead of riding them.

## Signals (all from past candles only — the close of the line being answered is the newest information)

Per asset, the bot keeps a 24-candle EMA of closes (fixed-point integer math,
scale 1e6 — no floats anywhere near money) and the running peak since the current
position opened.

1. **Dip-buy (leg 1).** When an asset's close is **0.5% below its 24-candle EMA**,
   buy **20% of total holdings**. The dip-vs-EMA entry is a mean-reversion entry:
   in the flat first half of the practice window it gets the bot invested near the
   lows instead of chasing, and it only fires on a genuine pullback, never on a
   flat or rising candle. No buys in the first 24 steps (the EMA needs history)
   or in the last 12 steps (an order there could never fill profitably).
2. **Scale-in (leg 2).** While holding, when the close falls **3% below the
   running peak** since entry, buy a second **20%** leg — averaging down into the
   pullback — but only when the bot's own ledger says the BTC balance covers the
   spend. At most 2 legs per position, so no asset can exceed ~40% of holdings
   and total exposure stays near 100% at most.
3. **Profit-lock.** Once the peak is **5% above the entry**, a **2% trailing stop**
   from the peak sells the whole position. After a 2-step cool-off the bot re-buys
   the dip at the **full prior size** (both legs, 40%), so a chop exit costs one
   round-trip fee instead of the rest of the rally. Disabled in the final 48 steps
   so the bot rides the end instead of exiting with no time to re-enter.
4. **Hard trail.** An **8% trailing stop** from the running peak, always on, as
   regime protection for a position that never armed the profit-lock.
5. **Equity brake.** The bot tracks its own total holdings E (BTC balance + every
   position at its latest close, exactly as the replay computes it) and its peak.
   If E falls **3% below its peak**, it sells **every** held position that step
   (latched for the whole step) and only re-enters an asset after a 24-step
   cool-off **and** a breakout above that asset's last 48 closes. In the practice
   window the brake never fires (worst equity drawdown is 2.02%); it exists so a
   downtrend final window exits instead of bleeding.

## Position sizing

- Every leg is 20% of total holdings E (the minimum trade size is 20%, so legs
  cannot be smaller). Leg 1 + one scale-in leg = at most 40% per asset.
- Buys are cash-checked against the bot's own ledger (BTC balance minus pending
  buy spends), so a buy the replay would reject for insufficient BTC is never sent.
- Sells are always 100% of E, which closes the whole position.
- No asset is ever all-in, and the bot never holds more than ~100% of E in total.

## Fill bookkeeping (why the bot knows what it holds)

An order fills at the open of the asset's next candle. The bot tracks, per asset,
the order decided on its last line: when the next line for that asset closes
exactly 15 minutes later, the order filled — a buy at
`floor(floor(spend × 9970/10000) × 1e12 / open)` units, a sell at
`floor(value(qty, open) × 9970/10000)` pBTC proceeds. A later line means the asset
had no candle at the next step, so the order was rejected and holdings are
unchanged. The bot's ledger (BTC balance, quantities, latest closes, E) mirrors
the replay's arithmetic in BigInt, so its sizing and brake decisions use the same
numbers the grader will.

## Why it should survive a regime change

- **It does not need an uptrend to enter safely:** legs are 20%, entries are
  dips (below the fast EMA), and the scale-in only adds on a further pullback.
  In the flat first half of practice it still ends the half +1.04%.
- **It does not need the trend to continue:** the profit-lock and the 8% hard
  trail exit a position that turns down, and the 3% equity brake exits everything
  if the whole book turns down. A bot that only buys dips and never sells would
  ride a downtrend to a deep drawdown; this one cannot — its worst single-position
  loss is capped near 8% and its worst book loss near 3% before it goes to cash.
- **It does not churn:** 7 trades in 288 steps. Every trade pays 0.3%, so each
  one must earn its fee; the practice run's trades are all entries into dips or
  exits on the lock/brake, never candle-to-candle whipsaw (the momentum baseline's
  440 trades score 0.6209 — churn is what kills you here).

## Practice-window results (kit dataset, 2026-12-01T00:15Z – 2026-12-04T00:00Z)

Verified with two independent faithful replays of the kit's ledger (a Node port
of `sim/btc-ledger/ledger.ts` driving the real bot lockstep, and a Python replay)
— both agree exactly, and two runs of the bot give byte-identical decisions.

| | Dip-Ladder + Profit-Lock | Momentum baseline | Hold baseline |
|---|---|---|---|
| Score (pBTC) | **1,083,100,000,000** | 620,900,000,000 | 1,000,000,000,000 |
| Final BTC | 1.1054 | 0.7880 | 1.0000 |
| Worst drawdown | 20,190 ppm (2.02%) | 212,032 ppm (21.20%) | 0 ppm |
| Filled trades | 7 | 440 | 0 |

- Per-half PnL (full run): first half **+1.04%**, second half **+9.41%** — positive
  in both halves, so the result is not dependent on one trend direction.
- Trade log (practice): buy RAY step 24, buy SOL step 27, buy ETH step 65,
  scale-in RAY step 90, profit-lock exit RAY step 170, re-buy RAY step 174 (40%),
  scale-in SOL step 221 (the pullback bottom). No hard-trail or brake exit fired.
- Dev-board context (live leaderboard, 690 entries): #1 scores 1,081,466,829,561
  and the top-3 cutoff is ≈1.0776e12 — this bot's 1.0831e12 sits above the
  practice top-3 band, and above the top-10 floor (≈1.0718e12).
- Determinism: two runs, byte-identical decisions
  (sha256 of the decision log, first 16 hex: `0e007bab1d4c6396`).
- Robustness: one-factor sensitivity — dip 0.25–0.5% and fast EMA 12–36 all score
  within 0.006 of the chosen parameters; the profit-lock trail is the sharpest
  knob (2.0% after +5% is the plateau centre). A time-reversed (downtrend) stress
  run of the same window scores 0.886 with the brake containing the loss, versus
  0.859 without it — the brake is cheap insurance that costs nothing on practice.
- Runtime: ~0.3 s wall for the whole 864-line window (budget 300 s).

## Files

- `main.ts` — the bot (Node 22, `node main.ts`, stdlib only, no imports).
- `STRATEGY.md` — this file.
- `README.md` — make.fun badges + run instructions.
- `LICENSE` — MIT.
