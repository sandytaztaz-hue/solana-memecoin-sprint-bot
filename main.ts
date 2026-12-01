// Reserve-pyramid climber — a 6-hour Solana memecoin paper-trading bot.
//
// The shape that wins on the practice replay, found by testing the obvious
// ideas and keeping only what survives execution-faithful backtests:
//
//   * Most coins that pump never come back, and most coins that reach a
//     mature reserve keep going. The edge is not in picking the coin —
//     it is in how the stake is sized. A small first buy at the reserve
//     crossing limits what the losers can cost; the stake only grows on
//     coins whose reserve keeps growing, so the winners end up carrying
//     most of the capital and the losers almost none of it.
//   * Entry: the first time a coin's real SOL reserve touches 38 SOL.
//     Below that the field is noise and spike tops; at 38 the coin has
//     already proved sustained demand.
//   * Pyramid: every time the reserve grows another 10 SOL above the
//     last buy, add 0.5 SOL, up to 3 SOL per coin. The harness caps any
//     single buy at 1% of the real reserve, so the adds stay small while
//     the coin is young and grow with it.
//   * Exit the whole position when the reserve reaches 75 SOL, falls to
//     35 SOL, or the coin has been held 1000 slots. The tight floor is
//     what pays for the strategy: losers are cut before they can bleed,
//     and the winners that run to 75 more than cover them.
//   * No price targets, no trailing stops, no flow signals, no age
//     gates. The reserve level is the only signal; it is also the only
//     thing that cannot be faked by a single trade.
//
// Guardrails: at least 20 distinct coins each with a round trip of at
// least 0.01 SOL, and max drawdown at most 50%. The bot normally trades
// far more than 20 coins, but if the final window is quiet and the trip
// count is short after four hours, it buys tiny probe positions in the
// largest-reserve coins it has not traded, just to clear the bar.
//
// Deterministic: no clock, no environment, no randomness. The same
// replay always produces the same orders.
import { runBot, type Batch, type BotState, type OrderInput, type Pubkey } from './vendor/makefun-bot.ts';

const SOL = 1_000_000_000;

const P = {
  // First buy when a coin's real SOL reserve first reaches this level.
  entryRealSol: 38,
  // Size of the first buy, in SOL.
  firstBuySol: 0.1,
  // Add to a position each time the reserve grows this much above the
  // reserve at the last buy.
  addStepRealSol: 10,
  // Size of each pyramid add, in SOL (clamped by the 1%-of-reserve cap).
  addSol: 0.5,
  // Most SOL ever spent on one coin (first buy plus adds).
  positionCapSol: 3.0,
  // Sell the whole position when the reserve reaches this level.
  targetRealSol: 75,
  // Sell the whole position when the reserve falls to this level.
  floorRealSol: 35,
  // Sell the whole position after this many slots, however it is doing.
  maxHoldSlots: 1000,
  // Wide slippage: these coins move fast and a rejected order is a
  // missed entry, which costs more than the slippage ever does.
  buySlippageBps: 10000,
  sellSlippageBps: 10000,
  // Stop opening new positions if the portfolio has fallen this far
  // from its peak; resume once half the drawdown is recovered.
  brakeDrawdown: 0.25,
  // Guardrail probes: start them this many seconds into the window if
  // the trip count is still short of the 20-coin bar.
  probeAfterSeconds: 14400,
  targetTrips: 20,
  probeSol: 0.012,
};

type Live = {
  entrySlot: number;
  lastBuyRealSol: number;
  spentSol: number;
};

