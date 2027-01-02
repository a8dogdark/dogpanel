import { execFileSync } from 'node:child_process';
import { inflateSync } from 'node:zlib';
import { expect, test, type Page } from '@playwright/test';
import jsQR from 'jsqr';
import { stepAt, totpAt } from '../../apps/api/src/lib/totp';

const PW = 'E2e-Prueba-Segura-1!';
const CLIENT_TEMP = 'Clave-Temporal-Larga-26!';

/** Lee el QR de la pantalla como lo haría la cámara de un teléfono. */
function scanQr(dataUri: string): string {
  const png = Buffer.from(dataUri.split(',')[1]!, 'base64');
  const width = png.readUInt32BE(16);
  const raw = inflateSync(png.subarray(png.indexOf('IDAT') + 4, png.indexOf('IEND') - 8));
  const rgba = new Uint8ClampedArray(width * width * 4);
  for (let y = 0; y < width; y++) {
    for (let x = 0; x < width; x++) {
      const v = raw[y * (width + 1) + 1 + x]!;
      rgba.set([v, v, v, 255], (y * width + x) * 4);
    }
  }
  return jsQR(rgba, width, width)!.data;
}

/** Códigos de recuperación guardados al registrar el autenticador: uno por cada acceso posterior. */
const recovery: string[] = [];

async function passwordStep(page: Page) {
  await page.goto('/login');
  await page.getByLabel('Usuario').fill('admin');
  await page.getByLabel('Contraseña').fill(PW);
  await page.getByRole('button', { name: 'Iniciar sesión' }).click();
}

async function login(page: Page) {
  await passwordStep(page);
  if (recovery.length === 0) {
    const qr = page.getByRole('img', { name: /Código QR/ });
    const uri = new URL(scanQr((await qr.getAttribute('src'))!));
    await page.getByLabel('Código de 6 dígitos').fill(totpAt(uri.searchParams.get('secret')!, stepAt(Date.now())));
    await page.getByRole('button', { name: 'Activar doble factor' }).click();
    const codes = await page.getByLabel('Códigos de recuperación').innerText();
    recovery.push(...codes.trim().split('\n'));
    expect(recovery).toHaveLength(10);
    await page.getByLabel('He guardado los códigos en un lugar seguro').check();
    await page.getByRole('button', { name: 'Continuar' }).click();
  } else {
    await page.getByRole('button', { name: /código de recuperación/ }).click();
    await page.getByLabel('Código de recuperación').fill(recovery.pop()!);
    await page.getByRole('button', { name: 'Verificar' }).click();
  }
  await expect(page.getByRole('heading', { name: 'Dashboard' })).toBeVisible();
}

test('sin registrar el autenticador no se llega a ninguna sección', async ({ page }) => {
  await passwordStep(page);
  await expect(page.getByRole('img', { name: /Código QR/ })).toBeVisible();
  for (const url of ['/admins', '/files', '/software']) {
    await page.goto(url);
    await expect(page.getByRole('img', { name: /Código QR/ })).toBeVisible();
    await expect(page.getByRole('navigation')).toHaveCount(0);
  }
});

test('rechaza credenciales incorrectas', async ({ page }) => {
  await page.goto('/login');
  await page.getByLabel('Usuario').fill('admin');
  await page.getByLabel('Contraseña').fill('incorrecta');
  await page.getByRole('button', { name: 'Iniciar sesión' }).click();
  await expect(page.getByRole('alert')).toContainText('incorrectos');
});

test('dashboard con métricas reales y aviso de sandbox', async ({ page }) => {
  await login(page);
  await expect(page.getByText('Modo sandbox')).toBeVisible();
  await expect(page.getByText('Memoria RAM')).toBeVisible();
  await expect(page.getByText('Agente conectado')).toBeVisible();
});

