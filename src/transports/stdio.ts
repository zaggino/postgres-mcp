import { StdioServerTransport } from '@modelcontextprotocol/sdk/server/stdio.js';

import { errorMessage } from '../errors.ts';
import { log } from '../log.ts';
import type { ServerFactory } from './types.ts';

export async function runStdio(createMcpServer: ServerFactory, onClientGone: () => void): Promise<void> {
  const server = createMcpServer();
  let closing = false;
  const handleClientGone = () => {
    if (closing) {
      return;
    }
    closing = true;
    onClientGone();
  };
  // StdioServerTransport does not report stdin EOF through onclose.
  server.server.onclose = handleClientGone;
  process.stdin.once('end', handleClientGone);
  process.stdin.once('close', handleClientGone);
  // StdioServerTransport writes replies with no stdout error listener, so a reply to a client that closed stdout (EPIPE)
  // would crash the process past shutdown. `on`, not `once`: a later write fails the same way while shutdown runs.
  process.stdout.on('error', (error) => {
    if (!closing) {
      log('WARNING', `Cannot write to stdout: ${errorMessage(error)}`);
    }
    handleClientGone();
  });
  await server.connect(new StdioServerTransport());
}
