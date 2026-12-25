import { describe, expect, it } from 'vitest';
import { phpSettingsSchema, renderAppUnit, renderNetguard, renderNginxVhost, renderPhpConfig, renderPhpUnit, renderSlice, siteSpecSchema, sliceName, type SiteSpec } from '@dogpanel/shared';

const accountLimits = { slice: sliceName('11111111-2222-4333-8444-555555555555'), cpuPercent: 50, memoryMb: 256, tasks: 512 };

const base = (over: Partial<SiteSpec> = {}): SiteSpec =>
  siteSpecSchema.parse({ slug: 'ejemplo-com', domain: 'ejemplo.com', type: 'static', docRoot: 'public', ...over });

describe('generación de vhosts', () => {
  it('estático', () => {
    const c = renderNginxVhost(base(), { siteDir: '/var/www/dogpanel/ejemplo-com' });
    expect(c).toContain('server_name ejemplo.com;');
    expect(c).toContain('disable_symlinks if_not_owner from=/var/www/dogpanel/ejemplo-com;');
    expect(c).toContain('root /var/www/dogpanel/ejemplo-com/public;');
    expect(c).toContain('try_files $uri $uri/ =404;');
    expect(c).toContain('/.well-known/acme-challenge/');
    expect(c).not.toContain('443');
  });
  it('PHP usa el socket del pool', () => {
    const c = renderNginxVhost(base({ type: 'php', phpVersion: '8.3' }), { siteDir: '/s', phpFpmSocket: '/run/php/dogpanel-x.sock' });
    expect(c).toContain('fastcgi_pass unix:/run/php/dogpanel-x.sock;');
  });
  it('WordPress bloquea xmlrpc y PHP en uploads', () => {
    const c = renderNginxVhost(base({ type: 'wordpress' }), { siteDir: '/s' });
    expect(c).toContain('location = /xmlrpc.php');
    expect(c).toContain('wp-content/uploads');
  });
  it('Node hace proxy al puerto local', () => {
    const c = renderNginxVhost(base({ type: 'node', appPort: 3005, appCommand: 'node server.js' }), { siteDir: '/s' });
    expect(c).toContain('proxy_pass http://127.0.0.1:3005;');
  });
  it('SSL con redirección', () => {
    const c = renderNginxVhost(base({ aliases: ['www.ejemplo.com'], ssl: { certPath: '/etc/letsencrypt/live/ejemplo.com/fullchain.pem', keyPath: '/etc/letsencrypt/live/ejemplo.com/privkey.pem' } }), {
      siteDir: '/s',
    });
    expect(c).toContain('listen 443 ssl http2;');
    expect(c).toContain('return 301 https://$host$request_uri;');
    expect(c).toContain('server_name ejemplo.com www.ejemplo.com;');
  });
  it('rechaza especificaciones con inyección', () => {
    expect(() => renderNginxVhost({ ...base(), domain: 'a.com; include /etc/shadow' } as SiteSpec, { siteDir: '/s' })).toThrow();
    expect(() => renderNginxVhost({ ...base(), docRoot: '../../etc' } as SiteSpec, { siteDir: '/s' })).toThrow();
    expect(() => renderNginxVhost({ ...base(), docRoot: 'public;\n}' } as SiteSpec, { siteDir: '/s' })).toThrow();
  });
});

describe('pool PHP-FPM y unidad systemd', () => {
  it('PHP propio del sitio, con su usuario y sus límites', () => {
    const o = {
      slug: 'x', user: 'dp_x', siteDir: '/var/www/dogpanel/x', binary: '/usr/sbin/php-fpm8.3', configFile: '/etc/dogpanel/php/x.conf',
      maxChildren: 5, settings: { memoryLimitMb: 256, uploadMaxMb: 32 }, account: accountLimits, readOnly: false,
    };
    const c = renderPhpConfig(o);
    expect(c).toContain('open_basedir] = /var/www/dogpanel/x/');
    expect(c).toContain('disable_functions');
    expect(c).toContain('memory_limit] = 256M');
    expect(c).toContain('post_max_size] = 32M');
    const u = renderPhpUnit(o);
    expect(u).toContain('User=dp_x');
    expect(u).toContain(`Slice=${accountLimits.slice}`);
    expect(u).toContain('ProtectProc=invisible');
    expect(renderPhpUnit({ ...o, readOnly: true })).toContain('ReadWritePaths=/var/www/dogpanel/x/tmp\n');
    expect(() => phpSettingsSchema.parse({ memoryLimitMb: 999999 })).toThrow();
    expect(() => phpSettingsSchema.parse({ timezone: 'x\nphp_value[a]=1' })).toThrow();
  });
  it('límites de cuenta y reglas de puertos entre clientes', () => {
    expect(renderSlice(accountLimits)).toContain('CPUQuota=50%');
    expect(renderSlice(accountLimits)).toContain('MemoryMax=256M');
    const rules = renderNetguard([{ port: 10000, uid: 1001 }], 33);
    expect(rules).toContain('tcp dport 10000 meta skuid != { 0, 33, 1001 } reject');
    expect(rules).toContain('tcp sport 10000 meta skuid != { 0, 33, 1001 } drop');
    expect(rules).toContain('iifname != "lo" tcp dport 10000 drop');
  });
  it('unidad de app endurecida', () => {
    const u = renderAppUnit({ slug: 'x', domain: 'x.com', user: 'dp_x', workDir: '/var/www/dogpanel/x/app', command: 'npm start', port: 3000, memoryMaxMb: 512 });
    expect(u).toContain('User=dp_x');
    expect(u).toContain('ExecStart=/usr/lib/dogpanel/app-run /var/www/dogpanel/x/app/.env /usr/bin/env npm start');
    // systemd (root) no debe leer .env: seguiría enlaces simbólicos hacia otros clientes.
    expect(u).not.toContain('EnvironmentFile');
    expect(u).toContain('NoNewPrivileges=true');
    expect(u).not.toContain('/..');
    expect(u).toContain('ReadWritePaths=/var/www/dogpanel/x\n');
    expect(u).toContain('StandardOutput=append:/var/www/dogpanel/x/logs/app.log');
    expect(u).toContain('Environment=HOME=/var/www/dogpanel/x/tmp');
    expect(u).toContain('Environment=PYTHONUNBUFFERED=1');
    expect(() => renderAppUnit({ slug: 'x', domain: 'x.com', user: 'dp_x', workDir: '/w', command: 'node a; id', port: 3000, memoryMaxMb: 1 })).toThrow();
  });
});
