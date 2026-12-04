// Dip-Ladder + Profit-Lock: a BTC-ledger bot for ETH / SOL / RAY quoted in BTC.
//
// Idea (score = final BTC x (1 - worst drawdown), so drawdown control is half the game):
//   1. DIP-BUY the flat chop. A leg of 20% of total holdings when an asset's close
//      dips 0.5% below its 24-candle EMA (fast mean-reversion entry). Small legs keep
//      the bot invested before a rally without ever going all-in on one signal.
//   2. SCALE-IN on pullbacks. While holding, a second 20% leg when the close falls
//      3% below the running peak since entry (buy the pullback, average down), but
//      only when the bot's own ledger says the BTC is actually there.
//   3. PROFIT-LOCK. Once the peak is 5% above the entry, a 2% trailing stop from the
//      peak sells the whole position; after a short cool-off the bot re-buys the dip
//      at the FULL prior size (both legs), so a chop exit costs a round-trip fee
//      instead of the rest of the rally.
//   4. HARD TRAIL + EQUITY BRAKE for regime breaks. An 8% trailing stop per asset,
//      and a 3% drawdown brake on the bot's own estimated equity: when equity falls
//      3% below its peak the bot sells everything that step and only re-enters on a
//      confirmed 48-candle breakout after a 24-step cool-off. In the practice window
//      neither ever fires; they exist so a downtrend final window exits instead of
//      riding a falling market to a deep drawdown.
//
// All signals use past candles only (the close of the line being answered is the
// newest information). All money is BigInt integer math (pBTC); the EMA is kept in
// fixed point (x1e6) so the run is bit-for-bit deterministic. No clock, no random
// numbers, no network, no model calls. Stdlib only.
//
// Protocol (agent-fun/btc-ledger/v1): one JSON candle line in per asset per step,
// one JSON decision out per line, in lockstep, stdin until EOF then exit.
//   In:  {"asset":"ETH","t":<close ms>,"open":"…","high":"…","low":"…","close":"…","volume":"0"}
//   Out: {"action":"hold"} | {"action":"buy","pct":N} | {"action":"sell","pct":N} (N whole 20..100)
//
// Fill bookkeeping (mirrors RULES.txt exactly): an order decided on a line fills at
// the open of that asset's next candle, i.e. when the next line for the asset closes
// exactly 15 minutes later. The bot tracks its own BTC balance, quantities and total
// holdings E in its own ledger, so it never sends a buy it cannot afford and never
// sells a position it does not hold.

const STEP_MS = 15 * 60_000;
const START_PBTC = 1_000_000_000_000n; // 1 BTC in pBTC
const QTY_PER_UNIT = 1_000_000_000_000n;
const FEE_NUM = 9_970n; // keep 99.7% after the 0.3% fee
const FEE_DEN = 10_000n;

// Strategy parameters (tuned on the practice window, then checked for stability:
// dip 0.25-0.5% and fast EMA 12-36 all score within 0.006 of each other; the
// profit-lock trail is the sharpest knob and 2.0% / +5% is the plateau centre).
const FAST_EMA_LEN = 24; // dip signal vs this EMA (k = 2 / (24 + 1))
const DIP_PCT_NUM = 995n; // buy when close < EMA * 995 / 1000 (0.5% below)
const DIP_PCT_DEN = 1000n;
const LEG_PCT = 20; // every leg is 20% of total holdings
const MAX_LEGS = 2; // leg 1 + one scale-in leg per position
const SCALE_DIP_NUM = 97n; // scale in when close < peak * 97 / 100 (3% pullback)
const SCALE_DIP_DEN = 100n;
const LOCK_GAIN_NUM = 105n; // profit-lock arms once peak >= entry * 105 / 100
const LOCK_GAIN_DEN = 100n;
const LOCK_TRAIL_NUM = 98n; // ... then sells when close < peak * 98 / 100
const LOCK_TRAIL_DEN = 100n;
const LOCK_LAST_STEP = 240; // no profit-lock exits in the final 48 steps: ride the end
const HARD_TRAIL_NUM = 92n; // hard regime stop: close < peak * 92 / 100
const HARD_TRAIL_DEN = 100n;
const BRAKE_COOL_STEPS = 24; // cool-off after a brake exit before re-entry is considered
const BRAKE_LOOKBACK = 48; // re-entry needs a breakout above the last 48 closes
const COOLDOWN_STEPS = 2; // steps to wait after any exit before the next buy
const WARMUP_STEPS = 24; // no buys in the first 24 steps (EMA + trend need history)
const NO_BUY_AFTER_STEP = 276; // no new buys in the last 12 steps (288 - 12)
const EMA_SCALE = 1_000_000n; // fixed-point scale for the EMA

