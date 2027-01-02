import { createHmac, randomBytes } from 'node:crypto';
import { existsSync, readFileSync } from 'node:fs';
import http from 'node:http';
import path from 'node:path';
import { afterAll, beforeAll, describe, expect, it } from 'vitest';
import { agentSigningPayload } from '@dogpanel/shared';
import { startAgent } from './helpers';

let ag: Awaited<ReturnType<typeof startAgent>>;
beforeAll(async () => {
  ag = await startAgent();
});
afterAll(async () => ag?.close());

function raw(body: string, headers: Record<string, string>): Promise<{ status: number; json: { ok: boolean; error?: { code: string } } }> {
  return new Promise((resolve, reject) => {
    const req = http.request({ socketPath: ag.config.socketPath, path: '/v1/action', method: 'POST', headers: { 'content-type': 'application/json', ...headers } }, (res) => {
      let d = '';
      res.on('data', (c) => (d += c));
      res.on('end', () => resolve({ status: res.statusCode ?? 0, json: JSON.parse(d) }));
    });
    req.on('error', reject);
    req.end(body);
  });
}

function signed(body: string, secret = ag.config.secret, ts = String(Date.now()), nonce = randomBytes(16).toString('hex')) {
  return { 'x-dp-timestamp': ts, 'x-dp-nonce': nonce, 'x-dp-signature': createHmac('sha256', secret).update(agentSigningPayload(ts, nonce, body)).digest('hex') };
}

describe('autenticación del agente', () => {
  const body = JSON.stringify({ action: 'agent.ping', params: {}, requestId: 'r1' });
  it('acepta peticiones firmadas', async () => {
    const r = await raw(body, signed(body));
    expect(r.status).toBe(200);
    expect(r.json.ok).toBe(true);
  });
  it('rechaza firma inválida', async () => {
    expect((await raw(body, signed(body, 'x'.repeat(64)))).status).toBe(401);
  });
  it('rechaza peticiones sin firma', async () => {
    expect((await raw(body, {})).status).toBe(401);
  });
  it('rechaza marcas de tiempo antiguas', async () => {
    expect((await raw(body, signed(body, ag.config.secret, String(Date.now() - 120_000)))).status).toBe(401);
  });
  it('rechaza repeticiones (replay)', async () => {
    const h = signed(body);
    expect((await raw(body, h)).status).toBe(200);
    const again = await raw(body, h);
    expect(again.status).toBe(401);
    expect(again.json.error?.code).toBe('REPLAY');
  });
  it('rechaza acciones no permitidas', async () => {
    const b = JSON.stringify({ action: 'system.exec', params: { cmd: 'id' }, requestId: 'x' });
    const r = await raw(b, signed(b));
    expect(r.status).toBe(403);
    expect(r.json.error?.code).toBe('ACTION_NOT_ALLOWED');
  });
  it('valida parámetros', async () => {
    const b = JSON.stringify({ action: 'services.control', params: { name: 'nginx;reboot', action: 'stop' }, requestId: 'x' });
    expect((await raw(b, signed(b))).status).toBe(422);
  });
});

