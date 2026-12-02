import test from 'node:test';
import assert from 'node:assert/strict';
import { auditLogRow } from '../src/auditLogRow.js';

test('an entry without IP is still written, with NULL, and the missing column is named', () => {
  const { valores, faltantes } = auditLogRow({ userId: 3, userEmail: 'ana@example.com', action: 'GET', requestPath: '/ficha', statusCode: 200, ipAddress: undefined });
  assert.equal(valores.length, 9);
  assert.ok(valores.every((valor) => valor !== undefined));
  assert.equal(valores[7], null);
  assert.deepEqual(faltantes, ['ip_address']);
});

test('a complete entry keeps its values in column order', () => {
  const { valores, faltantes } = auditLogRow({
    userId: 3, userEmail: 'ana@example.com', action: 'POST', requestPath: '/x', statusCode: 302, ipAddress: '203.0.113.9',
    registro: 'Línea 1', cambios: 'a → b', details: { metodo: 'POST' },
  });
  assert.deepEqual(faltantes, []);
  assert.deepEqual(valores.slice(0, 8), [3, 'ana@example.com', 'POST', '/x', 302, 'Línea 1', 'a → b', '203.0.113.9']);
  assert.equal(JSON.parse(valores[8]).metodo, 'POST');
});