const HOLD = { action: 'hold' } as const;

interface Pending {
  side: 'buy' | 'sell';
  /** A buy's spend (pBTC), or a sell's quantity (1e-12 units). */
  amount: bigint;
  t: number;
}

interface AssetState {
  closes: bigint[]; // closes seen so far, oldest first (current not yet appended)
  ema6: bigint; // 24-candle EMA x 1e6 (0n until the first candle)
  peak: bigint; // highest close since the current position opened (0n when flat)
  entry: bigint; // close at which the current position's first leg was bought
  legs: number; // legs currently held (0 when flat)
  cool: number; // steps left before this asset may buy again
  rebuy: number; // pct to buy back after a profit-lock exit (0 = fresh 20% leg)
  floor: bigint; // brake-exit close: re-entry needs a breakout above the 48-high
  brakeUntil: number; // step index until which brake re-entry is blocked
  held: boolean; // bot's view: it holds some of this asset
  pending: Pending | null; // order decided on this asset's last line, awaiting its fill
}

const states = new Map<string, AssetState>();

function stateFor(asset: string): AssetState {
  let s = states.get(asset);
  if (s === undefined) {
    s = {
      closes: [], ema6: 0n, peak: 0n, entry: 0n, legs: 0, cool: 0, rebuy: 0,
      floor: 0n, brakeUntil: -1, held: false, pending: null,
    };
    states.set(asset, s);
  }
  return s;
}

// ---- the bot's own ledger (mirrors the replay's arithmetic exactly) ----
let btc = START_PBTC;
const qty = new Map<string, bigint>();
const latest = new Map<string, bigint>();
let equityPeak = 0n;
let brakeArmed = true;
let brakeLatched = false;
let brakeLatchStep = -1;
let stepIdx = -1; // index of the step currently being answered
let stepT = -1; // close time of the current step

function totalHoldings(): bigint {
  let e = btc;
  for (const [a, q] of qty) {
    if (q > 0n) e += (q * latest.get(a)!) / QTY_PER_UNIT;
  }
  return e;
}

/**
 * Resolve this asset's pending order against the line just read: it filled at
 * this candle's open exactly when this line closes one step after the decision.
 * A later line means the asset had no candle at the next step, so the order was
 * rejected and nothing changed. Updates the ledger and the held flag.
 */
function resolvePending(s: AssetState, asset: string, t: number, open: bigint): void {
  const p = s.pending;
  s.pending = null;
  if (p === null) return;
  if (t !== p.t + STEP_MS) return; // rejected (no_candle): no fill, holdings unchanged
  if (p.side === 'buy') {
    const q = ((p.amount * FEE_NUM) / FEE_DEN) * QTY_PER_UNIT / open;
    if (q === 0n) return; // rejected (zero_qty): takes no BTC
    btc -= p.amount;
    qty.set(asset, (qty.get(asset) ?? 0n) + q);
    s.held = true;
  } else {
    const gross = (p.amount * open) / QTY_PER_UNIT;
    btc += (gross * FEE_NUM) / FEE_DEN;
    qty.set(asset, (qty.get(asset) ?? 0n) - p.amount);
    s.held = false;
  }
}

