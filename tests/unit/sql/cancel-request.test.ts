import { mkdtempSync, rmSync } from 'node:fs';
import type { Socket } from 'node:net';
import { createServer as createNetServer } from 'node:net';
import { tmpdir } from 'node:os';
import path from 'node:path';

import { expect, test } from 'vitest';

import type { CancelTarget } from '../../../src/sql/sql-driver.ts';
import { createPoolFactory, sendCancelRequest } from '../../../src/sql/sql-driver.ts';
import type { FakePostgres, FakePostgresOptions } from '../../support/fake-postgres.ts';
import {
  BACKEND_PID,
  BACKEND_SECRET,
  startFakePostgres,
  TLS_CERT_PATH,
  TLS_KEY_PATH,
} from '../../support/fake-postgres.ts';

const VERIFIED_TLS = `sslmode=verify-full&sslrootcert=${encodeURIComponent(TLS_CERT_PATH)}`;
const CLIENT_CERT = `sslcert=${encodeURIComponent(TLS_CERT_PATH)}&sslkey=${encodeURIComponent(TLS_KEY_PATH)}`;

/** Connects a real pg pool to a fake server with the given query string, cancels on that connection and closes both. */
async function cancelThroughPool(serverOptions: FakePostgresOptions, query: string): Promise<FakePostgres> {
  const server = await startFakePostgres(serverOptions);
  const pool = createPoolFactory()(`postgresql://user:pass@127.0.0.1:${server.port}/db${query ? `?${query}` : ''}`);
  try {
    const client = await pool.connect();
    await client.cancel();
    client.release(true);
    return server;
  } finally {
    await pool.end();
    await server.close();
  }
}

const sentByThisBackend = { processID: BACKEND_PID, secretKey: BACKEND_SECRET };

test('a cancel on a plain connection reaches the server in the clear with the backend key', async () => {
  const server = await cancelThroughPool({ tls: 'none' }, '');
  expect(server.cancels).toEqual([
    { ...sentByThisBackend, tls: false, servername: undefined, alpnProtocol: undefined },
  ]);
});

test('a cancel on a verified TLS connection goes over TLS, verified with its CA, without SNI for an IP host', async () => {
  const server = await cancelThroughPool({ tls: 'postgres' }, VERIFIED_TLS);
  expect(server.cancels).toEqual([{ ...sentByThisBackend, tls: true, servername: undefined, alpnProtocol: undefined }]);
});

test('a cancel on a TLS connection with a client certificate presents that certificate', async () => {
  const server = await cancelThroughPool(
    { tls: 'postgres', requireClientCert: true },
    `${VERIFIED_TLS}&${CLIENT_CERT}`
  );
  expect(server.cancels).toEqual([{ ...sentByThisBackend, tls: true, servername: undefined, alpnProtocol: undefined }]);
});

test('a cancel on a direct-TLS connection goes over TLS with ALPN postgresql', async () => {
  const server = await cancelThroughPool({ tls: 'direct' }, `${VERIFIED_TLS}&sslnegotiation=direct`);
  expect(server.cancels).toEqual([
    { ...sentByThisBackend, tls: true, servername: undefined, alpnProtocol: 'postgresql' },
  ]);
});

test('a cancel to a server whose certificate fails verification never sends the backend key', async () => {
  const server = await startFakePostgres({ tls: 'postgres' });
  try {
    // TLS options without a CA verify against the system CAs, which reject the self-signed fixture certificate.
    await sendCancelRequest({
      host: '127.0.0.1',
      port: server.port,
      ...sentByThisBackend,
      ssl: {},
      sslNegotiation: 'postgres',
    });
    expect({ sslRequests: server.sslRequests, cancels: server.cancels }).toEqual({ sslRequests: 1, cancels: [] });
  } finally {
    await server.close();
  }
});

// Node treats a socket path as a named pipe on Windows, so the Unix socket case runs on Linux and macOS only.
test.skipIf(process.platform === 'win32')(
  'a cancel over a Unix socket is sent in the clear even with TLS options',
  async () => {
    const directory = mkdtempSync(path.join(tmpdir(), 'pg-cancel-'));
    let server: FakePostgres | undefined;
    try {
      server = await startFakePostgres({ tls: 'none', socketPath: path.join(directory, '.s.PGSQL.5432') });
      await sendCancelRequest({
        host: directory,
        port: 5432,
        ...sentByThisBackend,
        ssl: { rejectUnauthorized: false },
        sslNegotiation: 'postgres',
      });
      expect(server.cancels).toEqual([
        { ...sentByThisBackend, tls: false, servername: undefined, alpnProtocol: undefined },
      ]);
    } finally {
      await server?.close();
      rmSync(directory, { recursive: true, force: true });
    }
  }
);

/**
 * Sends a cancel request for backend 1234 (key 5678) to a local TCP server and returns every byte the server received
 * on that connection; `onFirstData` is how the server answers the first bytes.
 */
async function bytesReceivedByCancel(
  ssl: CancelTarget['ssl'],
  sslNegotiation: CancelTarget['sslNegotiation'],
  onFirstData?: (socket: Socket) => void
): Promise<Buffer> {
  let received: Promise<Buffer> = Promise.resolve(Buffer.alloc(0));
  const server = createNetServer((socket) => {
    const chunks: Buffer[] = [];
    received = new Promise((resolve) => {
      socket.on('data', (chunk: Buffer) => {
        chunks.push(chunk);
        if (chunks.length === 1) {
          onFirstData?.(socket);
        }
      });
      socket.on('error', () => {
        // A server that drops the connection may see it reset; the bytes received so far still count.
      });
      socket.on('close', () => {
        resolve(Buffer.concat(chunks));
      });
    });
  });
  await new Promise<void>((resolve) => {
    server.listen(0, '127.0.0.1', resolve);
  });
  const address = server.address();
  if (address === null || typeof address === 'string') {
    throw new Error('expected a TCP address');
  }
  try {
    await sendCancelRequest({
      host: '127.0.0.1',
      port: address.port,
      processID: 1234,
      secretKey: 5678,
      ssl,
      sslNegotiation,
    });
    return await received;
  } finally {
    await new Promise<void>((resolve) => {
      server.close(() => {
        resolve();
      });
    });
  }
}

test('a cancel on a TLS connection asks for TLS first and never sends the backend key when it is refused', async () => {
  const received = await bytesReceivedByCancel({ rejectUnauthorized: false }, 'postgres', (socket) => {
    socket.write('N');
  });
  expect(received.toString('hex')).toBe('0000000804d2162f');
});

test('a cancel on a TLS connection is not sent when the reply to its SSLRequest carries more than S', async () => {
  const received = await bytesReceivedByCancel({ rejectUnauthorized: false }, 'postgres', (socket) => {
    socket.write('Sx');
  });
  expect(received.toString('hex')).toBe('0000000804d2162f');
});
