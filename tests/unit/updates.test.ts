import { describe, expect, it } from 'vitest';
import { packageListSchema } from '@dogpanel/shared';
import { forbidden, parseAptSimulation, parseDnfTransaction, phpInstalls, servicesOf } from '../../apps/agent/src/handlers/updates.js';

describe('actualizaciones: lectura de APT y DNF', () => {
  it('lee la simulación de APT: actualizaciones, dependencias nuevas, origen y eliminaciones', () => {
    const r = parseAptSimulation(
      [
        'Reading package lists...',
        'Inst nginx [1.28.0-1] (1.28.0-1ubuntu0.1 Ubuntu:26.04/resolute-security [amd64])',
        'Inst libnuevo (1.0 Ubuntu:26.04/resolute-updates [amd64])',
        'Remv viejo [2.0]',
        'Conf nginx (1.28.0-1ubuntu0.1 Ubuntu:26.04/resolute-security [amd64])',
      ].join('\n'),
    );
    expect(r.upgrade).toEqual([
      { name: 'nginx', from: '1.28.0-1', to: '1.28.0-1ubuntu0.1', repo: 'Ubuntu:26.04/resolute-security' },
      { name: 'libnuevo', from: null, to: '1.0', repo: 'Ubuntu:26.04/resolute-updates' },
    ]);
    expect(r.remove).toEqual(['viejo']);
  });

  it('lee la tabla de transacción de DNF y los conflictos', () => {
    const r = parseDnfTransaction(
      [
        '================',
        ' Package      Architecture  Version        Repository   Size',
        '================',
        'Upgrading:',
        ' nginx        x86_64        2:1.26.3-2.el10  appstream   30 k',
        'Installing dependencies:',
        ' libnuevo     x86_64        1.0-1.el10       baseos      10 k',
        'Removing:',
        ' viejo        x86_64        2.0-1            @appstream  1 M',
        'Skipping packages with conflicts:',
        ' roto         x86_64        3.0-1            appstream   2 M',
        '',
        'Transaction Summary',
        '================',
        'Upgrade  1 Package',
      ].join('\n'),
    );
    expect(r.upgrade.map((c) => c.name)).toEqual(['nginx', 'libnuevo']);
    expect(r.remove).toEqual(['viejo']);
    expect(r.problems).toEqual(['Se omitiría roto 3.0-1 por conflictos']);
  });

  it('asocia cada paquete con su servicio sin mezclar versiones de PHP', () => {
    expect(servicesOf('php8.4-curl', 'debian')).toEqual(['php8.4-fpm']);
    expect(servicesOf('php83-php-fpm', 'rhel')).toEqual(['php83-php-fpm']);
    expect(servicesOf('php-mbstring', 'rhel')).toEqual(['php-fpm']);
    expect(servicesOf('mariadb-server', 'rhel')).toEqual(['mariadb']);
    expect(servicesOf('curl', 'debian')).toEqual([]);
    const installed = new Map([
      ['php8.4-fpm', '8.4.1'], ['php8.4-cli', '8.4.1'], ['php8.4-mysql', '8.4.1'], ['php8.3-fpm', '8.3.9'],
    ]);
    expect(phpInstalls(installed, 'debian')).toEqual([
      { version: '8.3', package: 'php8.3-fpm', unit: 'php8.3-fpm', extensions: 0 },
      { version: '8.4', package: 'php8.4-fpm', unit: 'php8.4-fpm', extensions: 1 },
    ]);
  });

  it('bloquea eliminaciones, versiones nuevas de PHP y saltos de versión de bases de datos', () => {
    const installed = new Map([['php-fpm', '8.3.1-1.el10'], ['mariadb-server', '3:10.11.9-1'], ['php8.3-fpm', '8.3.1']]);
    expect(forbidden([{ name: 'mariadb-server', from: '3:10.11.9-1', to: '3:10.11.11-1' }, { name: 'php-fpm', from: '8.3.1-1.el10', to: '8.3.4-1.el10' }], ['kernel-core'], installed)).toEqual([]);
    expect(forbidden([{ name: 'php8.5-fpm', from: null, to: '8.5.0' }], [], installed)[0]).toContain('versión nueva de PHP');
    expect(forbidden([{ name: 'php-fpm', from: '8.3.1-1.el10', to: '8.4.0-1.el10' }], [], installed)[0]).toContain('versión de PHP');
    expect(forbidden([{ name: 'mariadb-server', from: '3:10.11.9-1', to: '3:11.4.1-1' }], [], installed)[0]).toContain('migración');
    expect(forbidden([], ['nginx'], installed)[0]).toContain('eliminaría');
  });

  it('no admite opciones disfrazadas de nombre de paquete', () => {
    for (const bad of ['-y', '--allow-unauthenticated', 'a b', 'x;reboot', '../x', '']) expect(packageListSchema.safeParse([bad]).success, bad).toBe(false);
    expect(packageListSchema.safeParse(['libssl3t64', 'gtk+3.0', 'NetworkManager']).success).toBe(true);
  });
});