function decide(line: string): object {
  let c: { asset?: unknown; t?: unknown; open?: unknown; close?: unknown };
  try {
    c = JSON.parse(line);
  } catch {
    return HOLD;
  }
  if (c === null || typeof c !== 'object') return HOLD;
  const { asset, t, open, close } = c;
  if (
    typeof asset !== 'string' ||
    !Number.isSafeInteger(t) ||
    typeof open !== 'string' ||
    typeof close !== 'string' ||
    !/^[0-9]{1,20}$/.test(open) ||
    !/^[0-9]{1,20}$/.test(close)
  ) {
    return HOLD;
  }
  const cl = BigInt(close);
  const op = BigInt(open);
  const s = stateFor(asset as string);
  const step = t as number;

  // Step bookkeeping: a new close time means a new 15-minute step.
  if (step !== stepT) {
    stepT = step;
    stepIdx += 1;
    brakeLatched = false;
  }

  // The order on this asset's previous line filled at this candle's open (or not).
  resolvePending(s, asset as string, step, op);
  latest.set(asset as string, cl);

  // Update the fast EMA with this close (fixed point: ema6 = (2*cl + 23*ema6) / 25).
  s.ema6 = s.ema6 === 0n ? cl * EMA_SCALE : (2n * cl * EMA_SCALE + 23n * s.ema6) / 25n;

  // Total holdings and the equity peak, from the bot's own ledger.
  const e = totalHoldings();
  if (e > equityPeak) equityPeak = e;

  // Equity brake: latched for the whole step once equity is 3% below its peak.
  // Exact check: E < peakE * 97 / 100  <=>  E * 100 < peakE * 97.
  let brake = brakeLatched && stepIdx === brakeLatchStep;
  if (!brake && brakeArmed && equityPeak > 0n && e * 100n < equityPeak * 97n) {
    brake = true;
    brakeLatched = true;
    brakeLatchStep = stepIdx;
  }

  // The sell quantity, exactly as the replay computes it: want = E * pct / 100,
  // qty = want * 1e12 / latest close, capped at the whole position. All sells
  // here are pct 100, so this is the whole position, but keep the formula.
  const position = qty.get(asset as string) ?? 0n;
  const sellQty = (want: bigint): bigint => {
    const q = (want * QTY_PER_UNIT) / cl;
    return q >= position ? position : q;
  };

  if (s.held) {
    if (cl > s.peak) s.peak = cl;
    if (brake) {
      // Regime break: sell everything, arm the strict re-entry gate.
      s.floor = cl;
      s.rebuy = 0;
      s.legs = 0;
      s.cool = COOLDOWN_STEPS;
      s.brakeUntil = stepIdx + BRAKE_COOL_STEPS;
      brakeArmed = false;
      s.pending = { side: 'sell', amount: sellQty(e), t: step };
      return { action: 'sell', pct: 100 };
    }
    // Profit-lock: armed once the peak is 5% above the entry, then a 2% pullback
    // from the peak sells the whole position (not in the final 48 steps).
    if (
      stepIdx <= LOCK_LAST_STEP &&
      s.peak * LOCK_GAIN_DEN >= s.entry * LOCK_GAIN_NUM &&
      cl * LOCK_TRAIL_DEN < s.peak * LOCK_TRAIL_NUM
    ) {
      s.rebuy = s.legs * LEG_PCT;
      s.legs = 0;
      s.cool = COOLDOWN_STEPS;
      s.pending = { side: 'sell', amount: sellQty(e), t: step };
      return { action: 'sell', pct: 100 };
    }
    // Hard regime stop: 8% below the running peak, always on.
    if (cl * HARD_TRAIL_DEN < s.peak * HARD_TRAIL_NUM) {
      s.rebuy = 0;
      s.legs = 0;
      s.cool = COOLDOWN_STEPS;
      s.pending = { side: 'sell', amount: sellQty(e), t: step };
      return { action: 'sell', pct: 100 };
    }
    // Scale-in: a 3% pullback from the running peak buys a second 20% leg,
    // but only when the ledger says the BTC is actually there.
    if (s.legs < MAX_LEGS && cl * SCALE_DIP_DEN < s.peak * SCALE_DIP_NUM) {
      const spend = (e * BigInt(LEG_PCT)) / 100n;
      if (spend <= btc) {
        s.legs += 1;
        s.peak = cl; // reset the peak so the next leg needs a fresh pullback
        s.pending = { side: 'buy', amount: spend, t: step };
        return { action: 'buy', pct: LEG_PCT };
      }
    }
    return HOLD;
  }

  // Flat: no buys during cool-off, warmup, or the last 12 steps.
  if (s.cool > 0) {
    s.cool -= 1;
    return HOLD;
  }
  if (stepIdx < WARMUP_STEPS || stepIdx > NO_BUY_AFTER_STEP) return HOLD;
  // Dip entry: close 0.5% below the 24-candle EMA.
  if (cl * EMA_SCALE * DIP_PCT_DEN < s.ema6 * DIP_PCT_NUM) {
    // After a brake exit, re-enter only on a confirmed breakout: past the
    // cool-off and above the highest close of the last 48 candles.
    if (s.floor > 0n) {
      const window = s.closes.slice(-BRAKE_LOOKBACK);
      let hi48 = 0n;
      for (const x of window) if (x > hi48) hi48 = x;
      if (stepIdx < s.brakeUntil || cl <= hi48) return HOLD;
    }
    let pct = s.rebuy > 0 ? s.rebuy : LEG_PCT;
    while (pct > LEG_PCT && (e * BigInt(pct)) / 100n > btc) pct -= 5;
    if ((e * BigInt(pct)) / 100n > btc) pct = LEG_PCT;
    s.peak = cl;
    s.entry = cl;
    s.legs = Math.max(1, Math.floor(pct / LEG_PCT));
    s.rebuy = 0;
    s.floor = 0n;
    brakeArmed = true;
    s.pending = { side: 'buy', amount: (e * BigInt(pct)) / 100n, t: step };
    return { action: 'buy', pct };
  }
  return HOLD;
}