test('crear un sitio, ver su configuración Nginx y eliminarlo', async ({ page }) => {
  await login(page);
  // Todo dominio tiene un usuario propietario: se crea antes.
  const csrf = (await (await page.request.get('/api/auth/me')).json()).csrfToken as string;
  const post = async (url: string, data: object) => (await page.request.post(url, { headers: { 'x-csrf-token': csrf }, data })).json();
  await post('/api/plans', { name: 'E2E', maxSites: 5, disabledFeatures: ['node'] });
  // Sin usuarios no se puede crear ningún sitio.
  await page.getByRole('link', { name: 'Sitios web' }).click();
  await page.getByRole('button', { name: 'Nuevo sitio' }).click();
  const nuevo = page.getByRole('dialog', { name: 'Nuevo sitio web' });
  await expect(nuevo.getByText('Primero debe crear un usuario')).toBeVisible();
  await expect(nuevo.getByRole('button', { name: 'Crear sitio' })).toBeDisabled();
  await nuevo.getByRole('button', { name: 'Cancelar' }).click();
  // El usuario se crea sin dominio ni tipo de sitio.
  await page.getByRole('link', { name: 'Clientes' }).click();
  await page.getByRole('button', { name: 'Nuevo cliente' }).click();
  const alta = page.getByRole('dialog', { name: 'Nuevo cliente' });
  await expect(alta.getByLabel('Dominio')).toHaveCount(0);
  await expect(alta.getByLabel('Tecnología')).toHaveCount(0);
  await alta.getByLabel('Usuario del cliente').fill('duena');
  await alta.getByLabel('Escribir yo la contraseña inicial').check();
  await alta.getByLabel('Contraseña inicial', { exact: true }).fill(CLIENT_TEMP);
  await alta.getByLabel('Plan').selectOption({ index: 1 });
  await alta.getByRole('button', { name: 'Crear cliente' }).click();
  await expect(alta).toBeHidden();
  await expect(page.getByRole('region', { name: 'Cliente duena' })).toBeVisible();
  await page.getByRole('link', { name: 'Sitios web' }).click();
  await page.getByRole('button', { name: 'Nuevo sitio' }).click();
  // Sin propietario no hay tecnologías que elegir ni se puede crear.
  await expect(nuevo.getByRole('button', { name: 'Crear sitio' })).toBeDisabled();
  await nuevo.getByLabel('Usuario propietario').selectOption({ label: 'duena' });
  await nuevo.getByLabel('Dominio').fill('e2e-demo.test');
  await expect(nuevo.getByLabel('Tecnología').locator('option[value="react"]')).toHaveCount(1);
  await expect(nuevo.getByLabel('Tecnología').locator('option[value="node"]')).toHaveCount(0);
  await nuevo.getByLabel('Tecnología').selectOption('react');
  await page.getByRole('button', { name: 'Crear sitio' }).click();
  await expect(page.getByRole('cell', { name: 'e2e-demo.test' })).toBeVisible();
  await page.getByRole('cell', { name: 'e2e-demo.test' }).click();
  await page.getByRole('tab', { name: 'Nginx' }).click();
  await expect(page.locator('pre')).toContainText('try_files $uri $uri/ /index.html;');
  await page.getByRole('tab', { name: 'General' }).click();
  await page.getByRole('button', { name: 'Eliminar', exact: true }).click();
  const dialog = page.getByRole('dialog', { name: 'Eliminar sitio' });
  await expect(dialog.getByRole('button', { name: 'Eliminar definitivamente' })).toBeDisabled();
  await dialog.getByRole('textbox').fill('e2e-demo.test');
  await dialog.getByRole('button', { name: 'Eliminar definitivamente' }).click();
  await expect(page.getByText('No hay sitios')).toBeVisible();
});

