# T8 (tester): tope global de preguntas con IA (Upstash Redis)

Fecha: 2026-12-01. Todo con Redis y proveedor simulados; sin red ni despliegues.

## Resultado
- `npx tsc --noEmit -p .`: OK.
- `npx vitest run`: 41 archivos + 1 nuevo, 792 + 26 = 818 tests, todos en verde.
- `npm run build`: OK. `api/agente.js` ya estaba al día (regenerarlo con `node scripts/construir-api.mjs` no cambia el hash), incluye el cupo y no lleva token ni URL de Upstash.
- Tests nuevos: `servidor/t8-cupo-global.test.ts` (26).

## Bloqueantes
Ninguno.

## Importantes
Ninguno.

## Menores
1. **Aviso impreciso en la web.** Con 503 `presupuesto` por tope global (o Redis caído) la web dice «ha agotado su límite de gasto de hoy» (`src/lib/donde/clienteAgente.ts`, `avisoDeMotivo`). Es cierto en el caso normal, pero con Redis caído o sin configurar tampoco es un «límite de gasto». Sugerencia: «El agente de IA ha llegado al límite de preguntas de hoy». Sin impacto funcional.
2. **EXPIRE con error tras un INCR correcto** (`cupo-global.ts`, `consumir`): se devuelve `error` sin DECR, se pierde un hueco y la clave podría quedarse sin caducidad. Solo ocurre si Redis responde error en EXPIRE y no en INCR: improbable. Falla cerrado.
3. **Huecos perdidos si el DECR falla** (tras un rechazo o al devolver): el contador queda por encima de N durante el día. Falla cerrado (nunca regala IA); test `si DECR falla`.
4. **Coste en Redis tras agotar el cupo:** cada pregunta rechazada hace INCR+EXPIRE y DECR (2 viajes, hasta 3 s cada uno si Redis va lento). Con el plan gratis de Upstash (~10.000 comandos/día) un abuso grande lo agotaría, pero entonces Redis da error y sigue cerrado. El límite por IP corta antes (100/día).
5. **Plantilla tras llamada pagada:** si el modelo contesta y el texto se rechaza (respuesta por plantilla, `motivo: "revisada"`), el hueco global NO se devuelve (correcto: se pagó). Comprobado.

## Respuestas a las preguntas
1. **¿IA sin pasar por Redis?** No en producción: `vercel.ts` crea siempre el cupo; sin credenciales `consumir` devuelve `sin_redis` -> 503 `presupuesto` sin llamar al proveedor (test con `fetch` global bloqueado). Único camino sin cupo: `cupoGlobal: null`, solo `scripts/evaluar-agente.ts` (tipo obligatorio, así que tsc avisa si falta en otro sitio). Devolución: solo con `gasto.llamadas === 0`; una sola vez (contador 0, no -1; 20 peticiones simultáneas fallando -> 0). Tras llamada pagada (plantilla, fallo posterior, tiempo cortado) no se devuelve. Cambio de día: `dia` se calcula una vez y se reutiliza (test: consume 1-dic 23:59:50, falla a las 00:00:10, devuelve en la clave del 1-dic).
2. **Concurrencia:** 10 a nivel de cupo y 20 a nivel de agente con tope 5: exactamente 5 llegan al proveedor y el contador acaba en 5. Tras rechazo se hace DECR. Si el DECR falla, el contador queda >N: cerrado, nunca de más.
3. **Redis raro:** `result:"3"`, decimal, 0, negativo, null, `{error}` en cualquiera de las órdenes, array corto o largo, objeto, nulos, 401, JSON/HTML no válido, cuerpo vacío -> siempre `{ok:false, motivo:"error"}`, sin excepción. Cuelgue del cuerpo tras las cabeceras: el temporizador corta (80 ms en el test). Un `fetch` que ignora la señal nunca resuelto no se corta, pero el `fetch` real de Node sí respeta `abort`.
4. **Paquete:** al día, sin token ni URL, y entorno sin Redis da 503.
5. **Web:** el 503 `presupuesto` pasa a reglas y la siguiente pregunta vuelve a probar el servidor (`ESPERA_TRAS_FALLO_MS = 0`); test de dos preguntas seguidas. No se bloquea.

## Veredicto
Listo: sin bloqueantes. Los menores se pueden dejar tal cual (el 1 es una frase).
