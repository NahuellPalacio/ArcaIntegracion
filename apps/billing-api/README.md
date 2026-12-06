# @app/billing-api

API HTTP mínima (Fastify) sobre `@app/billing-core`, para probar todo sin ARCA. Es una capa fina: toda la lógica está en el
core, así que esta API se puede reemplazar por el módulo NestJS de la app real sin reescribir nada.

## Levantarlo

```
pnpm --filter @app/billing-api dev          # Postgres (PGlite) + ARCA simulado por HTTP + API, todo en memoria
pnpm --filter @app/billing-api recorrido    # recorrido guiado: 8 casos de punta a punta, guarda los PDF en ./out
pnpm --filter @app/billing-api test
```

`dev` imprime la organización, el usuario, el emisor de prueba y las rutas. El recorrido ejecuta: factura A, nota de crédito
que la anula, factura B, un rechazo por regla de ARCA, idempotencia, respuesta perdida con ARCA que sí autorizó, pedido
perdido antes de llegar, y 502 con ARCA sin atender consultas; y al final comprueba que **la base y ARCA coinciden**.

## Rutas

| | |
|---|---|
| `POST /comprobantes` | Crea un borrador. 201, o 400 (cuerpo inválido), 422 (importes que no cierran), 404 (emisor inexistente). |
| `POST /comprobantes/:id/emitir` | Pide el CAE. **`Idempotency-Key` obligatoria.** 200 si terminó (AUTORIZADO o RECHAZADO), **202** si sigue en marcha. |
| `GET /comprobantes/:id` | Estado actual. |
| `GET /comprobantes/:id/pdf` · `POST …/pdf` | Baja el PDF · lo regenera sin tocar ARCA. |
| `POST /comprobantes/:id/conciliar` · `…/revision` | Conciliar un incierto · resolver una revisión (`REINTENTAR` o `RECHAZAR`). |
| `POST /procesar-pendientes` | Lo que correría un worker. |
| `POST /secuencias/sincronizar` | Alinea una secuencia con el último número de ARCA. |
| `POST /dev/sim/fallas` · `GET /dev/sim/llamadas` · `GET /dev/sim/autorizados` · `POST /dev/sim/ultimo` | Solo con simulador: programar fallas y ver qué recibió ARCA. |

Los errores tienen la forma `{ codigo, mensaje }`; los 500 no filtran detalles internos.

## Autenticación y permisos

La identidad (institución y usuario) sale **siempre de un token verificado**, nunca de lo que mande el cliente: de eso depende el aislamiento entre
instituciones. `crearApp` pide el autenticador (`auth`) como opción **obligatoria**, para que una API sin autenticación no pueda salir por olvido.

**Producción:** `autenticadorDesdeEntorno()` verifica un JWT `Authorization: Bearer …` firmado por el proveedor de identidad de la app (cualquier proveedor
OIDC/OAuth2: Keycloak, Cognito, Auth0, Entra, un SSO propio). Falla al **arrancar** si la configuración es insegura o está incompleta.

| Variable | |
|---|---|
| `AUTH_MODE` | Obligatoria, sin valor por defecto: `jwt` o `dev`. `dev` (cabeceras sin verificar) **no arranca** con `NODE_ENV=production`. |
| `AUTH_ISSUER`, `AUTH_AUDIENCE` | Obligatorias con `jwt`: el `iss` y la `aud` esperados (la `aud` es esta API: un token emitido para otro servicio no sirve). |
| `AUTH_JWKS_URL` | La clave pública por URL (https; http solo en localhost), **o** |
| `AUTH_PUBLIC_KEY_PEM` (+ `AUTH_PUBLIC_KEY_ALG`, default RS256) | la clave pública SPKI. Una sola de las dos. |
| `AUTH_CLAIM_INSTITUCION`, `AUTH_CLAIM_PERMISOS` | Nombre de los claims (default `org_id` y `permisos`). |

- **Institución:** el claim `org_id` tiene que ser un uuid. Las cabeceras `x-organizacion-id` y `x-usuario-id` se ignoran por completo en modo `jwt`.
- **Usuario:** el `sub`; si no es un uuid (Auth0 usa `auth0|123`), se deriva un UUIDv5 estable de (emisor, sub). Es lo que queda en `creado_por` y en la bitácora.
- **Qué se rechaza (401):** sin token o con formato distinto de `Bearer <token>`, vencido o todavía no válido, firma inválida, emisor o audiencia distintos, sin `exp` o sin `sub`,
  sin uuid de institución, un token sin firma (`alg: none`) y un HS256 firmado con la clave pública (confusión de algoritmo: solo se aceptan RS256, ES256 y EdDSA por defecto).
  Al cliente se le responde un mensaje genérico (con `WWW-Authenticate: Bearer`); el motivo real (`ERR_JWT_EXPIRED`…) va solo al log.
- **Permisos (403 si falta uno):** el claim de permisos es un arreglo o un texto separado por espacios (como el `scope` de OAuth2). Son tres e independientes: ninguno implica a otro.

| Permiso | Rutas |
|---|---|
| `facturacion:leer` | `GET /comprobantes/:id`, `GET /comprobantes/:id/pdf` |
| `facturacion:emitir` | `POST /comprobantes`, `POST /comprobantes/:id/emitir`, `POST /comprobantes/:id/conciliar`, `POST /comprobantes/:id/pdf` |
| `facturacion:administrar` | `POST /comprobantes/:id/revision`, `POST /procesar-pendientes`, `POST /secuencias/sincronizar` |

`/health` no pide autenticación. Las rutas `/dev/sim/*` (ARCA simulado, sin autenticación) no se pueden montar con `NODE_ENV=production`.

**Desarrollo y pruebas:** `autenticacionDev()` (cabeceras `x-organizacion-id` y `x-usuario-id`, con todos los permisos), que hay que pedir a propósito.

**Lo que esto no hace:** no emite tokens (eso es del proveedor de identidad), no limita la tasa de pedidos ni bloquea por intentos fallidos, y confía en que el proveedor
asigne bien la institución en el token. La rotación de claves la resuelve el JWKS (por `kid`); la espera que `jose` impone entre consultas por un `kid` desconocido y la rotación en sí no están probadas acá.