// Keep the close history for the brake breakout check (48-candle high). The
// history is updated after the decision, so the window never includes the
// current close -- exactly the window the rule is defined on.
function noteClose(line: string): void {
  try {
    const c = JSON.parse(line) as { asset?: unknown; close?: unknown };
    if (c && typeof c.asset === 'string' && typeof c.close === 'string' && /^[0-9]{1,20}$/.test(c.close)) {
      stateFor(c.asset).closes.push(BigInt(c.close));
    }
  } catch {
    // Unreadable line: already answered hold; nothing to record.
  }
}

/**
 * Every line of stdin, split on "\n" alone and decoded as UTF-8: a "\r" stays
 * inside its line (the replay never sends one), an empty line is a line, and a
 * last line with no newline is yielded too. Each is answered before the next
 * is read on.
 */
async function* stdinLines(): AsyncGenerator<string> {
  let rest: Buffer = Buffer.alloc(0);
  for await (const chunk of process.stdin as AsyncIterable<Buffer>) {
    rest = rest.length === 0 ? chunk : Buffer.concat([rest, chunk]);
    for (let nl = rest.indexOf(0x0a); nl !== -1; nl = rest.indexOf(0x0a)) {
      yield rest.subarray(0, nl).toString('utf8');
      rest = rest.subarray(nl + 1);
    }
  }
  if (rest.length > 0) yield rest.toString('utf8');
}

for await (const line of stdinLines()) {
  // Wait for the pipe to take the answer before reading on: one line out per line in, in lockstep.
  if (!process.stdout.write(`${JSON.stringify(decide(line))}\n`)) {
    await new Promise<void>((resolve) => process.stdout.once('drain', resolve));
  }
  noteClose(line);
}
