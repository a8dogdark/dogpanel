import { describe, expect, it } from 'vitest';
import type { AppVersion } from '@dogpanel/shared';
import { unavailableReason } from '../../apps/api/src/routes/apps';

const v = (minPhp: string, belowPhp: string | null = null): AppVersion => ({ version: '1.0', branch: '1', url: 'https://x', checksum: { algorithm: 'sha256', value: null, url: null }, minPhp, belowPhp });

describe('aplicaciones disponibles según el servidor', () => {
  it('no ofrece lo que no se puede instalar', () => {
    expect(unavailableReason('wordpress', [v('7.4')], { php: ['8.3'], mariadb: true })).toBeNull();
    expect(unavailableReason('wordpress', [v('7.4')], { php: [], mariadb: true })).toMatch(/PHP/);
    expect(unavailableReason('wordpress', [v('7.4')], { php: ['8.3'], mariadb: false })).toMatch(/MariaDB/);
    expect(unavailableReason('drupal', [v('8.4')], { php: ['8.3'], mariadb: true })).toMatch(/8\.4/);
    expect(unavailableReason('nextcloud', [v('8.2', '8.5')], { php: ['8.5'], mariadb: true })).toMatch(/PHP/);
    // Las que guardan su contenido en archivos no necesitan base de datos.
    expect(unavailableReason('grav', [v('8.3')], { php: ['8.3'], mariadb: false })).toBeNull();
  });
});
