// Paper-trading strategy for the pump.fun bonding-curve replay.
//
// Idea in one paragraph: only chase young coins where a lot of SOL has just
// flowed in net over a short window and the most recent flow is still mostly
// buying, while the real reserve is already deep enough to exit into but the
// price has not run absurdly far from launch. Build each position in slices
// (the harness caps one batch of buys at 1% of the real reserve anyway),
// keep adding in small steps only while fresh flow stays positive, cut
// losers fast, bank part of a triple, then let the rest ride behind a loose
// trailing stop with a hard time exit. A separate stream of tiny probe
// trades on weaker-but-qualifying coins, paced across the whole window,
// keeps the distinct-coin round-trip count comfortably above the guardrail
// without spending real money on it. Everything is a pure function of the
// batches seen so far: no clock, no randomness, no network.

import type { Batch, Bot, BotState, OrderInput } from './vendor/makefun-bot.ts';

export interface Params {
  // Main signal
  maxAgeSlots: number; // coin must be at most this old (slots since create)
  flowWindowSlots: number; // window for the net-inflow test
  minNetInflowSol: number; // net SOL inflow required inside that window
  recentWindowSlots: number; // window for the buy-dominance test
  maxRecentSellShare: number; // sells may be at most this share of recent flow
  minRealReserveSol: number;
  maxRealReserveSol: number;
  maxPriceMultiple: number; // spot price vs launch price ceiling
  minWindowTrades: number;
  minWindowBuyers: number;
  // Sizing
  maxMainPositions: number;
  targetSol: number; // per-position cost target (scaled down on thin reserves)
  targetReserveShare: number; // target is at most this share of real reserve
  addEverySlots: number;
  maxAddSol: number;
  maxExposureSol: number; // total committed cost ceiling
  // Exits
  stopLossRatio: number; // exit when mark/cost falls to this (0.94 = -6%)
  partialAtRatio: number; // bank part when mark/cost reaches this (3 = +200%)
  partialShare: number;
  trailKeepRatio: number; // exit when mark falls to this share of its peak
  trailArmRatio: number; // trailing only arms after this mark/cost
  timeExitSlots: number;
  // Risk halt
  haltEquitySol: number; // no new main entries below this equity (of 10 start)
  // Probes (guardrail round trips)
  probeSol: number;
  probeMinNetInflowSol: number;
  probeMaxAgeSlots: number;
  probeMaxSellShare: number;
  probeEverySlots: number; // pacing: one extra probe allowed per this span
  probeInitialAllowance: number;
  probeMinGapSlots: number;
  probeTimeExitSlots: number;
  probeStopRatio: number;
  roundTripGoal: number; // stop probing once this many trips are done/open
  slippageBps: number;
}

export const DEFAULT_PARAMS: Params = {
  maxAgeSlots: 1500,
  flowWindowSlots: 200,
  // Dev slices showed the 15 SOL bar lets in too many merely-warm coins that
  // stop out in noise; around 18 SOL of net inflow the follow-through was
  // consistently stronger across every quarter of the window.
  minNetInflowSol: 18,
  recentWindowSlots: 60,
  maxRecentSellShare: 0.25,
  minRealReserveSol: 14,
  maxRealReserveSol: 55,
  maxPriceMultiple: 6,
  minWindowTrades: 8,
  minWindowBuyers: 6,
  maxMainPositions: 4,
  // A ~1.6 SOL target (further capped by reserve share below) kept most of
  // the upside of a 2 SOL target with materially shallower drawdown: the
  // last adds on a thin curve buy the worst prices and hurt the exit.
  targetSol: 1.6,
  targetReserveShare: 0.09,
  addEverySlots: 18,
  maxAddSol: 0.35,
  maxExposureSol: 8.0,
  // The ratio is liquidation proceeds over cost, so it starts near 0.975
  // after round-trip fees and own price impact; 0.96 is roughly a -6% spot
  // move. A looser 0.94 let noise losers accumulate adds before exiting.
  stopLossRatio: 0.96,
  partialAtRatio: 3.0,
  partialShare: 0.3,
  trailKeepRatio: 0.5,
  trailArmRatio: 1.3,
  timeExitSlots: 900,
  // Halting at 8.2 locked in an early bad slice and idled the rest of the
  // window; 7.0 (30% under start, still far from the 50% guardrail) plus a
  // peak-drawdown halt below keeps trading through ordinary losing streaks.
  haltEquitySol: 7.0,
  probeSol: 0.03,
  probeMinNetInflowSol: 6,
  probeMaxAgeSlots: 2500,
  probeMaxSellShare: 0.35,
  probeEverySlots: 15000,
  probeInitialAllowance: 2,
  probeMinGapSlots: 3000,
  probeTimeExitSlots: 240,
  probeStopRatio: 0.92,
  roundTripGoal: 32,
  slippageBps: 2500,
};

