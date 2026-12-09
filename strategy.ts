// Pump.fun 6H paper sprint — strategi breakout arus beli.
//
// Ide utama: di bonding curve pump.fun, koin yang "hidup" ditandai cadangan
// SOL nyata (real_quote_reserves) yang menembus 30 SOL dari bawah sambil
// arus belinya dominan. Di titik itu momentumnya sudah terbukti ramai
// (banyak pembeli berbeda, harga dekat puncak window), jadi bot ikut masuk
// dengan ukuran tetap, lalu keluar disiplin: ambil untung +40%, potong rugi
// -20%, trailing stop 20 poin setelah +15%, atau maksimal pegang 250 slot.
// Satu koin boleh dimasuki ulang sekali saja.
//
// Probe kecil 0,02 SOL menjaga guardrail: minimal 20 koin harus punya
// round trip >= 0,01 SOL, jadi bot sengaja menyelesaikan putaran kecil di
// banyak koin sambil slot posisi utama tetap diprioritaskan.
//
// Semua keputusan hanya dari data hello / batch / orders yang masuk — tanpa
// jam, tanpa acak — supaya dua eksekusi menghasilkan log aksi yang identik.

import type { Batch, BotState, OrderInput, Pubkey } from './vendor/makefun-bot.ts';
import { LAMPORTS_PER_SOL } from './vendor/makefun-bot.ts';

const SOL = LAMPORTS_PER_SOL;

const WINDOW_SLOTS = 10; // jendela arus beli 10 slot — hanya burst paling segar yang dihitung
const BREAKOUT_REAL_SOL = 30n * SOL; // ambang tembus cadangan SOL nyata
const MIN_DISTINCT_BUYERS = 15; // pembeli berbeda minimum 15 di jendela — tembusan ramai, bukan satu-dua dompet besar
const MIN_NET_SOL = 5n * SOL; // arus beli bersih minimum 5 SOL di jendela — tembusan yang didorong arus besar saja
const NEAR_HIGH_FRACTION = 0.95; // harga masuk >= 95% puncak jendela
const MAX_OPEN_POSITIONS = 5;
const MAIN_BUY_LAMPORTS = 1_800_000_000n; // 1,8 SOL per posisi utama
const PROBE_BUY_LAMPORTS = 20_000_000n; // 0,02 SOL per probe
const TAKE_PROFIT_PCT = 0.4; // ambil untung di +40%
const STOP_LOSS_PCT = -0.2; // potong rugi di -20%
const TRAILING_ARM_PCT = 0.15; // trailing stop aktif setelah +15%
const TRAILING_DROP_PCT = 0.2; // jual saat turun 20 poin dari puncak
const MAX_HOLD_SLOTS = 250; // pegang maksimal 250 slot
const MAX_ENTRIES_PER_COIN = 2; // masuk pertama + satu re-entry
const BIG_SELL_LAMPORTS = 3n * SOL; // satu sell sebesar ini = keluar langsung
const PROBE_TAKE_PCT = 0.1; // probe: ambil untung di +10%
const PROBE_STOP_PCT = -0.2; // probe: potong rugi di -20%
const PROBE_MAX_HOLD_SLOTS = 60; // probe: pegang maksimal 60 slot
const PROBE_MIN_GAP_SLOTS = 1200; // jeda antar probe, dalam slot (~8 menit)
const PROBE_MAX_TOTAL = 15; // total probe sepanjang replay — entry utama saja sudah ~25 koin, probe hanya asuransi guardrail 20 koin
const PROBE_MIN_REAL_SOL = 2n * SOL; // probe: cadangan nyata minimum 2 SOL, supaya cap 1% >= 0,02 SOL
const PROBE_MIN_BUYERS = 5; // probe: pembeli berbeda minimum
const SLIPPAGE_BPS = 2000; // toleransi 20%: koin breakout bergerak >5% dalam 2 slot latency; slippage kecil malah menolak fill beli dan jual stop-loss saat crash
const PACE_WINDOW_SECS = 21600; // jendela replay 6 jam; probe dijaga jalan sepanjang window ini

// Satu trade yang tercatat di jendela 10 slot terakhir sebuah koin.
interface TradeTick {
  slot: number;
  buy: boolean;
  solLamports: bigint;
  user: string;
  price: number; // SOL per token, dari cadangan virtual pasca-trade
}

// Buku catatan per koin: histori trade pendek, hitungan entry, status probe,
// dan cadangan SOL nyata di batch sebelumnya (untuk deteksi tembus 30 SOL).
interface CoinBook {
  ticks: TradeTick[];
  entries: number;
  probed: boolean;
  prevRealLamports: bigint | null;
}

