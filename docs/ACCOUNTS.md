# Cuentas de hosting, planes y panel del cliente

DOGPANEL funciona con dos áreas, como WHM + cPanel:

| Área | Quién | Qué ve |
|---|---|---|
| **Administrador** | `admin` (y `operator`/`viewer` del personal) | Todo el servidor, además de **Cuentas** y **Planes** |
| **Cliente** | rol `client`, titular de una cuenta | Una portada de iconos con SU hosting: sitios, dominios, SSL, archivos, SFTP, backups, bases de datos y cron |

## Flujo del administrador

1. **Planes** → *Nuevo plan*: disco (MB), sitios, subdominios/alias, bases de datos, SFTP, cron y backups. Un límite vacío es *ilimitado*.
2. **Cuentas** → *Nueva cuenta*: usuario, contraseña, plan y (opcional) el dominio principal, que se crea junto con la cuenta.
3. Entregue al cliente su usuario y contraseña. Entra por la misma URL del panel.
4. Desde *Cuentas* puede cambiar el plan, restablecer la contraseña, **suspender** (desactiva sus sitios y bloquea su panel), reactivar o eliminar la cuenta (borra sitios, archivos, bases de datos, SFTP, cron y backups).

## Registro público y pagos (fase de pruebas)

Un visitante sin sesión puede ver los planes, registrarse y pagar, sin intervención del administrador.

1. **Planes** → edite un plan: ponga precio, moneda y periodo (mensual/anual) y marque *«Mostrar en la página pública»*.
2. **Planes** → tarjeta *Registro público*: active *«Permitir que los visitantes se registren»*. **Viene desactivado** porque crea usuarios y sitios reales.
3. Quien visite la dirección del panel sin iniciar sesión ve los planes (si el registro está desactivado ve el inicio de sesión de siempre).

| Plan | Qué se pide | Qué ocurre |
|---|---|---|
| **Gratis** | Usuario y correo (dominio opcional) | La cuenta y su sitio se crean al instante |
| **De pago** | Usuario y correo (dominio opcional) | La cuenta queda **pendiente de pago**; al pagar se activa y se crea el sitio |

- **Contraseña:** se genera una temporal (16 caracteres) que se muestra **una sola vez** en pantalla y debe cambiarse al primer acceso. No se envía por correo.
- **Dominio de prueba:** si el visitante no tiene dominio se le asigna `usuario.dogpanel.test` (el sufijo se cambia en *Registro público*). Ese dominio no existe en internet: sirve para probar el alta, y para verlo en un navegador hay que apuntarlo a la IP del servidor en el archivo *hosts*.
- **Pagos:** están en **modo de pruebas**. El botón *«Pagar (simulado)»* activa la cuenta sin cobrar nada. Para cobrar de verdad hay que conectar una pasarela (Stripe, Mercado Pago, Flow, Webpay…): su confirmación (*webhook*) debe llamar a `activateAccount()` en `apps/api/src/lib/signup.ts`. Mientras tanto, el administrador puede activar a mano una cuenta pendiente (*Cuentas → ✓*).
- **Protecciones:** máximo 5 registros por hora y por IP, nombres reservados (`admin`, `root`, `soporte`…), un solo registro por correo, y un cliente con el pago pendiente puede entrar pero no operar.
- **Limitación conocida:** el correo **no se verifica**. Antes de abrir el registro a internet conviene añadir verificación por correo o un captcha.

## Reglas que aplica la API

- **Aislamiento:** un cliente solo ve y toca los recursos de su cuenta. Un recurso ajeno responde siempre `404`, sin revelar que existe.
- **Denegación por defecto:** el rol `client` solo recibe los permisos que figuran en `packages/shared/src/rbac.ts`. Cualquier ruta de administración (usuarios, servicios, firewall, software, zonas DNS ajenas, logs del sistema, auditoría…) responde `403`.
- **Límites del plan:** al alcanzarlos, la API responde `403 LIMIT_REACHED` con un mensaje claro.
- **Cuota de disco:** se mide por sitio (`sites.usage` del agente) y se guarda en caché 5 minutos; las subidas del cliente suman a esa caché, de modo que no puede eludir la cuota subiendo archivos rápido. Es una cuota *blanda*: bloquea escrituras nuevas al superarla, pero no usa cuotas del sistema de archivos.
- **Nombres con prefijo** (como cPanel): las bases de datos, sus usuarios y las cuentas SFTP del cliente se llaman `<prefijo>_<nombre>`, por lo que nunca colisionan con otra cuenta ni con usuarios del sistema.
- **Aplicaciones Node.js/Python:** el cliente las crea hasta el límite `maxApps` de su plan (0 = ninguna; es el valor de los planes anteriores), con la memoria `appMemoryMb`. El servidor asigna el puerto (10000-19999). Puede instalar dependencias, arrancar, detener y editar `.env`.
- **Proxies inversos:** solo el personal.
- **Dominios:** un cliente no puede registrar un subdominio o dominio superior de otra cuenta.
- **Respaldos:** el cliente restaura los archivos de sus propios respaldos; y sus bases de datos cuando tienen un usuario con todos los permisos.
- **Suspensión:** desactiva sitios, aplicaciones, cuentas SFTP y tareas cron. El cliente ve su estado y el motivo.

## Pendiente (no incluido en esta versión)

- **Revendedores** (nivel intermedio de WHM).
- **Verificación por correo** del registro público (la contraseña temporal se muestra en pantalla).
- **Límites conocidos del aislamiento:** ver `docs/SECURITY.md`. Uso y límites de los planes: [HOSTING.md](HOSTING.md).
