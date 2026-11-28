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

## Reglas que aplica la API

- **Aislamiento:** un cliente solo ve y toca los recursos de su cuenta. Un recurso ajeno responde siempre `404`, sin revelar que existe.
- **Denegación por defecto:** el rol `client` solo recibe los permisos que figuran en `packages/shared/src/rbac.ts`. Cualquier ruta de administración (usuarios, servicios, firewall, software, DNS global, logs del sistema, auditoría…) responde `403`.
- **Límites del plan:** al alcanzarlos, la API responde `403 LIMIT_REACHED` con un mensaje claro.
- **Cuota de disco:** se mide por sitio (`sites.usage` del agente) y se guarda en caché 5 minutos; las subidas del cliente suman a esa caché, de modo que no puede eludir la cuota subiendo archivos rápido. Es una cuota *blanda*: bloquea escrituras nuevas al superarla, pero no usa cuotas del sistema de archivos.
- **Nombres con prefijo** (como cPanel): las bases de datos, sus usuarios y las cuentas SFTP del cliente se llaman `<prefijo>_<nombre>`, por lo que nunca colisionan con otra cuenta ni con usuarios del sistema.
- **El cliente solo crea sitios estáticos o PHP.** Las aplicaciones Node/Python y los proxies inversos son del personal (ejecutan procesos o apuntan a redes internas).
- **Suspensión:** el cliente ve su estado y el motivo, pero no puede operar ni reactivar sus sitios.

## Pendiente (no incluido en esta versión)

- **Ancho de banda:** los planes no lo limitan todavía (requiere contabilizar los logs de Nginx).
- **Correo electrónico:** DOGPANEL no incluye servidor de correo.
- **Revendedores** (nivel intermedio de WHM) y restauración de backups por el propio cliente.
- **Aislamiento fuerte entre clientes hostiles:** las operaciones de archivos del agente corren como root con comprobaciones de ruta (ver `docs/AGENT.md`). Para hosting a terceros no confiables, valide primero en un servidor de laboratorio.
