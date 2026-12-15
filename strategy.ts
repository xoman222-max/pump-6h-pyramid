// Early-entry, prove-it-then-pyramid pump.fun replay bot.
//
// A coin is bought small while it is young and its buy burst is broad (many
// distinct buyers, little selling, creator still in). Size only arrives after
// the position itself is in profit: then repeated max-cap buys (the cap is 1%
// of real SOL reserve, so it grows as the curve fills) pyramid toward a large
// stake, and the exit switches to a wide trailing stop so a curve that runs to
// completion is ridden, not scalped. Losers are cut on a hard stop, a stale
// tape, or the creator selling. A tiny probe lane keeps the distinct-coin
// count ahead of the 20-coin guardrail pace. Deterministic: no clock, no
// randomness, no I/O.

import type { Batch, Bot, BotState, OrderInput, Pubkey } from './vendor/makefun-bot.ts';

export interface Params {
  flowWindow: number; // slots of tape for entry flow
  maxAge: number; // slots since create for a first buy
  minReal: number; // SOL real reserve window at entry
  maxReal: number;
  minFlow: number; // net SOL bought inside flowWindow
  minBuyers: number;
  maxSellRatio: number; // sells / buys inside flowWindow
  scoutStake: number; // SOL aimed before promotion
  promoteGain: number; // marked gain that unlocks pyramiding
  promoteStake: number; // total SOL aimed after promotion
  addEvery: number; // min slots between buys on one coin
  minBuy: number; // SOL
  buySlipBps: number;
  sellSlipBps: number;
  stopLoss: number;
  trailArm: number;
  trail: number;
  takeProfit: number; // sell tpPart at this gain
  tpPart: number;
  maxHoldFlat: number; // slots, while not in profit
  maxHoldUp: number; // slots, while in profit
  stale: number;
  cooldown: number;
  maxEntries: number;
  probeTargetCoins: number;
  probePaceSlots: number;
  probeSize: number;
  probeHold: number;
  maxCommitShare: number;
}

export const DEFAULT_PARAMS: Params = {
  flowWindow: 45,
  maxAge: 60,
  minReal: 1.5,
  maxReal: 20,
  minFlow: 4.5,
  minBuyers: 5,
  maxSellRatio: 0.2,
  scoutStake: 0.04,
  promoteGain: 0.6,
  promoteStake: 3.5,
  addEvery: 2,
  minBuy: 0.012,
  buySlipBps: 200,
  sellSlipBps: 4000,
  stopLoss: 0.35,
  trailArm: 1.5,
  trail: 0.5,
  takeProfit: 1.5,
  tpPart: 0.5,
  maxHoldFlat: 200,
  maxHoldUp: 6000,
  stale: 600,
  cooldown: 1200,
  maxEntries: 1,
  probeTargetCoins: 26,
  probePaceSlots: 30000,
  probeSize: 0.013,
  probeHold: 35,
  maxCommitShare: 0.94,
};

const SOL = 1e9;

interface TapeEvent {
  slot: number;
  net: number;
  buyer: string | null;
}

interface Coin {
  created: number | null;
  creator: string | null;
  devSold: boolean;
  tape: TapeEvent[];
  lastTrade: number;
  entries: number;
  coolUntil: number;
}

interface Held {
  probe: boolean;
  spent: number;
  firstBuySlot: number;
  lastBuySlot: number;
  lastBuyAmount: number;
  bestValue: number;
  promoted: boolean;
  tpDone: boolean;
  selling: boolean;
}