describe('acciones (sandbox)', () => {
  it('métricas e información del sistema', async () => {
    const m = await ag.client.call<{ memory: { total: number }; cpu: { cores: number } }>('system.metrics', {});
    expect(m.memory.total).toBeGreaterThan(0);
    expect(m.cpu.cores).toBeGreaterThan(0);
    const info = await ag.client.call<{ agentMode: string }>('system.info', {});
    expect(info.agentMode).toBe('sandbox');
  });

  it('servicios fuera de la lista blanca son rechazados', async () => {
    await expect(ag.client.call('services.control', { name: 'evil', action: 'stop' })).rejects.toMatchObject({ code: 'SERVICE_NOT_ALLOWED' });
    await expect(ag.client.call('services.control', { name: 'dogpanel-agent', action: 'stop' })).rejects.toMatchObject({ code: 'SERVICE_PROTECTED' });
    await expect(ag.client.call('services.control', { name: 'ssh', action: 'stop' })).rejects.toMatchObject({ code: 'SERVICE_PROTECTED' });
  });

  it('crea un sitio: carpetas, vhost y pool PHP', async () => {
    await ag.client.call('sites.apply', { spec: { slug: 'demo-test', domain: 'demo.test', type: 'php', docRoot: 'public', phpVersion: '8.3' }, welcome: true });
    const site = path.join(ag.config.sitesRoot, 'demo-test');
    expect(existsSync(path.join(site, 'public/index.html'))).toBe(true);
    const vhost = readFileSync(path.join(ag.config.sandboxDir, 'etc/nginx/dogpanel/sites/demo-test.conf'), 'utf8');
    expect(vhost).toContain('server_name demo.test;');
    const unit = readFileSync(path.join(ag.config.sandboxDir, 'etc/systemd/system/dogpanel-php-demo-test.service'), 'utf8');
    expect(unit).toContain('User=dp_demo_test');
    expect(readFileSync(path.join(ag.config.sandboxDir, 'etc/dogpanel/php/demo-test.conf'), 'utf8')).toContain('open_basedir');
    expect(ag.exec.log.some((l) => l.cmd === 'systemctl' && l.args.includes('nginx.service'))).toBe(true);
  });

  it('transfiere archivos por tramos a través del agente', async () => {
    const id = 'b'.repeat(32);
    const part = (text: string, done: boolean) =>
      ag.client.call('files.write', { slug: 'demo-test', path: 'public/tramos.txt', contentBase64: Buffer.from(text).toString('base64'), overwrite: true, part: { id, done } });
    await part('primero-', false);
    await part('segundo', true);
    const read = async (offset: number, length: number) => {
      const r = await ag.client.call<{ size: number; contentBase64: string }>('files.read', { slug: 'demo-test', path: 'public/tramos.txt', offset, length });
      return [r.size, Buffer.from(r.contentBase64, 'base64').toString()];
    };
    expect(await read(0, 8)).toEqual([15, 'primero-']);
    expect(await read(8, 8)).toEqual([15, 'segundo']);
    await ag.client.call('files.delete', { slug: 'demo-test', path: 'public/tramos.txt' });
  });

  it('administrador de archivos confinado', async () => {
    const write = (p: string) => ag.client.call('files.write', { slug: 'demo-test', path: p, contentBase64: Buffer.from('hola').toString('base64'), overwrite: true });
    await write('public/a.txt');
    const r = await ag.client.call<{ contentBase64: string }>('files.read', { slug: 'demo-test', path: 'public/a.txt' });
    expect(Buffer.from(r.contentBase64, 'base64').toString()).toBe('hola');
    await expect(write('../../../../etc/x')).rejects.toBeTruthy();
    await expect(ag.client.call('files.delete', { slug: 'demo-test', path: 'public' })).rejects.toMatchObject({ code: 'PROTECTED' });
    await ag.client.call('files.mkdir', { slug: 'demo-test', path: 'public/sub' });
    await ag.client.call('files.rename', { slug: 'demo-test', path: 'public/a.txt', newName: 'b.txt' });
    const list = await ag.client.call<{ entries: Array<{ name: string }> }>('files.list', { slug: 'demo-test', path: 'public' });
    expect(list.entries.map((e) => e.name).sort()).toEqual(['b.txt', 'index.html', 'sub']);
    await ag.client.call('files.chmod', { slug: 'demo-test', path: 'public/b.txt', mode: '600' });
    await expect(ag.client.call('files.chmod', { slug: 'demo-test', path: 'public/b.txt', mode: '777' })).rejects.toBeTruthy();
  });

  it('backup completo: crear, verificar, detectar alteración y restaurar', async () => {
    const id = 'bk-00000001';
    const b = await ag.client.call<{ sha256: string; filePath: string }>('backup.create', { id, slug: 'demo-test', databases: [], includeFiles: true });
    expect(b.sha256).toMatch(/^[a-f0-9]{64}$/);
    expect((await ag.client.call<{ ok: boolean }>('backup.verify', { id, sha256: b.sha256 })).ok).toBe(true);
    expect((await ag.client.call<{ ok: boolean }>('backup.verify', { id, sha256: 'f'.repeat(64) })).ok).toBe(false);
    // Borrar un archivo y restaurarlo desde el backup.
    await ag.client.call('files.delete', { slug: 'demo-test', path: 'public/b.txt' });
    await ag.client.call('backup.restore', { id, sha256: b.sha256, slug: 'demo-test', restoreFiles: true, restoreDatabases: false });
    expect(existsSync(path.join(ag.config.sitesRoot, 'demo-test/public/b.txt'))).toBe(true);
    await expect(ag.client.call('backup.restore', { id, sha256: b.sha256, slug: 'otro-sitio', restoreFiles: true, restoreDatabases: false })).rejects.toMatchObject({
      code: 'SLUG_MISMATCH',
    });
  });

  it('cron: genera cron.d sin root y con scripts protegidos', async () => {
    const id = '11111111-2222-4333-8444-555555555555';
    await ag.client.call('cron.sync', { jobs: [{ id, slug: 'demo-test', schedule: '*/5 * * * *', command: 'php artisan schedule:run', enabled: true }] });
    const cron = readFileSync(path.join(ag.config.sandboxDir, 'etc/cron.d/dogpanel-jobs'), 'utf8');
    // root solo arranca la unidad; la tarea corre como el usuario del sitio.
    expect(cron).toContain(`*/5 * * * * root systemctl start --no-block dogpanel-cron-${id}.service`);
    const unit = readFileSync(path.join(ag.config.sandboxDir, `etc/systemd/system/dogpanel-cron-${id}.service`), 'utf8');
    expect(unit).toContain('User=dp_demo_test');
    expect(unit).toContain('ProtectProc=invisible');
    expect(unit).not.toContain('User=root');
    const script = readFileSync(path.join(ag.config.sandboxDir, `etc/dogpanel/cron/${id}.sh`), 'utf8');
    expect(script).toContain('php artisan schedule:run');
  });

  it('logs: solo fuentes permitidas', async () => {
    await expect(ag.client.call('logs.read', { source: 'site:demo-test:../../etc', lines: 10 })).rejects.toBeTruthy();
    await expect(ag.client.call('logs.read', { source: 'random', lines: 10 })).rejects.toMatchObject({ code: 'LOG_NOT_ALLOWED' });
    const r = await ag.client.call<{ lines: string[] }>('logs.read', { source: 'panel:agent', lines: 50 });
    expect(r.lines.some((l) => l.includes('sites.apply'))).toBe(true);
    // La auditoría no contiene contenido de archivos.
    expect(r.lines.join('\n')).not.toContain(Buffer.from('hola').toString('base64'));
  });

  it('elimina el sitio', async () => {
    await ag.client.call('sites.remove', { slug: 'demo-test', deleteFiles: true });
    expect(existsSync(path.join(ag.config.sitesRoot, 'demo-test'))).toBe(false);
  });
});