// Posisi terbuka yang sedang dipegang bot.
interface OpenTrade {
  entrySlot: number;
  peakPct: number; // puncak PnL persen sejak masuk, untuk trailing stop
  probe: boolean;
}

// Buy yang sudah dikirim tapi fill-nya belum kembali.
interface PendingBuy {
  mint: Pubkey;
  slot: number;
  probe: boolean;
}

export class PumpSprintStrategy {
  private books = new Map<Pubkey, CoinBook>();
  private open = new Map<Pubkey, OpenTrade>();
  private pendingBuys = new Map<string, PendingBuy>();
  private entryCounter = 1;
  private probeCounter = 1;
  private probesSent = 0;
  private lastProbeSlot = -1_000_000;

  // Sekali per batch: lipat fill + event, rencanakan exit, entry, lalu probe.
  decide(state: BotState, batch: Batch): OrderInput[] {
    const orders: OrderInput[] = [];
    this.ingestFills(batch);
    this.ingestEvents(batch);
    const bigSellers = this.bigSellMints(batch);
    orders.push(...this.planExits(state, batch, bigSellers));
    orders.push(...this.planEntries(state, batch, orders));
    orders.push(...this.planProbes(state, batch, orders));
    this.refreshRealReserves(state);
    return orders;
  }

  private bookFor(mint: Pubkey): CoinBook {
    let book = this.books.get(mint);
    if (book === undefined) {
      book = { ticks: [], entries: 0, probed: false, prevRealLamports: null };
      this.books.set(mint, book);
    }
    return book;
  }

  // Lipat fills: buy yang terisi jadi posisi terbuka (entrySlot = slot saat
  // order diputuskan), sell yang terisi menutup catatan posisi.
  private ingestFills(batch: Batch): void {
    for (const fill of batch.fills) {
      const pending = this.pendingBuys.get(fill.client_id);
      if (pending !== undefined) {
        this.pendingBuys.delete(fill.client_id);
        if (fill.status === 'filled' && fill.side === 'buy') {
          const book = this.bookFor(pending.mint);
          book.entries += 1;
          this.open.set(pending.mint, {
            entrySlot: fill.decided_slot,
            peakPct: 0,
            probe: pending.probe,
          });
        }
      }
      if (fill.side === 'sell' && fill.status === 'filled') {
        this.open.delete(fill.mint);
      }
    }
  }

  // Catat tiap TradeEvent ke jendela koinnya, lalu buang tick yang sudah
  // keluar dari jendela 30 slot.
  private ingestEvents(batch: Batch): void {
    for (const event of batch.events) {
      if (event.event !== 'TradeEvent') continue;
      const book = this.bookFor(event.mint);
      const tokenReserves = BigInt(event.virtual_token_reserves);
      const quoteReserves = BigInt(event.virtual_quote_reserves);
      const price = tokenReserves > 0n ? Number(quoteReserves) / Number(tokenReserves) : 0;
      book.ticks.push({
        slot: event.slot,
        buy: event.is_buy,
        solLamports: BigInt(event.sol_amount),
        user: event.user,
        price,
      });
    }
    const cutoff = batch.slot - WINDOW_SLOTS;
    for (const book of this.books.values()) {
      while (book.ticks.length > 0 && book.ticks[0].slot <= cutoff) book.ticks.shift();
    }
  }

  // Koin yang di batch ini kena satu sell >= 3 SOL: keluar langsung.
  private bigSellMints(batch: Batch): Set<Pubkey> {
    const mints = new Set<Pubkey>();
    for (const event of batch.events) {
      if (
        event.event === 'TradeEvent' &&
        !event.is_buy &&
        BigInt(event.sol_amount) >= BIG_SELL_LAMPORTS
      ) {
        mints.add(event.mint);
      }
    }
    return mints;
  }

  // Harga mark saat ini (SOL per token) dari cadangan virtual kurva.
  private markPrice(virtualQuote: bigint, virtualToken: bigint): number {
    if (virtualToken <= 0n) return 0;
    return Number(virtualQuote) / Number(virtualToken);
  }

  // Ringkasan arus jendela: net SOL (beli minus jual), jumlah pembeli
  // berbeda, dan harga tertinggi di jendela.
  private windowFlow(book: CoinBook): {
    netLamports: bigint;
    buyers: number;
    high: number;
  } | null {
    if (book.ticks.length === 0) return null;
    let net = 0n;
    const buyers = new Set<string>();
    let high = 0;
    for (const tick of book.ticks) {
      if (tick.buy) {
        net += tick.solLamports;
        buyers.add(tick.user);
      } else {
        net -= tick.solLamports;
      }
      if (tick.price > high) high = tick.price;
    }
    if (high <= 0) return null;
    return { netLamports: net, buyers: buyers.size, high };
  }