test('el cliente crea su dominio eligiendo solo lo que permite su plan', async ({ page }) => {
  await page.goto('/login');
  await page.getByLabel('Usuario').fill('duena');
  await page.getByLabel('Contraseña').fill(CLIENT_TEMP);
  await page.getByRole('button', { name: 'Iniciar sesión' }).click();
  const uri = new URL(scanQr((await page.getByRole('img', { name: /Código QR/ }).getAttribute('src'))!));
  await page.getByLabel('Código de 6 dígitos').fill(totpAt(uri.searchParams.get('secret')!, stepAt(Date.now())));
  await page.getByRole('button', { name: 'Activar doble factor' }).click();
  await page.getByLabel('He guardado los códigos en un lugar seguro').check();
  await page.getByRole('button', { name: 'Continuar' }).click();
  await page.getByLabel('Contraseña actual').fill(CLIENT_TEMP);
  await page.getByLabel('Nueva contraseña', { exact: true }).fill('Mi-Clave-Propia-2026!');
  await page.getByLabel(/Repetir|Repita|Confirm/).fill('Mi-Clave-Propia-2026!');
  await page.getByRole('button', { name: /contraseña/i }).click();
  await page.getByRole('link', { name: /Dominios/ }).first().click();
  await page.getByRole('button', { name: 'Añadir dominio' }).click();
  const alta = page.getByRole('dialog', { name: 'Añadir dominio' });
  const tech = alta.getByLabel('Tecnología');
  await expect(tech.locator('option[value="static"]')).toHaveCount(1);
  await expect(tech.locator('option[value="node"]')).toHaveCount(0);
  await expect(tech.locator('option[value="proxy"]')).toHaveCount(0);
  await tech.selectOption('static');
  await expect(alta.getByLabel('Servidor web')).toHaveValue('nginx');
  await alta.getByLabel('Nombre', { exact: true }).fill('mi-e2e.test');
  await alta.getByRole('button', { name: 'Añadir' }).click();
  await expect(alta).toBeHidden();
  await expect(page.getByRole('cell', { name: 'mi-e2e.test', exact: true }).first()).toBeVisible();
});

test('todas las secciones cargan sin errores', async ({ page }) => {
  const errors: string[] = [];
  page.on('pageerror', (e) => errors.push(e.message));
  await login(page);
  const sections = [
    ['Sitios web', 'Sitios web'],
    ['Aplicaciones', 'Aplicaciones'],
    ['Dominios y DNS', 'Dominios y DNS'],
    ['SSL / TLS', 'SSL / TLS'],
    ['Archivos', 'Administrador de archivos'],
    ['Bases de datos', 'Bases de datos'],
    ['SFTP', 'Cuentas SFTP'],
    ['Correo', 'Correo'],
    ['Backups', 'Backups'],
    ['Tareas cron', 'Tareas cron'],
    ['Logs', 'Logs'],
    ['Tareas', 'Tareas'],
    ['Servidor web', 'Servidor web (Nginx)'],
    ['Servicios', 'Servicios'],
    ['Seguridad', 'Seguridad'],
    ['Software', 'Software'],
    ['Administradores', 'Administradores'],
    ['Ajustes', 'Ajustes'],
    ['Actualizar DOGPANEL', 'Actualización de DOGPANEL'],
  ];
  for (const [link, heading] of sections) {
    await page.getByRole('link', { name: link, exact: true }).click();
    await expect(page.getByRole('heading', { level: 1, name: heading })).toBeVisible();
    await expect(page.getByText('No se pudieron cargar los datos')).toHaveCount(0);
  }
  expect(errors).toEqual([]);
});

test('tema claro/oscuro y cierre de sesión', async ({ page }) => {
  await login(page);
  const before = await page.locator('html').getAttribute('data-theme');
  await page.getByRole('button', { name: 'Cambiar tema' }).click();
  const after = await page.locator('html').getAttribute('data-theme');
  expect(after).not.toBe(before);
  await page.reload();
  await expect(page.locator('html')).toHaveAttribute('data-theme', after!);
  await page.getByRole('button', { name: 'Cerrar sesión' }).click();
  await expect(page.getByRole('button', { name: 'Iniciar sesión' })).toBeVisible();
});

test('diseño responsive: menú lateral en móvil', async ({ page }) => {
  await page.setViewportSize({ width: 390, height: 844 });
  await login(page);
  await expect(page.getByRole('navigation')).not.toBeInViewport();
  await page.getByRole('button', { name: 'Abrir menú' }).click();
  await page.getByRole('navigation').getByRole('link', { name: 'Backups' }).click();
  await expect(page.getByRole('heading', { level: 1, name: 'Backups' })).toBeVisible();
});

