import { mkdtemp, mkdir, symlink, writeFile } from 'node:fs/promises';
import os from 'node:os';
import path from 'node:path';
import { describe, expect, it } from 'vitest';
import { resolveInside, tailFile } from '../../apps/agent/src/fsutil';
import { verifySignature, redact } from '../../apps/agent/src/server';
import { resolveBinary } from '../../apps/agent/src/exec';
import { hashPassword, verifyPassword, randomServicePassword } from '../../apps/api/src/lib/password';
import { createHmac } from 'node:crypto';
import { agentSigningPayload, servicePasswordSchema } from '@dogpanel/shared';

describe('resolveInside (anti path traversal)', async () => {
  const root = await mkdtemp(path.join(os.tmpdir(), 'dp-fs-'));
  const outside = await mkdtemp(path.join(os.tmpdir(), 'dp-out-'));
  await mkdir(path.join(root, 'public'));
  await writeFile(path.join(outside, 'secret'), 'x');
  await symlink(outside, path.join(root, 'public', 'escape'));
  await symlink(path.join(outside, 'secret'), path.join(root, 'public', 'link-secret'));

  it('permite rutas internas', async () => {
    expect(await resolveInside(root, 'public/nuevo.txt')).toBe(path.join(await import('node:fs/promises').then((f) => f.realpath(root)), 'public/nuevo.txt'));
  });
  it('bloquea ../', async () => {
    await expect(resolveInside(root, '../etc/passwd')).rejects.toThrow();
    await expect(resolveInside(root, 'public/../../x')).rejects.toThrow();
  });
  it('bloquea rutas absolutas', async () => {
    await expect(resolveInside(root, '/etc/passwd')).rejects.toThrow();
  });
  it('bloquea escapes por enlaces simbólicos', async () => {
    await expect(resolveInside(root, 'public/escape/secret')).rejects.toThrow();
    await expect(resolveInside(root, 'public/link-secret')).rejects.toThrow();
  });
});

describe('tailFile', () => {
  it('devuelve las últimas líneas', async () => {
    const d = await mkdtemp(path.join(os.tmpdir(), 'dp-tail-'));
    const f = path.join(d, 'log');
    await writeFile(f, Array.from({ length: 100 }, (_, i) => `l${i}`).join('\n') + '\n');
    expect(await tailFile(f, 3)).toEqual(['l97', 'l98', 'l99']);
  });
});

describe('firma HMAC', () => {
  const secret = 'a'.repeat(64);
  it('verifica firmas válidas y rechaza alteradas', () => {
    const sig = createHmac('sha256', secret).update(agentSigningPayload('1', 'n', '{"a":1}')).digest('hex');
    expect(verifySignature(secret, '1', 'n', '{"a":1}', sig)).toBe(true);
    expect(verifySignature(secret, '1', 'n', '{"a":2}', sig)).toBe(false);
    expect(verifySignature(secret, '2', 'n', '{"a":1}', sig)).toBe(false);
    expect(verifySignature('b'.repeat(64), '1', 'n', '{"a":1}', sig)).toBe(false);
    expect(verifySignature(secret, '1', 'n', '{"a":1}', 'zz')).toBe(false);
  });
  it('redacta secretos en la auditoría', () => {
    expect(redact({ username: 'x', password: 'p', nested: { contentBase64: 'AAAA' } })).toEqual({ username: 'x', password: '[REDACTADO]', nested: { contentBase64: '[REDACTADO]' } });
  });
});

describe('ejecutor', () => {
  it('solo resuelve binarios de la lista blanca', () => {
    expect(() => resolveBinary('bash')).toThrow();
    expect(() => resolveBinary('sh')).toThrow();
    expect(() => resolveBinary('rm')).toThrow();
    expect(() => resolveBinary('../../bin/sh')).toThrow();
  });
});

describe('hash de contraseñas (scrypt)', () => {
  it('hash y verificación', async () => {
    const h = await hashPassword('Clave-Muy-Segura-1');
    expect(h.startsWith('scrypt$32768$8$1$')).toBe(true);
    expect(h).not.toContain('Clave-Muy-Segura-1');
    expect(await verifyPassword('Clave-Muy-Segura-1', h)).toBe(true);
    expect(await verifyPassword('Clave-Muy-Segura-2', h)).toBe(false);
    expect(await verifyPassword('x', 'md5$abc')).toBe(false);
  });
  it('sal aleatoria', async () => {
    expect(await hashPassword('Igual-Clave-123!')).not.toBe(await hashPassword('Igual-Clave-123!'));
  });
  it('contraseñas generadas cumplen el esquema', () => {
    for (let i = 0; i < 50; i++) expect(servicePasswordSchema.safeParse(randomServicePassword()).success).toBe(true);
  });
});
