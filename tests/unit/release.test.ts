import { describe, expect, it } from 'vitest';
import { can, compareSemver, evaluateRelease, releaseManifestSchema, releasePackageUrl, semverSchema } from '@dogpanel/shared';

export const manifest = (version = '1.1.0') => ({
  schema: 1 as const,
  name: 'DOGPANEL' as const,
  id: 'dogpanel' as const,
  version,
  minimumVersion: '1.0.0',
  publishedAt: '2027-01-05T10:00:00.000Z',
  description: 'Prueba',
  changelog: [{ version, date: '2027-01-05', changes: ['Algo'] }],
  package: { url: releasePackageUrl(version), sha256: 'a'.repeat(64), size: 1000 },
  requirements: { node: '20.11.0', distros: { ubuntu: '22.04', debian: '11', almalinux: '8' }, architectures: ['x86_64'] },
  compatibility: { notes: '' },
});
const host = { node: '22.1.0', distro: 'ubuntu', distroVersion: '24.04', arch: 'x86_64' };

describe('versiones publicadas de DOGPANEL', () => {
  it('compara versiones numéricamente y exige MAJOR.MINOR.PATCH', () => {
    expect(compareSemver('1.10.0', '1.9.9')).toBeGreaterThan(0);
    expect(compareSemver('2.0.0', '2.0.0')).toBe(0);
    for (const bad of ['1.0', 'v1.0.0', '1.0.0-rc1', '01.0.0', '1.0.0; reboot']) expect(semverSchema.safeParse(bad).success, bad).toBe(false);
  });

  it('solo acepta metadatos completos con el paquete oficial de esa versión', () => {
    expect(releaseManifestSchema.safeParse(manifest()).success).toBe(true);
    const m = manifest();
    for (const bad of [
      { ...m, package: { ...m.package, url: 'https://example.com/dogpanel-1.1.0.tar.gz' } },
      { ...m, package: { ...m.package, url: releasePackageUrl('1.0.9') } },
      { ...m, package: { ...m.package, sha256: 'xyz' } },
      { ...m, id: 'otro' },
      { ...m, minimumVersion: '2.0.0' },
      { ...m, extra: true },
      { ...m, package: undefined },
    ]) expect(releaseManifestSchema.safeParse(bad).success).toBe(false);
  });

  it('no ofrece la misma versión ni una anterior y explica las incompatibilidades', () => {
    const m = releaseManifestSchema.parse(manifest('1.1.0'));
    expect(evaluateRelease(m, '1.0.0', host).state).toBe('available');
    expect(evaluateRelease(m, '1.1.0', host).state).toBe('current');
    expect(evaluateRelease(m, '1.2.0', host).state).toBe('current');
    for (const h of [{ ...host, node: '18.0.0' }, { ...host, distro: 'arch' }, { ...host, distroVersion: '20.04' }, { ...host, arch: 'riscv64' }]) {
      expect(evaluateRelease(m, '1.0.0', h).state).toBe('incompatible');
    }
    expect(evaluateRelease({ ...m, minimumVersion: '1.0.5' }, '1.0.0', host).reasons[0]).toContain('1.0.5');
  });

  it('solo el administrador puede actualizar el panel', () => {
    expect(can('admin', 'panel:update')).toBe(true);
    for (const role of ['operator', 'viewer', 'client'] as const) expect(can(role, 'panel:update'), role).toBe(false);
  });
});