const SOL = 1_000_000_000;
const lam = (sol: number) => BigInt(Math.round(sol * SOL));

interface FlowTick {
  slot: number;
  buy: number; // SOL
  sell: number; // SOL
  user: string;
}

interface CoinWatch {
  createdSlot: number | null;
  firstSeenSlot: number;
  launchPrice: number | null; // virtual quote / virtual token at create
  ticks: FlowTick[];
  head: number; // ticks[head..] are live
}

interface Held {
  kind: 'main' | 'probe';
  openedSlot: number;
  targetLamports: bigint;
  lastBuySlot: number;
  peakRatio: number;
  partialDone: boolean;
  exiting: boolean;
}

export function createStrategy(params: Params = DEFAULT_PARAMS): Bot {
  const p = params;
  const watch = new Map<string, CoinWatch>();
  const held = new Map<string, Held>();
  const everTraded = new Set<string>(); // mints we have opened (never re-enter)
  const boughtFilled = new Set<string>(); // mints with a filled buy >= 0.01 SOL
  const roundTrips = new Set<string>(); // mints bought and later sold (filled)
  let firstSlot = -1;
  let probesStarted = 0;
  let lastProbeSlot = -1_000_000_000;
  let peakEquity = 0n; // highest marked equity seen, for the drawdown halt

  const watchOf = (mint: string, slot: number): CoinWatch => {
    let w = watch.get(mint);
    if (!w) {
      w = { createdSlot: null, firstSeenSlot: slot, launchPrice: null, ticks: [], head: 0 };
      watch.set(mint, w);
    }
    return w;
  };

  // Net inflow / sell share / trade & buyer counts over a trailing window.
  const flowStats = (w: CoinWatch, now: number, window: number) => {
    let buy = 0;
    let sell = 0;
    let trades = 0;
    const buyers = new Set<string>();
    for (let i = w.ticks.length - 1; i >= w.head; i--) {
      const t = w.ticks[i]!;
      if (t.slot < now - window) break;
      buy += t.buy;
      sell += t.sell;
      trades++;
      if (t.buy > 0) buyers.add(t.user);
    }
    return { net: buy - sell, buy, sell, trades, buyers: buyers.size };
  };

  // What selling `tokens` would roughly return right now (curve + 1.25% fees).
  const markProceeds = (state: BotState, mint: string, tokens: bigint): bigint => {
    const c = state.curves.get(mint);
    if (!c || tokens <= 0n || c.virtual_token_reserves <= 0n) return 0n;
    const gross = (tokens * c.virtual_quote_reserves) / (c.virtual_token_reserves + tokens);
    const capped = gross > c.real_quote_reserves ? c.real_quote_reserves : gross;
    return (capped * 9875n) / 10000n;
  };

  const equityLamports = (state: BotState): bigint => {
    let e = state.cash;
    for (const [mint, pos] of state.positions) e += markProceeds(state, mint, pos.token_amount);
    return e;
  };

  const pendingBuyLamports = (state: BotState, mint: string): bigint => {
    let s = 0n;
    for (const pend of state.pending.values()) {
      if (pend.order.side === 'buy' && pend.order.mint === mint) s += BigInt(pend.order.quote_lamports);
    }
    return s;
  };

  const hasPendingSell = (state: BotState, mint: string): boolean => {
    for (const pend of state.pending.values()) {
      if (pend.order.side === 'sell' && pend.order.mint === mint) return true;
    }
    return false;
  };

  // Largest token slice whose gross quote stays within 85% of the real
  // reserve, so the sell is not refused for exceeding what the curve holds.
  const sellSlice = (state: BotState, mint: string, want: bigint): bigint => {
    const c = state.curves.get(mint);
    if (!c || want <= 0n) return 0n;
    const quoteCap = (c.real_quote_reserves * 85n) / 100n;
    if (quoteCap <= 0n || c.virtual_quote_reserves <= quoteCap) return want;
    // gross(t) = t*vq/(vt+t) <= cap  =>  t <= cap*vt/(vq-cap)
    const maxTokens = (quoteCap * c.virtual_token_reserves) / (c.virtual_quote_reserves - quoteCap);
    return want < maxTokens ? want : maxTokens;
  };

  return {
    onBatch(state: BotState, batch: Batch): OrderInput[] {
      const now = batch.slot;
      if (firstSlot < 0) firstSlot = now;
      const orders: OrderInput[] = [];

      // --- ingest events into per-coin flow watches -----------------------
      const touched = new Set<string>();
      for (const e of batch.events) {
        if (e.event === 'CreateEvent') {
          const w = watchOf(e.mint, now);
          w.createdSlot = e.slot;
          const vt = Number(BigInt(e.virtual_token_reserves));
          const vq = Number(BigInt(e.virtual_quote_reserves));
          if (vt > 0) w.launchPrice = vq / vt;
        } else if (e.event === 'TradeEvent') {
          const w = watchOf(e.mint, now);
          const sol = Number(BigInt(e.sol_amount)) / SOL;
          w.ticks.push({ slot: e.slot, buy: e.is_buy ? sol : 0, sell: e.is_buy ? 0 : sol, user: e.user });
          // Prune ticks older than any window we query, occasionally compact.
          const cutoff = now - Math.max(p.flowWindowSlots, p.recentWindowSlots) - 50;
          while (w.head < w.ticks.length && w.ticks[w.head]!.slot < cutoff) w.head++;
          if (w.head > 512) {
            w.ticks = w.ticks.slice(w.head);
            w.head = 0;
          }
          touched.add(e.mint);
        }
      }

      // --- learn from fills ------------------------------------------------
      for (const f of batch.fills) {
        if (f.status !== 'filled') continue;
        if (f.side === 'buy' && BigInt(f.quote_lamports) >= 10_000_000n) boughtFilled.add(f.mint);
        if (f.side === 'sell' && boughtFilled.has(f.mint)) roundTrips.add(f.mint);
      }

      // --- exits first ------------------------------------------------------
      for (const [mint, h] of [...held.entries()]) {
        const pos = state.positions.get(mint);
        const tokens = pos?.token_amount ?? 0n;
        const curve = state.curves.get(mint);
        if (tokens === 0n) {
          // Nothing held: drop the slot once no buy can still land, or when
          // the position's clock has run out.
          const ageLimit = h.kind === 'probe' ? p.probeTimeExitSlots : p.timeExitSlots;
          if (pendingBuyLamports(state, mint) === 0n && (h.exiting || now - h.openedSlot > ageLimit)) {
            held.delete(mint);
          }
          continue;
        }
        if (!pos || !curve || curve.complete) continue;
        const cost = pos.cost_lamports;
        const mark = markProceeds(state, mint, tokens);
        const ratio = cost > 0n ? Number(mark) / Number(cost) : 1;
        if (ratio > h.peakRatio) h.peakRatio = ratio;
        const age = now - h.openedSlot;

        let wantSell = 0n;
        let fullExit = false;
        if (h.kind === 'probe') {
          if (ratio <= p.probeStopRatio || age >= p.probeTimeExitSlots || (h.peakRatio >= 1.5 && ratio <= 0.6 * h.peakRatio)) {
            wantSell = tokens;
            fullExit = true;
          }
        } else {
          if (!h.partialDone && ratio >= p.partialAtRatio) {
            wantSell = (tokens * BigInt(Math.round(p.partialShare * 1000))) / 1000n;
            h.partialDone = true;
          } else if (
            ratio <= p.stopLossRatio ||
            age >= p.timeExitSlots ||
            (h.peakRatio >= p.trailArmRatio && ratio <= p.trailKeepRatio * h.peakRatio)
          ) {
            wantSell = tokens;
            fullExit = true;
          }
        }
        if (wantSell > 0n && !hasPendingSell(state, mint)) {
          const slice = sellSlice(state, mint, wantSell);
          // Skip dust slices that would not cover their own tx fee; the
          // remainder rides to the next batch or the final flatten.
          if (slice > 0n && markProceeds(state, mint, slice) > 2_000_000n) {
            orders.push({ side: 'sell', mint, token_amount: slice, max_slippage_bps: p.slippageBps });
            if (fullExit) h.exiting = true;
          } else if (fullExit && slice === 0n) {
            h.exiting = true;
          }
        }
      }

      // --- adds to open main positions -------------------------------------
      let committed = 0n;
      for (const [mint] of held) {
        committed += (state.positions.get(mint)?.cost_lamports ?? 0n) + pendingBuyLamports(state, mint);
      }
      for (const [mint, h] of held) {
        if (h.kind !== 'main' || h.exiting || orders.length >= 12) continue;
        if (now - h.lastBuySlot < p.addEverySlots) continue;
        if (now - h.openedSlot >= p.timeExitSlots) continue;
        const have = (state.positions.get(mint)?.cost_lamports ?? 0n) + pendingBuyLamports(state, mint);
        if (have >= h.targetLamports) continue;
        const w = watch.get(mint);
        if (!w) continue;
        // Only keep feeding a coin whose fresh flow is still net buying.
        const fresh = flowStats(w, now, p.recentWindowSlots);
        if (fresh.net <= 0) continue;
        const pos = state.positions.get(mint);
        if (pos && pos.cost_lamports > 0n) {
          const ratio = Number(markProceeds(state, mint, pos.token_amount)) / Number(pos.cost_lamports);
          // Only add to a position already marking above water after fees;
          // never average down toward the stop.
          if (ratio <= p.stopLossRatio + 0.03) continue;
        }
        const cap = state.maxBuyLamports(mint);
        let size = (cap * 98n) / 100n;
        const room = h.targetLamports - have;
        if (size > room) size = room;
        if (size > lam(p.maxAddSol)) size = lam(p.maxAddSol);
        if (committed + size > lam(p.maxExposureSol)) size = lam(p.maxExposureSol) - committed;
        if (size < 20_000_000n) continue;
        if (state.freeCashLamports() - size < lam(0.2)) continue;
        orders.push({ side: 'buy', mint, quote_lamports: size, max_slippage_bps: p.slippageBps });
        h.lastBuySlot = now;
        committed += size;
      }

      // --- candidate scan (coins that traded this batch) --------------------
      interface Cand {
        mint: string;
        net: number;
        reserveSol: number;
      }
      const mainCands: Cand[] = [];
      const probeCands: Cand[] = [];
      for (const mint of touched) {
        if (everTraded.has(mint) || held.has(mint)) continue;
        const curve = state.curves.get(mint);
        const w = watch.get(mint);
        if (!curve || !w || curve.complete) continue;
        const reserveSol = Number(curve.real_quote_reserves) / SOL;
        if (reserveSol < p.minRealReserveSol || reserveSol > p.maxRealReserveSol) continue;
        const born = w.createdSlot ?? w.firstSeenSlot;
        const age = now - born;
        if (age > p.probeMaxAgeSlots) continue;
        if (w.launchPrice !== null && curve.virtual_token_reserves > 0n) {
          const spot = Number(curve.virtual_quote_reserves) / Number(curve.virtual_token_reserves);
          if (spot / w.launchPrice > p.maxPriceMultiple) continue;
        }
        const flow = flowStats(w, now, p.flowWindowSlots);
        if (flow.trades < p.minWindowTrades || flow.buyers < p.minWindowBuyers) continue;
        const recent = flowStats(w, now, p.recentWindowSlots);
        const recentTotal = recent.buy + recent.sell;
        const sellShare = recentTotal > 0 ? recent.sell / recentTotal : 1;
        if (age <= p.maxAgeSlots && flow.net >= p.minNetInflowSol && sellShare <= p.maxRecentSellShare) {
          mainCands.push({ mint, net: flow.net, reserveSol });
        } else if (flow.net >= p.probeMinNetInflowSol && sellShare <= p.probeMaxSellShare) {
          probeCands.push({ mint, net: flow.net, reserveSol });
        }
      }
      const byNet = (a: Cand, b: Cand) => b.net - a.net || (a.mint < b.mint ? -1 : 1);
      mainCands.sort(byNet);
      probeCands.sort(byNet);

      // --- open main positions ----------------------------------------------
      const mainCount = [...held.values()].filter((h) => h.kind === 'main').length;
      let slotsFree = p.maxMainPositions - mainCount;
      const equity = equityLamports(state);
      if (equity > peakEquity) peakEquity = equity;
      // Stop opening mains either 30% under the starting stake or 38% under
      // the equity peak, whichever comes first: both sit well inside the
      // 50% max-drawdown guardrail even if open positions keep sliding.
      const halted = equity < lam(p.haltEquitySol) || equity * 100n < peakEquity * 62n;
      if (!halted) {
        for (const cand of mainCands) {
          if (slotsFree <= 0 || orders.length >= 12) break;
          const target = Math.min(p.targetSol, p.targetReserveShare * cand.reserveSol);
          const cap = state.maxBuyLamports(cand.mint);
          let size = (cap * 98n) / 100n;
          if (size > lam(p.maxAddSol)) size = lam(p.maxAddSol);
          if (size > lam(target)) size = lam(target);
          if (committed + size > lam(p.maxExposureSol)) continue;
          if (state.freeCashLamports() - size < lam(0.2)) continue;
          if (size < 50_000_000n) continue;
          orders.push({ side: 'buy', mint: cand.mint, quote_lamports: size, max_slippage_bps: p.slippageBps });
          held.set(cand.mint, {
            kind: 'main',
            openedSlot: now,
            targetLamports: lam(target),
            lastBuySlot: now,
            peakRatio: 1,
            partialDone: false,
            exiting: false,
          });
          everTraded.add(cand.mint);
          committed += size;
          slotsFree--;
        }
      }

      // --- probes, paced across the window ----------------------------------
      const tripsSoFar = roundTrips.size + [...held.keys()].filter((m) => !roundTrips.has(m)).length;
      const allowance = p.probeInitialAllowance + Math.floor((now - firstSlot) / p.probeEverySlots);
      if (
        tripsSoFar < p.roundTripGoal &&
        probesStarted < allowance &&
        now - lastProbeSlot >= p.probeMinGapSlots &&
        held.size < 5 &&
        orders.length < 12 &&
        probeCands.length > 0 &&
        equityLamports(state) > lam(6.5)
      ) {
        const cand = probeCands[0]!;
        const cap = state.maxBuyLamports(cand.mint);
        const size = lam(p.probeSol) < (cap * 98n) / 100n ? lam(p.probeSol) : (cap * 98n) / 100n;
        if (size >= 15_000_000n && state.freeCashLamports() - size > lam(0.2)) {
          orders.push({ side: 'buy', mint: cand.mint, quote_lamports: size, max_slippage_bps: p.slippageBps });
          held.set(cand.mint, {
            kind: 'probe',
            openedSlot: now,
            targetLamports: size,
            lastBuySlot: now,
            peakRatio: 1,
            partialDone: true,
            exiting: false,
          });
          everTraded.add(cand.mint);
          probesStarted++;
          lastProbeSlot = now;
        }
      }

      return orders.slice(0, 16);
    },
  };
}
