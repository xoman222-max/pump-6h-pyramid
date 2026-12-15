// Entry point: ride/burst/probe lanes from strategy.ts, run by the grader as
// `node main.ts`. See README.md for the lane rules.
import { runBot } from './vendor/makefun-bot.ts';
import { createStrategy } from './strategy.ts';

await runBot(createStrategy());