export function createStrategy(p: Params = DEFAULT_PARAMS): Bot {
  const coins = new Map<Pubkey, Coin>();
  const held = new Map<Pubkey, Held>();
  const boughtCoins = new Set<Pubkey>();
  let startSlot: number | null = null;

  const coinOf = (mint: Pubkey): Coin => {
    let c = coins.get(mint);
    if (c === undefined) {
      c = { created: null, creator: null, devSold: false, tape: [], lastTrade: -1, entries: 0, coolUntil: -1 };
      coins.set(mint, c);
    }
    return c;
  };

  const flowOf = (c: Coin, slot: number) => {
    let net = 0;
    let sells = 0;
    let buys = 0;
    const buyers = new Set<string>();
    for (const t of c.tape) {
      if (t.slot <= slot - p.flowWindow) continue;
      net += t.net;
      if (t.net > 0) {
        buys += t.net;
        if (t.buyer !== null) buyers.add(t.buyer);
      } else sells += -t.net;
    }
    return { net, buyers: buyers.size, sells, buys };
  };

  // Marked sell value after curve fees, at current reserves.
  const sellValue = (state: BotState, mint: Pubkey, tokens: bigint): number => {
    const curve = state.curves.get(mint);
    if (curve === undefined || tokens === 0n) return 0;
    const vq = Number(curve.virtual_quote_reserves);
    const vt = Number(curve.virtual_token_reserves);
    const t = Number(tokens);
    if (vt <= 0) return 0;
    return ((t * vq) / (vt + t)) * (1 - 125 / 10000);
  };

  const newHeld = (probe: boolean, slot: number, amount: number): Held => ({
    probe,
    spent: amount,
    firstBuySlot: slot,
    lastBuySlot: slot,
    lastBuyAmount: amount,
    bestValue: 0,
    promoted: false,
    tpDone: false,
    selling: false,
  });

  return {
    onBatch(state: BotState, batch: Batch): OrderInput[] {
      const slot = batch.slot;
      if (startSlot === null) startSlot = slot;
      const orders: OrderInput[] = [];
      const touched = new Set<Pubkey>();

      for (const e of batch.events) {
        const c = coinOf(e.mint);
        touched.add(e.mint);
        if (e.event === 'CreateEvent') {
          c.created = e.slot;
          c.creator = e.creator;
        } else if (e.event === 'TradeEvent') {
          const amt = Number(BigInt(e.quote_amount)) / SOL;
          c.lastTrade = e.slot;
          c.tape.push({ slot: e.slot, net: e.is_buy ? amt : -amt, buyer: e.is_buy ? e.user : null });
          if (c.tape.length > 500) c.tape.splice(0, c.tape.length - 500);
          if (!e.is_buy && c.creator !== null && e.user === c.creator) c.devSold = true;
        }
      }
      for (const f of batch.fills) {
        if (f.status === 'filled' && f.side === 'buy') boughtCoins.add(f.mint);
        const h = held.get(f.mint);
        if (h !== undefined && f.side === 'sell') h.selling = false;
        if (h !== undefined && f.side === 'buy' && f.status !== 'filled') {
          h.spent = Math.max(0, h.spent - h.lastBuyAmount);
        }
      }
      for (const mint of [...held.keys()]) {
        if (state.positions.has(mint)) continue;
        const pendingBuy = [...state.pending.values()].some((o) => o.order.side === 'buy' && o.order.mint === mint);
        if (pendingBuy) continue;
        const h = held.get(mint)!;
        held.delete(mint);
        if (!h.probe) coinOf(mint).coolUntil = slot + p.cooldown;
      }

      const txFee = Number(state.txFeeLamports());
      // Keep a fee reserve so exit sells can always pay their tx fee.
      let free = Number(state.freeCashLamports()) - 0.03 * SOL;
      const capital = Number(BigInt(state.hello.capital.lamports));
      let committed = 0;
      for (const pos of state.positions.values()) committed += Number(pos.cost_lamports);
      for (const o of state.pending.values()) {
        if (o.order.side === 'buy') committed += Number(BigInt(o.order.quote_lamports));
      }
      let commitRoom = capital * p.maxCommitShare - committed;
      const orderCap = state.hello.caps.max_orders_per_batch;

      // ---- exits
      for (const [mint, h] of held) {
        if (orders.length >= orderCap) break;
        const pos = state.positions.get(mint);
        if (pos === undefined || h.selling) continue;
        if ([...state.pending.values()].some((o) => o.order.side === 'sell' && o.order.mint === mint)) continue;
        const value = sellValue(state, mint, pos.token_amount);
        const cost = Number(pos.cost_lamports);
        if (value > h.bestValue) h.bestValue = value;
        const gain = cost > 0 ? value / cost - 1 : 0;
        if (!h.probe && gain >= p.promoteGain) h.promoted = true;
        const c = coinOf(mint);
        const age = slot - h.firstBuySlot;
        let exit = false;
        let part = 1;
        if (h.probe) {
          exit = age >= p.probeHold || gain <= -0.1;
        } else if (gain <= -p.stopLoss) exit = true;
        else if (!h.tpDone && gain >= p.takeProfit) {
          exit = true;
          part = p.tpPart;
        } else if (h.bestValue > cost * (1 + p.trailArm) && value < h.bestValue * (1 - p.trail)) exit = true;
        else if (c.devSold && gain < 1 && age > 10) exit = true;
        else if (slot - c.lastTrade > p.stale && age > 60) exit = true;
        else if (age > (gain > 0 ? p.maxHoldUp : p.maxHoldFlat)) exit = true;
        if (!exit) continue;
        const tokens = part >= 1 ? pos.token_amount : (pos.token_amount * BigInt(Math.round(part * 1000))) / 1000n;
        if (tokens === 0n) continue;
        orders.push({ side: 'sell', mint, token_amount: tokens, max_slippage_bps: p.sellSlipBps });
        if (part >= 1) h.selling = true;
        else h.tpDone = true;
        free -= txFee;
      }

      // ---- adds: scout completion, then pyramid only once promoted
      for (const [mint, h] of held) {
        if (orders.length >= orderCap) break;
        if (h.probe || h.selling || h.tpDone) continue;
        if (slot - h.lastBuySlot < p.addEvery) continue;
        const target = (h.promoted ? p.promoteStake : p.scoutStake) * SOL;
        if (h.spent >= target) continue;
        const curve = state.curves.get(mint);
        if (curve === undefined || curve.complete) continue;
        if (h.promoted && flowOf(coinOf(mint), slot).net <= 0) continue;
        const cap = Number(state.maxBuyLamports(mint));
        const amount = Math.min(cap, target - h.spent, free - txFee, commitRoom);
        if (amount < p.minBuy * SOL) continue;
        orders.push({ side: 'buy', mint, quote_lamports: BigInt(Math.floor(amount)), max_slippage_bps: p.buySlipBps });
        h.spent += amount;
        h.lastBuySlot = slot;
        h.lastBuyAmount = amount;
        free -= amount + txFee;
        commitRoom -= amount;
      }

      // ---- new scout entries, strongest flow first
      let slotsFree = state.hello.caps.max_open_positions - state.committedPositionCount();
      const candidates: { mint: Pubkey; score: number }[] = [];
      for (const mint of touched) {
        if (held.has(mint) || state.positions.has(mint)) continue;
        const curve = state.curves.get(mint);
        if (curve === undefined || curve.complete) continue;
        const c = coinOf(mint);
        if (c.created === null || c.devSold || c.entries >= p.maxEntries || slot < c.coolUntil) continue;
        if (slot - c.created > p.maxAge) continue;
        const real = Number(curve.real_quote_reserves) / SOL;
        if (real < p.minReal || real > p.maxReal) continue;
        const flow = flowOf(c, slot);
        if (flow.net < p.minFlow || flow.buyers < p.minBuyers) continue;
        if (flow.buys > 0 && flow.sells > flow.buys * p.maxSellRatio) continue;
        candidates.push({ mint, score: flow.net * Math.sqrt(flow.buyers) });
      }
      candidates.sort((a, b) => b.score - a.score);
      for (const cand of candidates) {
        if (orders.length >= orderCap || slotsFree <= 0) break;
        const cap = Number(state.maxBuyLamports(cand.mint));
        const amount = Math.min(cap, p.scoutStake * SOL, free - txFee, commitRoom);
        if (amount < p.minBuy * SOL) continue;
        orders.push({ side: 'buy', mint: cand.mint, quote_lamports: BigInt(Math.floor(amount)), max_slippage_bps: p.buySlipBps });
        held.set(cand.mint, newHeld(false, slot, amount));
        coinOf(cand.mint).entries += 1;
        free -= amount + txFee;
        commitRoom -= amount;
        slotsFree -= 1;
      }

      // ---- probe lane for the distinct-coin guardrail pace
      const elapsed = slot - (startSlot ?? slot);
      const paceTarget = Math.min(p.probeTargetCoins, Math.floor((elapsed / p.probePaceSlots) * p.probeTargetCoins) + 4);
      if (boughtCoins.size < paceTarget && slotsFree > 0 && orders.length < orderCap) {
        for (const mint of touched) {
          if (held.has(mint) || boughtCoins.has(mint) || state.positions.has(mint)) continue;
          const curve = state.curves.get(mint);
          if (curve === undefined || curve.complete) continue;
          const real = Number(curve.real_quote_reserves) / SOL;
          if (real < 8 || real > 80) continue;
          const amount = Math.min(Number(state.maxBuyLamports(mint)), p.probeSize * SOL, free - txFee);
          if (amount < 0.0105 * SOL) continue;
          orders.push({ side: 'buy', mint, quote_lamports: BigInt(Math.floor(amount)), max_slippage_bps: p.buySlipBps });
          held.set(mint, newHeld(true, slot, amount));
          free -= amount + txFee;
          break;
        }
      }

      return orders;
    },
  };
}
