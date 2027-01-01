# Cuentas de hosting, planes y panel del cliente

DOGPANEL funciona con dos áreas, como WHM + cPanel:

| Área | Quién | Qué ve |
|---|---|---|
| **Administración** | `admin` (cuenta principal) y `staff` (administradores) | La principal, todo; los demás, lo que tengan marcado |
| **Cliente** | rol `client`, titular de una cuenta | Una portada de iconos con SU hosting: sitios, dominios, SSL, archivos, SFTP, backups, bases de datos y cron |

## Flujo del administrador

1. **Planes** → *Nuevo plan*: disco (MB), sitios, subdominios/alias, bases de datos, SFTP, cron y backups. Un límite vacío es *ilimitado*.
2. **Clientes** → *Nuevo cliente*: usuario, contraseña, plan y estado. **No crea ningún dominio**.
3. Entregue al cliente su usuario y contraseña. Entra por la misma URL del panel.
4. **Dominios** → *Añadir dominio* → «Nuevo dominio»: elija el usuario propietario. El usuario también puede registrar sus dominios y subdominios desde su panel.
5. Desde *Clientes* puede cambiar el plan, restablecer la contraseña, **suspender** (desactiva sus sitios y bloquea su panel), reactivar o eliminar la cuenta (borra sitios, archivos, bases de datos, SFTP, cron y backups).

## Alta de cuentas

No hay registro público: las cuentas las crea el administrador. Una cuenta antigua pendiente de pago puede activarse a mano; activarla no crea dominios.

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