test('consola de instalación: progreso, cerrar, recargar e historial', async ({ page }) => {
  await login(page);
  await page.getByRole('link', { name: 'Software' }).click();
  await page.getByRole('button', { name: 'Instalar Node.js' }).click();
  const consola = page.getByRole('dialog', { name: 'Consola de instalación' });
  await expect(consola).toContainText('Instalación de Node.js');
  await expect(consola).toContainText('Instalación completada correctamente.');
  await consola.getByRole('button', { name: 'Cerrar la consola' }).click();
  await expect(consola).toBeHidden();
  await page.getByRole('link', { name: 'Tareas', exact: true }).click();
  await page.reload();
  await page.getByRole('tab', { name: 'Historial de instalaciones' }).click();
  await page.getByRole('button', { name: 'Ver consola' }).first().click();
  await expect(consola).toContainText('Instalación de Node.js');
  await expect(consola).toContainText('Sistema:');
});

test('administrador de archivos: subidas, editor, archivo nuevo y descompresión', async ({ page }) => {
  const errors: string[] = [];
  page.on('pageerror', (e) => errors.push(e.message));
  page.on('console', (m) => m.type() === 'error' && !m.text().includes('Failed to load resource') && errors.push(m.text()));
  await login(page);
  await page.getByRole('link', { name: 'Archivos' }).click();
  await page.getByLabel('Sitio').selectOption({ label: 'mi-e2e.test' });
  await page.getByRole('button', { name: 'public_html', exact: true }).first().click();

  // La barra desaparece al confirmarse la subida y la siguiente no arrastra ninguna anterior.
  const subidas = page.getByRole('list', { name: 'Subidas' });
  const elegir = page.locator('input[type=file]');
  await elegir.setInputFiles([
    { name: 'uno.bin', mimeType: 'application/octet-stream', buffer: Buffer.alloc(3 * 1024 * 1024, 1) },
    { name: 'dos.txt', mimeType: 'text/plain', buffer: Buffer.from('dos') },
  ]);
  await expect(page.getByRole('cell', { name: 'dos.txt', exact: true })).toBeVisible();
  await expect(subidas).toHaveCount(0);
  // Un error sí se queda, con su motivo, hasta la siguiente tanda.
  await elegir.setInputFiles({ name: 'dos.txt', mimeType: 'text/plain', buffer: Buffer.from('otra') });
  await expect(subidas).toContainText('ya existe');
  await elegir.setInputFiles({ name: 'tres.txt', mimeType: 'text/plain', buffer: Buffer.from('tres') });
  await expect(page.getByRole('cell', { name: 'tres.txt', exact: true })).toBeVisible();
  await expect(subidas).toHaveCount(0);

  // Archivo nuevo: se abre en el editor, se escribe, se guarda y se conserva.
  await page.getByRole('button', { name: 'Nuevo archivo' }).click();
  const nuevo = page.getByRole('dialog', { name: 'Nuevo archivo' });
  await nuevo.getByLabel('Nombre del archivo').fill('config');
  await nuevo.getByLabel('Extensión').selectOption('json');
  await nuevo.getByRole('button', { name: 'Crear y editar' }).click();
  const editor = page.getByRole('dialog', { name: 'Editor de config.json' });
  const texto = editor.getByLabel('Contenido de config.json');
  const guardar = editor.getByRole('button', { name: 'Guardar' });
  await expect(editor).toContainText('/public_html/config.json');
  await expect(guardar).toBeDisabled();
  await texto.click();
  await page.keyboard.insertText('{"ok": true}');
  await expect(editor).toContainText('Cambios sin guardar');
  await expect(editor.locator('.cm-lineNumbers')).toContainText('1');
  await expect(editor.locator('.cm-content [class*="tok-"]').first()).toBeVisible();
  await page.keyboard.press('Control+s');
  await expect(guardar).toBeDisabled();
  await editor.getByRole('button', { name: 'Volver' }).click();
  await expect(editor).toBeHidden();
  await page.getByRole('button', { name: 'config.json' }).click();
  await expect(texto).toHaveText('{"ok": true}');

  // Con cambios pendientes, salir (botón o «atrás») pide confirmación.
  await texto.click();
  await page.keyboard.press('Control+End');
  await page.keyboard.insertText(' ');
  const aviso = page.getByRole('dialog', { name: 'Cambios sin guardar' });
  await editor.getByRole('button', { name: 'Cancelar' }).click();
  await aviso.getByRole('button', { name: 'Cancelar' }).click();
  await page.goBack();
  await expect(aviso).toBeVisible();
  await aviso.getByRole('button', { name: 'Cancelar' }).click();
  await expect(editor).toBeVisible();

  // Otro lo cambia mientras tanto: no se pisa sin confirmarlo.
  const csrf = (await (await page.request.get('/api/auth/me')).json()).csrfToken as string;
  const site = new URL(page.url()).searchParams.get('site')!;
  await page.request.put('/api/files/write', { headers: { 'x-csrf-token': csrf }, data: { siteId: site, path: 'public_html/config.json', content: 'ajeno' } });
  await guardar.click();
  await expect(editor).toContainText('cambió en el servidor');
  await editor.getByRole('button', { name: 'Cargar la versión del servidor' }).click();
  await page.getByRole('dialog', { name: 'Cargar del servidor' }).getByRole('button', { name: 'Descartar mis cambios' }).click();
  await expect(texto).toHaveText('ajeno');
  await page.goBack();
  await expect(editor).toBeHidden();
  await expect(page.getByRole('cell', { name: 'config.json', exact: true })).toBeVisible();

  // Descompresión: se ve mientras trabaja y desaparece al terminar.
  const zip = execFileSync('python3', [
    '-I',
    '-c',
    'import io,sys,zipfile\nb=io.BytesIO()\nz=zipfile.ZipFile(b,"w",zipfile.ZIP_DEFLATED)\nfor i in range(8): z.writestr(f"extraido/{i}.bin", bytes(30*1024*1024))\nz.close()\nsys.stdout.buffer.write(b.getvalue())',
  ], { maxBuffer: 16 * 1024 * 1024 });
  await elegir.setInputFiles({ name: 'sitio.zip', mimeType: 'application/zip', buffer: zip });
  await page.getByRole('row', { name: /sitio\.zip/ }).getByRole('button', { name: 'Descomprimir aquí' }).click();
  await page.getByRole('button', { name: 'Descomprimir aquí' }).last().click();
  const extracciones = page.getByRole('list', { name: 'Extracciones' });
  await expect(extracciones).toContainText('sitio.zip');
  await expect(extracciones).toContainText(/Descomprimiendo archivo… \d+ %/);
  await expect(page.getByRole('row', { name: /sitio\.zip/ }).getByRole('button', { name: 'Descomprimir aquí' })).toBeDisabled();
  // Tras recargar sigue a la vista (salvo que ya hubiera terminado).
  await page.reload();
  const resultado = page.getByRole('dialog', { name: 'Resultado de sitio.zip' });
  await expect(page.getByRole('cell', { name: 'extraido', exact: true })).toBeVisible({ timeout: 30_000 });
  await expect(extracciones).toHaveCount(0);
  if (await resultado.isVisible()) await resultado.getByRole('button', { name: 'Cerrar' }).last().click();

  await elegir.setInputFiles({ name: 'roto.zip', mimeType: 'application/zip', buffer: Buffer.from('no es un zip') });
  await page.getByRole('row', { name: /roto\.zip/ }).getByRole('button', { name: 'Descomprimir aquí' }).click();
  await page.getByRole('button', { name: 'Descomprimir aquí' }).last().click();
  await expect(extracciones).toContainText('No es un archivo ZIP válido');
  await extracciones.getByRole('button', { name: 'Quitar el aviso' }).click();
  await expect(extracciones).toHaveCount(0);
  // Barra solo con iconos y descripción al pasar el cursor; ni accesos «deploy»/«app» ni zona de arrastre.
  const subir = page.getByRole('button', { name: 'Subir archivos', exact: true });
  await expect(subir).toHaveText('');
  await expect(subir).toHaveClass(/btn--primary/);
  await subir.hover();
  await expect(page.getByRole('tooltip')).toHaveText('Subir archivos');
  await expect(page.getByText(/Arrastre archivos/)).toHaveCount(0);
  for (const name of ['deploy', 'app']) await expect(page.getByRole('button', { name, exact: true })).toHaveCount(0);

  // Selección múltiple: copiar, mover y eliminar varios de una vez.
  await page.getByRole('button', { name: 'Nueva carpeta' }).click();
  await page.getByRole('dialog', { name: 'Nueva carpeta' }).getByLabel('Nombre').fill('destino');
  await page.getByRole('button', { name: 'Aceptar' }).click();
  await page.getByLabel('Seleccionar dos.txt').check();
  await page.getByLabel('Seleccionar tres.txt').check();
  await expect(page.getByText('2 seleccionado(s)')).toBeVisible();
  await page.getByRole('button', { name: 'Copiar seleccionados' }).click();
  const copiar = page.getByRole('dialog', { name: 'Copiar 2 elementos' });
  await copiar.getByLabel(/Carpeta de destino/).fill('public_html/destino');
  await copiar.getByRole('button', { name: 'Copiar', exact: true }).click();
  await expect(page.getByText('Copiado: 2 elemento(s)')).toBeVisible();

  // Un fallo parcial se cuenta tal cual: no se anuncia que todo salió bien.
  await page.getByRole('button', { name: 'Mover seleccionados' }).click();
  const mover = page.getByRole('dialog', { name: 'Mover 2 elementos' });
  await mover.getByLabel(/Carpeta de destino/).fill('public_html/destino');
  await mover.getByRole('button', { name: 'Mover', exact: true }).click();
  const fallos = page.getByRole('dialog', { name: 'Resultado de la operación' });
  await expect(fallos).toContainText('Movido: 0 de 2. No se pudo con 2');
  await fallos.getByRole('button', { name: 'Cerrar' }).last().click();

  await page.getByLabel('Seleccionar todos').check();
  await page.getByRole('button', { name: 'Eliminar seleccionados' }).click();
  const borrar = page.getByRole('dialog', { name: 'Eliminar seleccionados' });
  await expect(borrar).toContainText(/Se van a eliminar \d+ elemento/);
  await page.screenshot({ path: 'test-results/archivos-seleccion.png', fullPage: true });
  await borrar.getByRole('button', { name: /^Eliminar \d+$/ }).click();
  await expect(page.getByText('Carpeta vacía')).toBeVisible();
  expect(errors).toEqual([]);
});

