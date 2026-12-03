import { readFileSync } from 'node:fs';
import net from 'node:net';
import path from 'node:path';
import tls from 'node:tls';

/**
 * A test-only, self-signed leaf certificate (CN localhost, SAN 127.0.0.1 and localhost, CA:FALSE, valid 2026 to 2126)
 * and its key. One pair serves as the fake server's certificate, the trust anchor that verifies it and the client
 * certificate; being no CA, it cannot sign anything else even if someone trusted it.
 */
const FIXTURES = path.join(import.meta.dirname, '..', 'fixtures', 'tls');
export const TLS_CERT_PATH = path.join(FIXTURES, 'cert.pem');
export const TLS_KEY_PATH = path.join(FIXTURES, 'key.pem');
const cert = readFileSync(TLS_CERT_PATH);
const key = readFileSync(TLS_KEY_PATH);

const SSL_REQUEST_CODE = 80_877_103;
const CANCEL_REQUEST_CODE = 80_877_102;

/** The backend key data the fake server hands every connection. */
export const BACKEND_PID = 4321;
export const BACKEND_SECRET = 8765;

/** A CancelRequest the server received, and how it arrived. */
export interface ReceivedCancel {
  processID: number;
  secretKey: number;
  tls: boolean;
  /** The SNI name the client sent, if any. */
  servername: string | undefined;
  /** The ALPN protocol agreed on, if any. */
  alpnProtocol: string | undefined;
}

export interface FakePostgresOptions {
  /**
   * How the server accepts TLS: `none` answers an SSLRequest with `N`, `postgres` answers it with `S` and upgrades,
   * `direct` starts TLS at once (offering ALPN `postgresql`).
   */
  tls: 'none' | 'postgres' | 'direct';
  /** Require and verify a client certificate: the fixture certificate. */
  requireClientCert?: boolean;
  /** Listen on this Unix socket path instead of a TCP port on 127.0.0.1. */
  socketPath?: string;
}

export interface FakePostgres {
  /** The TCP port, or 0 when listening on a socket path. */
  port: number;
  /** Every CancelRequest received so far. */
  cancels: ReceivedCancel[];
  /** How many SSLRequests the server received, whatever it answered. */
  readonly sslRequests: number;
  close: () => Promise<void>;
}

function message(type: string, body: Buffer): Buffer {
  const header = Buffer.alloc(5);
  header.write(type, 0, 'latin1');
  header.writeInt32BE(body.length + 4, 1);
  return Buffer.concat([header, body]);
}

/** AuthenticationOk, BackendKeyData and ReadyForQuery: what pg needs to finish connecting. */
function startupReply(): Buffer {
  const auth = Buffer.alloc(4);
  const keyData = Buffer.alloc(8);
  keyData.writeInt32BE(BACKEND_PID, 0);
  keyData.writeInt32BE(BACKEND_SECRET, 4);
  return Buffer.concat([message('R', auth), message('K', keyData), message('Z', Buffer.from('I'))]);
}

function tlsOptions(requireClientCert: boolean): tls.TlsOptions {
  return { key, cert, ca: [cert], requestCert: requireClientCert, rejectUnauthorized: requireClientCert };
}

function stringOrUndefined(value: unknown): string | undefined {
  return typeof value === 'string' ? value : undefined;
}

/**
 * A Postgres server that speaks only the startup phase: SSLRequest, StartupMessage (answered without authentication)
 * and CancelRequest, which it records and then closes the connection.
 */
export async function startFakePostgres(options: FakePostgresOptions): Promise<FakePostgres> {
  const cancels: ReceivedCancel[] = [];
  let sslRequests = 0;
  const sockets = new Set<net.Socket>();
  const requireClientCert = options.requireClientCert === true;

  const serve = (socket: net.Socket, secure: tls.TLSSocket | undefined): void => {
    let buffered = Buffer.alloc(0);
    let started = false;
    const onData = (chunk: Buffer): void => {
      if (started) {
        return;
      }
      buffered = Buffer.concat([buffered, chunk]);
      if (buffered.length < 8 || buffered.length < buffered.readInt32BE(0)) {
        return;
      }
      const length = buffered.readInt32BE(0);
      const code = buffered.readInt32BE(4);
      // Postgres drops a connection whose SSLRequest or CancelRequest declares any other length.
      if ((code === SSL_REQUEST_CODE && length !== 8) || (code === CANCEL_REQUEST_CODE && length !== 16)) {
        socket.destroy();
        return;
      }
      if (code === SSL_REQUEST_CODE && secure === undefined) {
        sslRequests += 1;
        if (options.tls !== 'postgres') {
          buffered = Buffer.alloc(0);
          socket.write('N');
          return;
        }
        socket.off('data', onData);
        socket.write('S');
        const upgraded = new tls.TLSSocket(socket, { isServer: true, ...tlsOptions(requireClientCert) });
        upgraded.on('error', () => {
          // A client that rejects the certificate aborts the handshake; the test reads that from `cancels`.
        });
        serve(upgraded, upgraded);
        return;
      }
      if (code === CANCEL_REQUEST_CODE) {
        cancels.push({
          processID: buffered.readInt32BE(8),
          secretKey: buffered.readInt32BE(12),
          tls: secure !== undefined,
          servername: stringOrUndefined(secure?.servername),
          alpnProtocol: stringOrUndefined(secure?.alpnProtocol),
        });
        socket.end();
        return;
      }
      started = true;
      socket.write(startupReply());
    };
    socket.on('data', onData);
  };

  const track = (socket: net.Socket): void => {
    sockets.add(socket);
    socket.on('error', () => {
      // Clients may reset the connection; nothing to report.
    });
    socket.once('close', () => {
      sockets.delete(socket);
    });
  };
  const server =
    options.tls === 'direct'
      ? tls.createServer({ ...tlsOptions(requireClientCert), ALPNProtocols: ['postgresql'] }, (socket) => {
          track(socket);
          serve(socket, socket);
        })
      : net.createServer((socket) => {
          track(socket);
          serve(socket, undefined);
        });
  server.on('tlsClientError', () => {
    // A rejected handshake on the direct server; the test reads that from `cancels`.
  });

  await new Promise<void>((resolve, reject) => {
    server.once('error', reject);
    if (options.socketPath === undefined) {
      server.listen(0, '127.0.0.1', resolve);
    } else {
      server.listen(options.socketPath, resolve);
    }
  });
  const address = server.address();
  return {
    port: address !== null && typeof address === 'object' ? address.port : 0,
    cancels,
    get sslRequests() {
      return sslRequests;
    },
    close: async () => {
      for (const socket of sockets) {
        socket.destroy();
      }
      await new Promise<void>((resolve) => {
        server.close(() => {
          resolve();
        });
      });
    },
  };
}
