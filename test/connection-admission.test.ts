import assert from 'node:assert/strict';
import { once } from 'node:events';
import { Server, Socket } from 'node:net';
import { test } from 'node:test';
import { ConnectionAdmission } from '../src/main/connection-admission';

void test('pending connections expire and yield to later arrivals without evicting an authorized connection', async (t) => {
  t.mock.timers.enable({ apis: ['setTimeout'] });
  const server = new Server();
  const admission = new ConnectionAdmission(server, 1);
  function accept(port?: number, address = '127.0.0.1'): Socket {
    const socket = new Socket();
    Object.defineProperties(socket, { remotePort: { value: port }, remoteAddress: { value: address } });
    server.emit('connection', socket);
    return socket;
  }
  assert.equal(admission.admit(new Socket()), false);
  const invalid = accept();
  assert.equal(invalid.destroyed, true);
  assert.equal(admission.admit(invalid), false);
  const active = accept(1);
  assert.equal(admission.admit(active), true);
  assert.equal(admission.admit(active), true);
  const first = accept(2);
  const next = accept(1, '127.0.0.2');
  assert.equal(first.destroyed, true);
  assert.equal(admission.admit(first), false);
  assert.equal(admission.admit(next), false);
  t.mock.timers.tick(3000);
  assert.equal(active.destroyed, false);
  assert.equal(next.destroyed, true);
  await once(next, 'close');
  const released = once(active, 'close');
  active.destroy();
  await released;
  const fresh = accept(3);
  assert.equal(admission.admit(fresh), true);
  fresh.destroy();
});
