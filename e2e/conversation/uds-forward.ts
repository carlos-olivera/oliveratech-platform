import { connect, createServer } from 'node:net';

/**
 * TCP (inside the sandbox namespace) ↔ unix socket (shared volume) byte pipe: how the agents worker reaches
 * the llm-gateway without any IP route out of the sandbox. TLS stays end to end (the gateway terminates it
 * with a sandbox certificate for llm-gateway.sandbox.test).
 */
const [listen, socketPath] = process.argv.slice(2);
if (!listen || !socketPath) {
  console.error('usage: uds-forward <host:port> <socket>');
  process.exit(2);
}
const [host, port] = listen.split(':') as [string, string];
createServer((client) => {
  const up = connect(socketPath);
  client.pipe(up);
  up.pipe(client);
  up.on('error', () => client.destroy());
  client.on('error', () => up.destroy());
}).listen(Number(port), host, () => console.error(`uds-forward ${listen} → ${socketPath}`));