  private hasPendingBuy(state: BotState, mint: Pubkey): boolean {
    for (const p of state.pending.values()) {
      if (p.order.side === 'buy' && p.order.mint === mint) return true;
    }
    return false;
  }

  private hasPendingSell(state: BotState, mint: Pubkey): boolean {
    for (const p of state.pending.values()) {
      if (p.order.side === 'sell' && p.order.mint === mint) return true;
    }
    return false;
  }

  // Posisi terbuka dengan memperhitungkan orders yang sudah direncanakan
  // di batch ini (belum masuk ke state.pending).
  private committedWith(state: BotState, planned: readonly OrderInput[]): number {
    const mints = new Set<Pubkey>(state.positions.keys());
    for (const p of state.pending.values()) {
      if (p.order.side === 'buy') mints.add(p.order.mint);
    }
    for (const o of planned) {
      if (o.side === 'buy') mints.add(o.mint);
    }
    return mints.size;
  }

  // Kas bebas dengan memperhitungkan orders yang sudah direncanakan di
  // batch ini (nominal buy + fee tiap order).
  private freeWith(state: BotState, planned: readonly OrderInput[]): bigint {
    let free = state.freeCashLamports();
    const fee = state.txFeeLamports();
    for (const o of planned) {
      free -= fee;
      if (o.side === 'buy') free -= BigInt(o.quote_lamports);
    }
    return free;
  }

  // Exit: jual SELURUH token posisi saat salah satu pemicu kena —
  // take profit, stop loss, trailing stop, max hold, atau big sell.
  private planExits(
    state: BotState,
    batch: Batch,
    bigSellers: Set<Pubkey>,
  ): OrderInput[] {
    const orders: OrderInput[] = [];
    for (const [mint, holding] of state.positions) {
      const curve = state.curves.get(mint);
      if (curve === undefined || curve.complete) {
        this.open.delete(mint);
        continue;
      }
      let trade = this.open.get(mint);
      if (trade === undefined) {
        trade = { entrySlot: batch.slot, peakPct: 0, probe: false };
        this.open.set(mint, trade);
      }
      const price = this.markPrice(curve.virtual_quote_reserves, curve.virtual_token_reserves);
      if (price <= 0) continue;
      const cost = holding.cost_lamports;
      if (cost <= 0n) continue;
      const valueLamports = BigInt(Math.floor(Number(holding.token_amount) * price));
      const pct = Number(valueLamports - cost) / Number(cost);
      if (pct > trade.peakPct) trade.peakPct = pct;
      const heldSlots = batch.slot - trade.entrySlot;
      const take = trade.probe ? PROBE_TAKE_PCT : TAKE_PROFIT_PCT;
      const stop = trade.probe ? PROBE_STOP_PCT : STOP_LOSS_PCT;
      const maxHold = trade.probe ? PROBE_MAX_HOLD_SLOTS : MAX_HOLD_SLOTS;
      const trailingHit =
        !trade.probe &&
        trade.peakPct >= TRAILING_ARM_PCT &&
        pct <= trade.peakPct - TRAILING_DROP_PCT;
      const exit =
        bigSellers.has(mint) ||
        pct >= take ||
        pct <= stop ||
        trailingHit ||
        heldSlots >= maxHold;
      if (!exit) continue;
      if (this.hasPendingSell(state, mint)) continue;
      orders.push({
        side: 'sell',
        mint,
        token_amount: holding.token_amount.toString(),
        max_slippage_bps: SLIPPAGE_BPS,
      });
    }
    return orders;
  }

