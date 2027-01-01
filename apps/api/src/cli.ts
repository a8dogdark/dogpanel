import { readFileSync } from 'node:fs';
import { checkPasswordPolicy, compareSemver, evaluateRelease, PANEL_USER_RE } from '@dogpanel/shared';
import { loadConfig } from './config.js';
import { createDb, migrate } from './db.js';
import { notify, resetMfa } from './lib/mfa.js';
import { hostFacts, parseManifest } from './lib/panel-release.js';
import { hashPassword, randomServicePassword } from './lib/password.js';

/**
 * CLI de administración de DOGPANEL.
 *   migrate                 Aplica migraciones pendientes.
 *   create-admin            Crea el administrador. Lee de stdin: usuario\ncontraseña\nemail(opcional)
 *   reset-password <user>   Restablece la contraseña. Lee la nueva contraseña de stdin.
 *   mfa-reset <user>        Quita el doble factor. Lee de stdin el nombre del usuario como confirmación.
 *   seed-dev                (Solo desarrollo) crea un admin de prueba.
 *   check                   Verifica la conexión con la base de datos.
 *   release-verify <release.json> <instalada> <aprobada>
 *                           Valida los metadatos para self-update.sh e imprime URL, SHA-256 y tamaño.
 *
 * Las contraseñas SIEMPRE se leen de stdin, nunca de argv (no aparecen en `ps` ni en el historial).
 */

async function readStdin(): Promise<string[]> {
  const chunks: Buffer[] = [];
  for await (const c of process.stdin) chunks.push(c as Buffer);
  return Buffer.concat(chunks).toString('utf8').split(/\r?\n/);
}

function fail(msg: string): never {
  console.error(`ERROR: ${msg}`);
  process.exit(1);
}

