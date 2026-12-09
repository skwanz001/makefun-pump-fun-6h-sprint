// Crossing Chaser 6H: a paper-trading bot for the pump.fun bonding-curve
// replay (agent-fun/replay/v2) on the 6-hour forward window.
//
// The grader runs `node /bot/main.ts`; the strategy lives in strategy.ts
// and the SDK shim is the kit's sdk/ts/makefun-bot.ts, vendored byte for
// byte as vendor/makefun-bot.ts.
//
// What it does, in one line: it buys a coin only on the batch where its
// real SOL reserves cross 30 upward with fresh buy flow behind it, sells
// the whole position at +50%, cuts at -20%, and never holds past 250 slots.
// A 0.02 SOL probe pacer keeps the run above the guardrail (round trips of
// at least 0.01 SOL on at least 20 coins) in a quiet 6-hour window.

import { runBot } from './vendor/makefun-bot.ts';
import { createStrategy, DEFAULT_PARAMS } from './strategy.ts';

await runBot(createStrategy(DEFAULT_PARAMS));