test('varios administradores: cada uno ve y puede solo lo suyo', async ({ page, browser }) => {
  test.setTimeout(240_000);
  // El acceso está limitado por IP y las pruebas anteriores ya han entrado muchas veces.
  await page.setExtraHTTPHeaders({ 'x-forwarded-for': '10.20.0.1' });
  await login(page);
  await page.getByRole('link', { name: 'Administradores' }).click();
  await expect(page.getByRole('cell', { name: 'Cuenta principal' })).toBeVisible();
  // La cuenta principal no ofrece eliminarse ni desactivarse.
  await expect(page.getByRole('button', { name: 'Eliminar admin', exact: true })).toHaveCount(0);
  await expect(page.getByRole('button', { name: 'Desactivar admin', exact: true })).toHaveCount(0);

  const profiles = [
    ['sara', 'support'],
    ['teo', 'technical'],
    ['lola', 'readonly'],
    ['fidel', 'full'],
  ] as const;
  const clave = 'Personal-E2e-Segura-1!';
  for (const [username, profile] of profiles) {
    await page.getByRole('button', { name: 'Nuevo administrador' }).click();
    const alta = page.getByRole('dialog', { name: 'Nuevo administrador' });
    await alta.getByLabel('Nombre', { exact: true }).fill(username);
    await alta.getByLabel('Usuario', { exact: true }).fill(username);
    await alta.getByLabel('Correo electrónico').fill(`${username}@example.com`);
    await alta.getByLabel('Contraseña', { exact: true }).fill(clave);
    await alta.getByLabel('Confirmar contraseña').fill(clave);
    await alta.getByLabel('Exigir cambio de contraseña en el primer acceso').uncheck();
    await alta.getByLabel('Perfil').selectOption(profile);
    await alta.getByLabel('Su contraseña actual').fill(PW);
    await alta.getByRole('button', { name: 'Guardar' }).click();
    await expect(alta).toBeHidden();
    await expect(page.getByRole('cell', { name: new RegExp(`^${username} `) }).first()).toBeVisible();
  }
  await page.screenshot({ path: 'test-results/administradores.png', fullPage: true });
  await page.getByRole('button', { name: 'Editar sara' }).click();
  const editar = page.getByRole('dialog', { name: 'Editar sara' });
  await expect(editar.getByLabel('Perfil')).toHaveValue('support');
  await page.screenshot({ path: 'test-results/permisos.png', fullPage: true });
  await editar.getByRole('button', { name: 'Cancelar' }).click();
  await page.getByRole('tab', { name: 'Actividad' }).click();
  await expect(page.getByRole('cell', { name: 'admins.create' }).first()).toBeVisible();

  // Cada administrador recorre todas las secciones que se le muestran sin toparse con un rechazo.
  for (const [index, [username]] of profiles.entries()) {
    const context = await browser.newContext({ extraHTTPHeaders: { 'x-forwarded-for': `10.20.1.${index + 1}` } });
    const other = await context.newPage();
    const refused: string[] = [];
    other.on('response', (r) => {
      if (r.status() !== 403) return;
      const from = other.url();
      // Solo los rechazos por permisos: «su plan no incluye…» es otra cosa y la ve cualquiera.
      void r
        .json()
        .then((body: { error?: { code?: string } }) => {
          if (body.error?.code === 'FORBIDDEN') refused.push(`${from} → ${r.url()}`);
        })
        .catch(() => {});
    });
    await other.goto('/login');
    await other.getByLabel('Usuario').fill(username);
    await other.getByLabel('Contraseña').fill(clave);
    await other.getByRole('button', { name: 'Iniciar sesión' }).click();
    const qr = other.getByRole('img', { name: /Código QR/ });
    const uri = new URL(scanQr((await qr.getAttribute('src'))!));
    await other.getByLabel('Código de 6 dígitos').fill(totpAt(uri.searchParams.get('secret')!, stepAt(Date.now())));
    await other.getByRole('button', { name: 'Activar doble factor' }).click();
    await other.getByLabel('He guardado los códigos en un lugar seguro').check();
    await other.getByRole('button', { name: 'Continuar' }).click();
    await expect(other.getByRole('heading', { name: 'Dashboard' })).toBeVisible();
    refused.length = 0;
    const links = await other.getByRole('navigation').getByRole('link').allInnerTexts();
    for (const label of links) {
      await other.getByRole('navigation').getByRole('link', { name: label.trim(), exact: true }).click();
      await other.waitForLoadState('networkidle');
      // Cada pestaña por su nombre: la lista puede cambiar al moverse entre ellas.
      for (const name of await other.getByRole('tab').allInnerTexts()) {
        const tab = other.getByRole('tab', { name: name.trim(), exact: true });
        if (!(await tab.isVisible())) continue;
        // Con plazo: una pantalla que aún se está rellenando puede tapar su pestaña; lo que se mide son
        // las respuestas de la API, no el filtro.
        await tab.click({ timeout: 5_000 }).catch(() => {});
        await other.waitForLoadState('networkidle');
      }
    }
    expect.soft(refused, `${username}: ${links.join(', ')}`).toEqual([]);
    if (username === 'sara') {
      expect(links.map((l) => l.trim())).not.toContain('Servicios');
      expect(links.map((l) => l.trim())).not.toContain('Archivos');
    }
    await context.close();
  }

  // Desactivar corta la sesión y el acceso.
  await page.getByRole('tab', { name: 'Administradores' }).click();
  await page.getByRole('button', { name: 'Desactivar sara' }).click();
  const baja = page.getByRole('dialog', { name: 'Desactivar administrador' });
  await baja.getByLabel('Su contraseña actual').fill(PW);
  await baja.getByRole('button', { name: 'Confirmar' }).click();
  await expect(baja).toBeHidden();
  await expect(page.getByRole('cell', { name: 'desactivado' })).toBeVisible();
});

