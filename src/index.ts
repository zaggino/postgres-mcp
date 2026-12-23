#!/usr/bin/env node
import { errorMessage } from './errors.ts';
import { log } from './log.ts';
import { main } from './main.ts';

main(process.argv.slice(2)).catch((error: unknown) => {
  log('ERROR', errorMessage(error));
  process.exit(1);
});
