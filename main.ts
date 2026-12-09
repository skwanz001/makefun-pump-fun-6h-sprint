// Entrypoint bot pump.fun 6h paper sprint (harness agent-fun/replay/v2).
//
// Bot ini hanya merangkai strategi (strategy.ts) dengan shim vendor
// (vendor/makefun-bot.ts): shim yang membaca hello / batch / done dari
// stdin dan menulis orders ke stdout. Semua keputusan beli/jual hidup di
// PumpSprintStrategy.decide, yang dipanggil sekali per batch.
//
// hello datang sekali sebelum batch pertama, tiap batch membawa events,
// marks, fills, dan account terbaru, dan done menutup replay. Tanpa jam,
// tanpa acak: deterministik penuh, dua eksekusi = log aksi yang sama.

import { runBot } from './vendor/makefun-bot.ts';
import type { Batch, BotState, Done, OrderInput } from './vendor/makefun-bot.ts';
import { PumpSprintStrategy } from './strategy.ts';

const strategy = new PumpSprintStrategy();

await runBot({
  onHello(_state: BotState): void {
    // hello: modal, caps, dan latency dibaca strategi dari state.hello
    // saat batch pertama diproses; tidak ada order di sini.
  },
  onBatch(state: BotState, batch: Batch): OrderInput[] {
    // Satu batch = satu slot: strategi memutuskan orders untuk slot ini.
    return strategy.decide(state, batch);
  },
  onDone(_state: BotState, _done: Done): void {
    // done: replay selesai, posisi sudah di-flatten harness; tidak ada order.
  },
});