async function main() {
  const [cmd, ...args] = process.argv.slice(2);
  // No necesita base de datos ni secretos.
  if (cmd === 'release-verify') {
    const [file = '', installed = '', approved = ''] = args;
    const m = parseManifest(readFileSync(file, 'utf8'));
    if (m.version !== approved) fail(`La versión publicada (${m.version}) no es la autorizada (${approved})`);
    if (compareSemver(m.version, installed) <= 0) fail(`La versión ${m.version} no es posterior a la instalada (${installed})`);
    const result = evaluateRelease(m, installed, hostFacts());
    if (result.state !== 'available') fail(result.reasons.join('; '));
    console.log([m.package.url, m.package.sha256, m.package.size].join('\n'));
    return;
  }
  const config = loadConfig({ agentSecret: 'x'.repeat(32), mfaKey: Buffer.alloc(32) });
  const db = await createDb(config.databaseUrl);
  try {
    switch (cmd) {
      case 'migrate': {
        const applied = await migrate(db, config.migrationsDir, (m) => console.log(m));
        console.log(applied.length ? `${applied.length} migración(es) aplicada(s).` : 'La base de datos está al día.');
        break;
      }
      case 'check': {
        await db.query('SELECT 1');
        console.log('Conexión a la base de datos: OK');
        break;
      }
      case 'create-admin': {
        await migrate(db, config.migrationsDir);
        const [username = '', password = '', email = ''] = await readStdin();
        if (!PANEL_USER_RE.test(username)) fail('Nombre de usuario inválido (3-32 caracteres: letras, números, . _ -; empieza con letra)');
        const policy = checkPasswordPolicy(password, username);
        if (!policy.ok) fail(`Contraseña insegura: ${policy.errors.join('; ')}`);
        if (email && !/^[^\s@]+@[^\s@]+\.[^\s@]+$/.test(email)) fail('Email inválido');
        const primary = (await db.query<{ username: string }>("SELECT username FROM users WHERE role = 'admin'")).rows[0];
        if (primary) fail(`Ya existe la cuenta principal "${primary.username}". Los demás administradores se crean desde el panel, en «Administradores».`);
        const exists = await db.query('SELECT 1 FROM users WHERE lower(username) = lower($1)', [username]);
        if (exists.rows.length) fail(`El usuario "${username}" ya existe. Use reset-password para cambiar su contraseña.`);
        await db.query("INSERT INTO users (username, email, role, password_hash) VALUES ($1, $2, 'admin', $3)", [
          username,
          email || null,
          await hashPassword(password),
        ]);
        await db.query("INSERT INTO audit_log (username, action, target) VALUES ('installer', 'users.create_admin', $1)", [username]);
        console.log(`Administrador "${username}" creado.`);
        break;
      }
      case 'reset-password': {
        const username = args[0] ?? '';
        const [password = ''] = await readStdin();
        const policy = checkPasswordPolicy(password, username);
        if (!policy.ok) fail(`Contraseña insegura: ${policy.errors.join('; ')}`);
        const r = await db.query(
          'UPDATE users SET password_hash = $2, failed_attempts = 0, locked_until = NULL, is_active = true, updated_at = now() WHERE lower(username) = lower($1) RETURNING id',
          [username, await hashPassword(password)],
        );
        if (!r.rows.length) fail(`El usuario "${username}" no existe`);
        await db.query('DELETE FROM sessions WHERE user_id = $1', [(r.rows[0] as { id: string }).id]);
        await db.query("INSERT INTO audit_log (username, action, target) VALUES ('cli', 'users.reset_password', $1)", [username]);
        console.log(`Contraseña de "${username}" restablecida y sesiones cerradas.`);
        break;
      }
      // Último recurso (perdido el teléfono y los códigos): solo root en el propio servidor. No
      // abre ningún acceso: el usuario sigue necesitando su contraseña y registrar otro autenticador.
      case 'mfa-reset': {
        const username = args[0] ?? '';
        const [confirm = ''] = await readStdin();
        const u = (await db.query<{ id: string; username: string }>('SELECT id, username FROM users WHERE lower(username) = lower($1)', [username])).rows[0];
        if (!u) fail(`El usuario "${username}" no existe`);
        if (confirm !== u.username) fail('Confirmación incorrecta: no se ha cambiado nada');
        await resetMfa(db, u.id);
        await notify(db, u.id, `El doble factor se restableció desde la consola del servidor el ${new Date().toLocaleString('es')}.`);
        await db.query("INSERT INTO audit_log (username, action, target) VALUES ('cli', 'mfa.cli_reset', $1)", [u.username]);
        console.log(`Doble factor de "${u.username}" restablecido y sesiones cerradas. Inicie sesión ahora para registrar el nuevo autenticador.`);
        break;
      }
      case 'seed-dev': {
        if (config.env === 'production') fail('seed-dev no está permitido en producción');
        await migrate(db, config.migrationsDir);
        const exists = await db.query("SELECT 1 FROM users WHERE username = 'admin'");
        if (exists.rows.length) {
          console.log('El usuario de desarrollo "admin" ya existe.');
          break;
        }
        const pw = process.env.DOGPANEL_DEV_ADMIN_PASSWORD || `Dev-${randomServicePassword(14)}1a`;
        if (!checkPasswordPolicy(pw, 'admin').ok) fail('DOGPANEL_DEV_ADMIN_PASSWORD no cumple la política');
        await db.query("INSERT INTO users (username, role, password_hash) VALUES ('admin', 'admin', $1)", [await hashPassword(pw)]);
        console.log(`Usuario de desarrollo creado → admin / ${process.env.DOGPANEL_DEV_ADMIN_PASSWORD ? '(DOGPANEL_DEV_ADMIN_PASSWORD)' : pw}`);
        break;
      }
      default:
        console.log('Uso: dogpanel-cli <migrate|check|create-admin|reset-password <usuario>|mfa-reset <usuario>|seed-dev>');
        process.exitCode = cmd ? 1 : 0;
    }
  } finally {
    await db.close();
  }
}

main().catch((e: unknown) => fail(e instanceof Error ? e.message : String(e)));
