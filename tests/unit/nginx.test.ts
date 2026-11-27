import { describe, expect, it } from 'vitest';
import { renderAppUnit, renderNginxVhost, renderPhpFpmPool, siteSpecSchema, type SiteSpec } from '@dogpanel/shared';

const base = (over: Partial<SiteSpec> = {}): SiteSpec =>
  siteSpecSchema.parse({ slug: 'ejemplo-com', domain: 'ejemplo.com', type: 'static', docRoot: 'public', ...over });

describe('generación de vhosts', () => {
  it('estático', () => {
    const c = renderNginxVhost(base(), { siteDir: '/var/www/dogpanel/ejemplo-com' });
    expect(c).toContain('server_name ejemplo.com;');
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
  it('pool con open_basedir y usuario del sitio', () => {
    const p = renderPhpFpmPool({ slug: 'x', user: 'dp_x', listenSocket: '/run/php/dogpanel-x.sock', listenOwner: 'www-data', siteDir: '/var/www/dogpanel/x', maxChildren: 5 });
    expect(p).toContain('user = dp_x');
    expect(p).toContain('open_basedir] = /var/www/dogpanel/x/');
    expect(p).toContain('disable_functions');
  });
  it('unidad de app endurecida', () => {
    const u = renderAppUnit({ slug: 'x', domain: 'x.com', user: 'dp_x', workDir: '/var/www/dogpanel/x/app', command: 'npm start', port: 3000, memoryMaxMb: 512 });
    expect(u).toContain('User=dp_x');
    expect(u).toContain('ExecStart=/usr/bin/env npm start');
    expect(u).toContain('NoNewPrivileges=true');
    expect(() => renderAppUnit({ slug: 'x', domain: 'x.com', user: 'dp_x', workDir: '/w', command: 'node a; id', port: 3000, memoryMaxMb: 1 })).toThrow();
  });
});
