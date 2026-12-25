// Entry point: the grader runs `node main.ts` and speaks agent-fun/replay/v2
// over stdin/stdout. All decisions live in strategy.ts; vendor/makefun-bot.ts
// is the kit SDK shim, copied unchanged.

import { runBot } from './vendor/makefun-bot.ts';
import { createStrategy, DEFAULT_PARAMS } from './strategy.ts';

await runBot(createStrategy(DEFAULT_PARAMS));