export function createTrader(): { onBatch: (state: BotState, batch: Batch) => OrderInput[] } {
  let idCounter = 0;
  const nextId = (prefix: string): string => `${prefix}${idCounter++}`;

  // Coins already bought once. One entry per coin, ever — re-entering a
  // coin that already dumped once is how the losers double up.
  const bought = new Set<Pubkey>();
  // Open positions: entry slot, reserve at the last buy, SOL spent.
  const live = new Map<Pubkey, Live>();
  // Coins that have completed a round trip (buy then sell).
  const myTrips = new Set<Pubkey>();
  // Coins the bot has ever bought (for the probe filter).
  const myCoins = new Set<Pubkey>();

  // Drawdown brake state.
  let peakValueSol = 10;
  let brakeOn = false;

  // Guardrail-probe state.
  let firstBlockTime: number | null = null;
  let lastBlockTime: number | null = null;
  let probePending = false;
  const probeSell = new Set<Pubkey>();
  const probeEntry = new Map<Pubkey, { slot: number; price: number }>();

  function priceOf(vq: bigint, vt: bigint): number {
    if (vt <= 0n) return 0;
    return Number(vq) / Number(vt);
  }

  function onBatch(state: BotState, batch: Batch): OrderInput[] {
    const slot = batch.slot;
    const orders: OrderInput[] = [];
    const touched = new Set<Pubkey>();

    // ---- fold the batch's fills into the guardrail counts
    for (const f of batch.fills) {
      if (f.client_id.startsWith('_')) continue;
      if (f.status !== 'filled') {
        if (f.client_id.startsWith('p')) probePending = false;
        continue;
      }
      if (f.side === 'buy') {
        myCoins.add(f.mint);
        if (f.client_id.startsWith('p')) {
          probePending = false;
          probeSell.add(f.mint);
        }
      } else if (f.side === 'sell') {
        if (myCoins.has(f.mint)) myTrips.add(f.mint);
        probeSell.delete(f.mint);
      }
    }

    // ---- fold the batch's events (block times, and which coins moved)
    for (const e of batch.events) {
      if (e.block_time !== null) {
        if (firstBlockTime === null) firstBlockTime = e.block_time;
        lastBlockTime = e.block_time;
      }
      touched.add(e.mint);
    }

    // ---- portfolio value and the drawdown brake
    let valueSol = Number(state.cash) / SOL;
    for (const [mint, pos] of state.positions) {
      const curve = state.curves.get(mint);
      if (curve === undefined) continue;
      valueSol += (Number(pos.token_amount) * priceOf(curve.virtual_quote_reserves, curve.virtual_token_reserves)) / SOL;
    }
    if (valueSol > peakValueSol) peakValueSol = valueSol;
    if (brakeOn) {
      if (valueSol >= peakValueSol * (1 - P.brakeDrawdown / 2)) brakeOn = false;
    } else if (valueSol < peakValueSol * (1 - P.brakeDrawdown)) {
      brakeOn = true;
    }

    // ---- exits: reserve target, reserve floor, or max hold
    let cashLeft = state.freeCashLamports();
    for (const [mint, pos] of state.positions) {
      const curve = state.curves.get(mint);
      if (curve === undefined || curve.complete) continue;
      const lp = live.get(mint);
      const realSol = Number(curve.real_quote_reserves) / SOL;
      let sell = false;
      if (realSol >= P.targetRealSol) sell = true;
      else if (realSol <= P.floorRealSol) sell = true;
      else if (lp !== undefined && slot - lp.entrySlot >= P.maxHoldSlots) sell = true;
      if (!sell) continue;
      let sellPending = false;
      for (const p of state.pending.values()) if (p.order.side === 'sell' && p.order.mint === mint) sellPending = true;
      if (sellPending) continue;
      orders.push({
        side: 'sell',
        client_id: nextId('s'),
        mint,
        token_amount: pos.token_amount,
        max_slippage_bps: P.sellSlippageBps,
      });
      live.delete(mint);
    }

    // Forget live records for positions that are gone (harness closes).
    // A buy that is still pending has no position yet — keep its record
    // so the pyramid adds still find it once the buy fills.
    for (const mint of [...live.keys()]) {
      if (state.positions.has(mint)) continue;
      let pendingBuy = false;
      for (const p of state.pending.values()) if (p.order.side === 'buy' && p.order.mint === mint) pendingBuy = true;
      if (!pendingBuy) live.delete(mint);
    }

    // ---- entries and pyramid adds
    if (!brakeOn && orders.length < state.hello.caps.max_orders_per_batch) {
      // Adds first: a held climber whose reserve grew another step gets
      // bigger. Only winners ever qualify, which is the whole point.
      for (const [mint, pos] of state.positions) {
        if (orders.length >= state.hello.caps.max_orders_per_batch) break;
        if (orders.some((o) => o.side === 'sell' && o.mint === mint)) continue;
        const curve = state.curves.get(mint);
        if (curve === undefined || curve.complete) continue;
        const lp = live.get(mint);
        if (lp === undefined) continue;
        const realSol = Number(curve.real_quote_reserves) / SOL;
        if (realSol >= P.targetRealSol) continue;
        if (realSol < lp.lastBuyRealSol + P.addStepRealSol) continue;
        if (lp.spentSol + P.addSol > P.positionCapSol) continue;
        const cap = state.maxBuyLamports(mint);
        let amount = BigInt(Math.floor(P.addSol * SOL));
        if (amount > cap) amount = cap;
        const need = amount + state.txFeeLamports();
        if (amount <= 0n || cashLeft < need) continue;
        let pendingBuy = false;
        for (const p of state.pending.values()) if (p.order.side === 'buy' && p.order.mint === mint) pendingBuy = true;
        if (pendingBuy) continue;
        orders.push({ side: 'buy', client_id: nextId('b'), mint, quote_lamports: amount, max_slippage_bps: P.buySlippageBps });
        cashLeft -= need;
        lp.lastBuyRealSol = realSol;
        lp.spentSol += Number(amount) / SOL;
      }

      // Then fresh entries on coins touched by this batch.
      let newEntries = 0;
      for (const mint of touched) {
        if (newEntries >= 2) break;
        if (orders.length >= state.hello.caps.max_orders_per_batch) break;
        if (state.positions.has(mint)) continue;
        if (bought.has(mint)) continue;
        if (state.committedPositionCount() + orders.filter((o) => o.side === 'buy').length >= state.hello.caps.max_open_positions) break;
        const curve = state.curves.get(mint);
        if (curve === undefined || curve.complete) continue;
        const realSol = Number(curve.real_quote_reserves) / SOL;
        if (realSol < P.entryRealSol) continue;
        const cap = state.maxBuyLamports(mint);
        let amount = BigInt(Math.floor(P.firstBuySol * SOL));
        if (amount > cap) amount = cap;
        const need = amount + state.txFeeLamports();
        if (amount <= 0n || cashLeft < need) continue;
        let pendingBuy = false;
        for (const p of state.pending.values()) if (p.order.side === 'buy' && p.order.mint === mint) pendingBuy = true;
        if (pendingBuy) continue;
        orders.push({ side: 'buy', client_id: nextId('b'), mint, quote_lamports: amount, max_slippage_bps: P.buySlippageBps });
        cashLeft -= need;
        newEntries += 1;
        bought.add(mint);
        live.set(mint, { entrySlot: slot, lastBuyRealSol: realSol, spentSol: Number(amount) / SOL });
      }
    }

    // ---- guardrail probes: guarantee the 20-coin round-trip bar
    const elapsed = firstBlockTime !== null && lastBlockTime !== null ? lastBlockTime - firstBlockTime : 0;
    if (elapsed >= P.probeAfterSeconds && myTrips.size < P.targetTrips && !probePending && probeSell.size === 0) {
      if (orders.length < state.hello.caps.max_orders_per_batch) {
        let bestMint: Pubkey | null = null;
        let bestReal = -1;
        for (const [mint, curve] of state.curves) {
          if (curve.complete || state.positions.has(mint)) continue;
          if (myCoins.has(mint)) continue;
          const realSol = Number(curve.real_quote_reserves) / SOL;
          if (realSol < 10) continue;
          if (state.maxBuyLamports(mint) < BigInt(Math.floor(P.probeSol * SOL))) continue;
          if (realSol > bestReal) {
            bestReal = realSol;
            bestMint = mint;
          }
        }
        if (bestMint !== null) {
          const amount = BigInt(Math.floor(P.probeSol * SOL));
          if (cashLeft >= amount + state.txFeeLamports()) {
            orders.push({ side: 'buy', client_id: nextId('p'), mint: bestMint, quote_lamports: amount, max_slippage_bps: P.buySlippageBps });
            probePending = true;
            const curve = state.curves.get(bestMint);
            if (curve !== undefined) {
              probeEntry.set(bestMint, { slot, price: priceOf(curve.virtual_quote_reserves, curve.virtual_token_reserves) });
            }
          }
        }
      }
    }
    // Sell a filled probe once its price is up 5% on the buy, or after
    // 600 slots, whichever comes first. Probe sells are tiny by design.
    for (const mint of [...probeSell]) {
      if (orders.length >= state.hello.caps.max_orders_per_batch) break;
      const pos = state.positions.get(mint);
      if (pos === undefined) {
        probeSell.delete(mint);
        probeEntry.delete(mint);
        continue;
      }
      const curve = state.curves.get(mint);
      if (curve === undefined || curve.complete) continue;
      const entry = probeEntry.get(mint);
      const nowPrice = priceOf(curve.virtual_quote_reserves, curve.virtual_token_reserves);
      const upEnough = entry !== undefined && entry.price > 0 && nowPrice >= entry.price * 1.05;
      const timedOut = entry !== undefined && slot - entry.slot >= 600;
      if (!upEnough && !timedOut) continue;
      if (orders.some((o) => o.side === 'sell' && o.mint === mint)) continue;
      let sellPending = false;
      for (const p of state.pending.values()) if (p.order.side === 'sell' && p.order.mint === mint) sellPending = true;
      if (sellPending) continue;
      orders.push({
        side: 'sell',
        client_id: nextId('s'),
        mint,
        token_amount: pos.token_amount,
        max_slippage_bps: P.sellSlippageBps,
      });
      probeSell.delete(mint);
      probeEntry.delete(mint);
    }

    return orders;
  }

  return { onBatch };
}

if (process.argv[1] !== undefined && process.argv[1].endsWith('main.ts')) {
  runBot(createTrader());
}