test('historiales, seguridad y reinicio: selección, limpieza y confirmaciones', async ({ browser }) => {
  // Dirección propia: los accesos de las pruebas anteriores agotan el límite por IP.
  const page = await (await browser.newContext({ extraHTTPHeaders: { 'x-forwarded-for': '10.30.0.1' } })).newPage();
  const errors: string[] = [];
  page.on('pageerror', (e) => errors.push(e.message));
  await login(page);

  await page.getByRole('navigation').getByRole('link', { name: 'Tareas', exact: true }).click();
  await page.getByRole('tab', { name: 'Historial de instalaciones' }).click();
  await page.getByRole('tab', { name: 'Todas' }).click();
  await page.getByLabel('Seleccionar todas las tareas terminadas').check();
  await page.getByRole('button', { name: 'Eliminar seleccionadas' }).click();
  await page.getByRole('dialog', { name: 'Eliminar tareas del historial' }).getByRole('button', { name: 'Eliminar', exact: true }).click();
  await expect(page.getByText('Sin tareas recientes')).toBeVisible();

  await page.getByRole('navigation').getByRole('link', { name: 'Seguridad', exact: true }).click();
  await page.getByRole('tab', { name: 'Fail2ban' }).click();
  await expect(page.getByText(/Fail2ban no está instalado|Protecciones activas/).first()).toBeVisible();
  await page.getByRole('tab', { name: 'Cuentas bloqueadas' }).click();
  await expect(page.getByText(/No hay cuentas bloqueadas|Bloqueada hasta/).first()).toBeVisible();
  await page.getByRole('tab', { name: 'Auditoría' }).click();
  await page.screenshot({ path: 'test-results/auditoria.png' });
  await page.getByRole('button', { name: 'Limpiar todo' }).click();
  await page.getByRole('dialog', { name: 'Limpiar auditoría' }).getByRole('button', { name: 'Eliminar', exact: true }).click();
  await expect(page.getByRole('cell', { name: 'audit.purge', exact: true })).toBeVisible();
  await expect(page.locator('tbody tr')).toHaveCount(1);

  await page.getByRole('navigation').getByRole('link', { name: 'Actualizaciones', exact: true }).click();
  await page.getByRole('button', { name: 'Reiniciar servidor' }).click();
  const reinicio = page.getByRole('dialog', { name: 'Reiniciar el servidor' });
  await expect(reinicio.getByRole('button', { name: 'Reiniciar servidor' })).toBeDisabled();
  await reinicio.getByRole('button', { name: 'Cancelar' }).click();

  // Avisos naranjas del menú: aparecen con pendientes y desaparecen al dejar de haberlos.
  let version: string | null = '9.9.9';
  let pending = 3;
  await page.route('**/api/panel-update/notice', (r) => r.fulfill({ json: { version } }));
  await page.route('**/api/updates/notice', (r) => r.fulfill({ json: { pending } }));
  const menu = page.getByRole('navigation');
  const panel = menu.getByRole('link', { name: 'Actualizar DOGPANEL' });
  const sistema = menu.getByRole('link', { name: 'Actualizaciones' });
  const notices = () => page.evaluate(() => void window.dispatchEvent(new Event('dp:notices')));
  await notices();
  await expect(panel).toHaveClass(/nav__link--pending/);
  await expect(sistema).toHaveClass(/nav__link--pending/);
  await expect(menu.getByRole('link', { name: 'Software' })).not.toHaveClass(/pending/);
  await page.screenshot({ path: 'test-results/avisos.png' });
  version = null;
  pending = 0;
  await notices();
  await expect(panel).not.toHaveClass(/nav__link--pending/);
  await expect(sistema).not.toHaveClass(/nav__link--pending/);

  // Reinicio: no dice «online» hasta que responde con un arranque distinto, y tolera el corte.
  let step = 0;
  await page.route('**/api/system/reboot', (r) => r.fulfill({ status: 202, json: { scheduled: true, bootId: 'antes' } }));
  await page.route('**/api/system/boot', (r) => {
    step++;
    if (step === 1) return r.fulfill({ json: { bootId: 'antes', bootedAt: new Date().toISOString() } });
    if (step === 2) return r.abort();
    return r.fulfill({ json: { bootId: 'despues', bootedAt: new Date().toISOString() } });
  });
  await page.getByRole('button', { name: 'Reiniciar servidor' }).click();
  await reinicio.getByLabel(/REINICIAR/).fill('REINICIAR');
  await reinicio.getByRole('button', { name: 'Reiniciar servidor' }).click();
  const estado = page.getByRole('alertdialog', { name: 'Reinicio del servidor' });
  await expect(estado).toContainText('Servidor reiniciando');
  await expect(estado).toContainText('Sin conexión', { timeout: 10_000 });
  await expect(estado).toContainText('Servidor online', { timeout: 10_000 });
  await estado.getByRole('button', { name: 'Continuar' }).click();
  await expect(estado).toBeHidden();
  expect(errors).toEqual([]);
});
