// Tope GLOBAL de preguntas con IA al día, compartido por todas las instancias de la función (1-dic-2026).
//
// El contador de `presupuesto.ts` vive en memoria: cada instancia de Vercel tiene el suyo y vuelve a 0 tras un arranque en frío, así
// que no sirve para «N preguntas al día entre todos los visitantes». Este cuenta en Upstash Redis (Vercel Marketplace) por su API
// REST, con `fetch` y sin dependencias: `INCR` de una clave por día de Madrid, con caducidad de 2 días.
//
// Falla CERRADO: sin Redis configurado, con Redis caído, lento (> 3 s) o con una respuesta rara, NO hay IA (503 «presupuesto» y la
// web responde por reglas, sin coste). Nunca se deja pasar una pregunta con IA sin haberla contado.
//
// Sin DOM ni `import.meta.env`.

/** Preguntas con IA al día entre todos los visitantes si falta `AGENTE_LIMITE_GLOBAL_DIA`. */
export const LIMITE_GLOBAL_POR_DEFECTO = 5;
/** Lo que se espera a Redis antes de darlo por caído (y responder sin IA). */
export const TIEMPO_REDIS_MS = 3_000;
/** La clave de cada día caduca a los 2 días: Redis no acumula contadores viejos. */
export const CADUCIDAD_S = 2 * 24 * 3_600;
/** Prefijo propio del proyecto, por si la misma base de Redis se usa para otra cosa. */
export const PREFIJO_CLAVE = "donde-hace-falta:agente:ia";

type Entorno = Record<string, string | undefined>;

/** `AGENTE_LIMITE_GLOBAL_DIA`: entero >= 0 (0 = sin IA para nadie). Vacío o no válido: 5. */
export function limiteGlobalDia(env: Entorno): number {
  const crudo = env.AGENTE_LIMITE_GLOBAL_DIA?.trim();
  const v = crudo ? Number(crudo) : NaN;
  return Number.isInteger(v) && v >= 0 ? v : LIMITE_GLOBAL_POR_DEFECTO;
}

export interface CredencialesRedis {
  url: string;
  token: string;
}

/**
 * La integración de Upstash en Vercel crea `KV_REST_API_URL` + `KV_REST_API_TOKEN` (nombres heredados de Vercel KV); si se conecta
 * Upstash por su cuenta, `UPSTASH_REDIS_REST_URL` + `UPSTASH_REDIS_REST_TOKEN`. Se aceptan las dos parejas, sin mezclarlas. Solo https.
 */
export function credencialesRedis(env: Entorno): CredencialesRedis | null {
  for (const [u, t] of [
    ["KV_REST_API_URL", "KV_REST_API_TOKEN"],
    ["UPSTASH_REDIS_REST_URL", "UPSTASH_REDIS_REST_TOKEN"],
  ] as const) {
    const url = env[u]?.trim().replace(/\/+$/, "");
    const token = env[t]?.trim();
    if (url && token && /^https:\/\/[^\s/]+$/.test(url)) return { url, token };
  }
  return null;
}

/** Avisos para el log de arranque. Nunca incluyen el token ni la URL. */
export function avisosCupoGlobal(env: Entorno): string[] {
  const avisos: string[] = [];
  const crudo = env.AGENTE_LIMITE_GLOBAL_DIA?.trim();
  if (crudo && limiteGlobalDia(env) !== Number(crudo)) {
    avisos.push(`AGENTE_LIMITE_GLOBAL_DIA="${crudo.slice(0, 20)}" no es un entero >= 0: se usa ${LIMITE_GLOBAL_POR_DEFECTO}.`);
  }
  if (!credencialesRedis(env)) {
    avisos.push("Sin Upstash Redis (KV_REST_API_URL + KV_REST_API_TOKEN, o UPSTASH_REDIS_REST_URL + _TOKEN, con https): el agente responde SIN IA hasta que se configure.");
  }
  return avisos;
}

export type ResultadoCupo =
  | { ok: true; usadas: number; limite: number }
  /** `agotado`: ya se han hecho las N de hoy. `sin_redis`: no está configurado. `error`: Redis caído, lento o respuesta rara. */
  | { ok: false; motivo: "agotado" | "sin_redis" | "error" };

export interface CupoGlobal {
  /** Cuenta una pregunta con IA de hoy (`dia` = `diaMadrid`). Solo devuelve `ok` si quedaba cupo y se ha contado. */
  consumir(dia: string, limite: number): Promise<ResultadoCupo>;
  /** Devuelve una pregunta contada con `ok` (el proveedor falló sin cobrar nada). Si falla, no pasa nada: se pierde ese hueco. */
  devolver(dia: string): Promise<void>;
}

export const claveDelDia = (dia: string) => `${PREFIJO_CLAVE}:${dia}`;

/** Contador en Upstash Redis. Sin credenciales, un contador que siempre responde `sin_redis` (cerrado). */
export function crearCupoGlobal(env: Entorno, f: typeof fetch = fetch.bind(globalThis), tiempoMs = TIEMPO_REDIS_MS): CupoGlobal {
  const cred = credencialesRedis(env);
  if (!cred) {
    return {
      consumir: async () => ({ ok: false, motivo: "sin_redis" }),
      devolver: async () => {},
    };
  }

  /** Varias órdenes en una sola petición (`/pipeline`). Devuelve el `result` de cada una o lanza si algo no cuadra. */
  async function pipeline(ordenes: (string | number)[][]): Promise<unknown[]> {
    const control = new AbortController();
    const reloj = setTimeout(() => control.abort(), tiempoMs);
    try {
      const r = await f(`${cred!.url}/pipeline`, {
        method: "POST",
        headers: { authorization: `Bearer ${cred!.token}`, "content-type": "application/json" },
        body: JSON.stringify(ordenes.map((o) => o.map(String))),
        signal: control.signal,
      });
      if (!r.ok) throw new Error(`Redis respondió ${r.status}`);
      const cuerpo: unknown = await r.json();
      if (!Array.isArray(cuerpo) || cuerpo.length !== ordenes.length) throw new Error("Respuesta de Redis inesperada");
      return cuerpo.map((x) => {
        if (typeof x !== "object" || x === null || "error" in x) throw new Error("Orden de Redis con error");
        return (x as { result?: unknown }).result;
      });
    } finally {
      clearTimeout(reloj);
    }
  }

  return {
    async consumir(dia, limite) {
      if (limite <= 0) return { ok: false, motivo: "agotado" }; // 0 = sin IA: ni se pregunta a Redis
      const clave = claveDelDia(dia);
      let usadas: number;
      try {
        const [n] = await pipeline([
          ["INCR", clave],
          ["EXPIRE", clave, CADUCIDAD_S],
        ]);
        if (typeof n !== "number" || !Number.isInteger(n) || n < 1) return { ok: false, motivo: "error" };
        usadas = n;
      } catch {
        return { ok: false, motivo: "error" };
      }
      if (usadas > limite) {
        // Se deshace el INCR para que el contador no pase de N: así, si luego se devuelve un hueco (`devolver`), lo puede usar otro.
        await pipeline([["DECR", clave]]).catch(() => {});
        return { ok: false, motivo: "agotado" };
      }
      return { ok: true, usadas, limite };
    },
    async devolver(dia) {
      await pipeline([["DECR", claveDelDia(dia)]]).catch(() => {});
    },
  };
}