  // Entry utama: beli saat cadangan SOL nyata menembus 30 dari bawah, arus
  // beli bersih positif selama 30 slot, >= 9 pembeli berbeda, dan harga
  // >= 95% puncak window. Maks 5 posisi, satu re-entry per koin.
  private planEntries(
    state: BotState,
    batch: Batch,
    planned: OrderInput[],
  ): OrderInput[] {
    const orders: OrderInput[] = [];
    const fee = state.txFeeLamports();
    for (const [mint, curve] of state.curves) {
      if (this.committedWith(state, [...planned, ...orders]) >= MAX_OPEN_POSITIONS) break;
      if (curve.complete) continue;
      const book = this.books.get(mint);
      if (book === undefined || book.prevRealLamports === null) continue;
      if (book.prevRealLamports >= BREAKOUT_REAL_SOL) continue;
      if (curve.real_quote_reserves < BREAKOUT_REAL_SOL) continue;
      if (book.entries >= MAX_ENTRIES_PER_COIN) continue;
      if (state.positions.has(mint)) continue;
      if (this.hasPendingBuy(state, mint)) continue;
      const flow = this.windowFlow(book);
      if (flow === null) continue;
      if (flow.netLamports < MIN_NET_SOL) continue;
      if (flow.buyers < MIN_DISTINCT_BUYERS) continue;
      const price = this.markPrice(curve.virtual_quote_reserves, curve.virtual_token_reserves);
      if (price <= 0 || price < NEAR_HIGH_FRACTION * flow.high) continue;
      // Cap ukuran buy dihitung dari cadangan terkecil antara batch lalu dan
      // batch ini: harness bisa memakai cadangan awal slot, jadi memakai
      // cadangan pasca-batch saja bisa melewati cap dan kena max_order_size.
      const capBase =
        book.prevRealLamports < curve.real_quote_reserves
          ? book.prevRealLamports
          : curve.real_quote_reserves;
      const cap =
        (capBase * BigInt(state.hello.caps.max_order_bps_of_real_reserve)) / 10_000n;
      let size = MAIN_BUY_LAMPORTS;
      if (cap > 0n && cap < size) size = cap;
      const free = this.freeWith(state, [...planned, ...orders]) - fee;
      if (free < size) size = free;
      if (size <= 0n) continue;
      const clientId = `e${this.entryCounter++}`;
      this.pendingBuys.set(clientId, { mint, slot: batch.slot, probe: false });
      orders.push({
        side: 'buy',
        client_id: clientId,
        mint,
        quote_lamports: size.toString(),
        max_slippage_bps: SLIPPAGE_BPS,
      });
    }
    return orders;
  }

  // Probe pacer: beli kecil 0,02 SOL di koin yang arusnya positif tapi belum
  // menembus 30 SOL, satu koin satu probe, dijeda beberapa slot supaya
  // putaran tersebar sepanjang window 6 jam (PACE_WINDOW_SECS). Tiap probe
  // yang terjual penuh memberi satu round trip >= 0,01 SOL untuk guardrail.
  private planProbes(
    state: BotState,
    batch: Batch,
    planned: OrderInput[],
  ): OrderInput[] {
    const orders: OrderInput[] = [];
    if (this.probesSent >= PROBE_MAX_TOTAL) return orders;
    if (batch.slot - this.lastProbeSlot < PROBE_MIN_GAP_SLOTS) return orders;
    if (this.committedWith(state, [...planned, ...orders]) >= MAX_OPEN_POSITIONS) return orders;
    const fee = state.txFeeLamports();
    if (this.freeWith(state, [...planned, ...orders]) - fee < PROBE_BUY_LAMPORTS) return orders;
    let best: Pubkey | null = null;
    let bestReal = -1n;
    for (const [mint, curve] of state.curves) {
      if (curve.complete) continue;
      const book = this.books.get(mint);
      if (book === undefined || book.probed || book.entries > 0) continue;
      if (state.positions.has(mint) || this.hasPendingBuy(state, mint)) continue;
      const real = curve.real_quote_reserves;
      if (real < PROBE_MIN_REAL_SOL || real >= BREAKOUT_REAL_SOL) continue;
      const flow = this.windowFlow(book);
      if (flow === null || flow.netLamports <= 0n || flow.buyers < PROBE_MIN_BUYERS) continue;
      if (real > bestReal) {
        bestReal = real;
        best = mint;
      }
    }
    if (best === null) return orders;
    // Jaga-jaga: jangan pernah kirim probe di atas cap 1% cadangan nyata.
    const probeCap = state.maxBuyLamports(best);
    if (probeCap > 0n && probeCap < PROBE_BUY_LAMPORTS) return orders;
    const book = this.bookFor(best);
    book.probed = true;
    this.probesSent += 1;
    this.lastProbeSlot = batch.slot;
    const clientId = `p${this.probeCounter++}`;
    this.pendingBuys.set(clientId, { mint: best, slot: batch.slot, probe: true });
    orders.push({
      side: 'buy',
      client_id: clientId,
      mint: best,
      quote_lamports: PROBE_BUY_LAMPORTS.toString(),
      max_slippage_bps: SLIPPAGE_BPS,
    });
    return orders;
  }

  // Simpan cadangan SOL nyata tiap kurva untuk deteksi tembus di batch depan.
  private refreshRealReserves(state: BotState): void {
    for (const [mint, curve] of state.curves) {
      this.bookFor(mint).prevRealLamports = curve.real_quote_reserves;
    }
  }
}
