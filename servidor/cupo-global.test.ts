// Tope global de preguntas con IA al día (Upstash Redis simulado con un `fetch` falso: ni red ni credenciales reales).
import { describe, expect, it } from "vitest";
import type { PeticionAgente } from "../src/lib/donde/tipos";
import { manejarAgente, type Dependencias } from "./agente";
import {
  avisosCupoGlobal,
  CADUCIDAD_S,
  claveDelDia,
  credencialesRedis,
  crearCupoGlobal,
  LIMITE_GLOBAL_POR_DEFECTO,
  limiteGlobalDia,
  type CupoGlobal,
} from "./cupo-global";
import { crearCargadorNode } from "./datos";
import { crearPresupuesto, diaMadrid } from "./presupuesto";

const URL_REDIS = "https://falso-redis.upstash.io";
const TOKEN = "token-de-prueba-no-real";
const ENV_REDIS = { KV_REST_API_URL: URL_REDIS, KV_REST_API_TOKEN: TOKEN };

/** Redis en memoria que entiende `/pipeline` con INCR, EXPIRE y DECR, como la API REST de Upstash. */
function redisFalso(opciones: { fallar?: "red" | "500" | "raro" | "lento" } = {}) {
  const valores = new Map<string, number>();
  const caducidades = new Map<string, number>();
  const peticiones: { url: string; auth: string | undefined; ordenes: string[][] }[] = [];
  const f = (async (url: string, init: RequestInit) => {
    const ordenes = JSON.parse(init.body as string) as string[][];
    peticiones.push({ url, auth: (init.headers as Record<string, string>).authorization, ordenes });
    if (opciones.fallar === "red") throw new TypeError("fetch failed");
    if (opciones.fallar === "500") return new Response("error", { status: 500 });
    if (opciones.fallar === "raro") return new Response(JSON.stringify({ hola: 1 }), { status: 200 });
    if (opciones.fallar === "lento") {
      return new Promise<Response>((_, rechazar) => init.signal?.addEventListener("abort", () => rechazar(new DOMException("abortado", "AbortError"))));
    }
    const resultados = ordenes.map(([orden, clave, arg]) => {
      if (orden === "INCR") {
        const v = (valores.get(clave!) ?? 0) + 1;
        valores.set(clave!, v);
        return { result: v };
      }
      if (orden === "DECR") {
        const v = (valores.get(clave!) ?? 0) - 1;
        valores.set(clave!, v);
        return { result: v };
      }
      if (orden === "EXPIRE") {
        caducidades.set(clave!, Number(arg));
        return { result: 1 };
      }
      return { error: `ERR orden desconocida ${orden}` };
    });
    return new Response(JSON.stringify(resultados), { status: 200, headers: { "content-type": "application/json" } });
  }) as unknown as typeof fetch;
  return { fetch: f, valores, caducidades, peticiones };
}

describe("configuración del tope global", () => {
  it("AGENTE_LIMITE_GLOBAL_DIA: 5 por defecto; 0 vale (sin IA); basura vuelve a 5 y avisa", () => {
    expect(LIMITE_GLOBAL_POR_DEFECTO).toBe(5);
    expect(limiteGlobalDia({})).toBe(5);
    expect(limiteGlobalDia({ AGENTE_LIMITE_GLOBAL_DIA: " 12 " })).toBe(12);
    expect(limiteGlobalDia({ AGENTE_LIMITE_GLOBAL_DIA: "0" })).toBe(0);
    for (const malo of ["-1", "2.5", "cinco", "Infinity"]) expect(limiteGlobalDia({ AGENTE_LIMITE_GLOBAL_DIA: malo })).toBe(5);
    expect(avisosCupoGlobal({ ...ENV_REDIS, AGENTE_LIMITE_GLOBAL_DIA: "cinco" }).join(" ")).toMatch(/no es un entero/);
    expect(avisosCupoGlobal(ENV_REDIS)).toEqual([]);
  });

  it("credenciales: la pareja KV_* de Vercel o la UPSTASH_*; solo https; sin mezclar; los avisos no enseñan el token", () => {
    expect(credencialesRedis(ENV_REDIS)).toEqual({ url: URL_REDIS, token: TOKEN });
    expect(credencialesRedis({ UPSTASH_REDIS_REST_URL: `${URL_REDIS}/`, UPSTASH_REDIS_REST_TOKEN: TOKEN })).toEqual({ url: URL_REDIS, token: TOKEN });
    expect(credencialesRedis({ KV_REST_API_URL: URL_REDIS, UPSTASH_REDIS_REST_TOKEN: TOKEN })).toBeNull();
    expect(credencialesRedis({ KV_REST_API_URL: "http://falso-redis.upstash.io", KV_REST_API_TOKEN: TOKEN })).toBeNull();
    expect(credencialesRedis({ KV_REST_API_URL: `${URL_REDIS}/otra/ruta`, KV_REST_API_TOKEN: TOKEN })).toBeNull();
    expect(credencialesRedis({})).toBeNull();
    const avisos = avisosCupoGlobal({ KV_REST_API_URL: "http://x", KV_REST_API_TOKEN: TOKEN }).join(" ");
    expect(avisos).toMatch(/SIN IA/);
    expect(avisos).not.toContain(TOKEN);
  });
});

describe("contador en Redis", () => {
  const DIA = "2026-12-01";

  it("cuenta hasta 5 y la 6.ª se rechaza; el contador no pasa de 5 y la clave caduca a los 2 días", async () => {
    const r = redisFalso();
    const cupo = crearCupoGlobal(ENV_REDIS, r.fetch);
    for (let i = 1; i <= 5; i++) expect(await cupo.consumir(DIA, 5)).toEqual({ ok: true, usadas: i, limite: 5 });
    expect(await cupo.consumir(DIA, 5)).toEqual({ ok: false, motivo: "agotado" });
    expect(await cupo.consumir(DIA, 5)).toEqual({ ok: false, motivo: "agotado" });
    expect(r.valores.get(claveDelDia(DIA))).toBe(5);
    expect(r.caducidades.get(claveDelDia(DIA))).toBe(CADUCIDAD_S);
    expect(r.peticiones[0]!.url).toBe(`${URL_REDIS}/pipeline`);
    expect(r.peticiones[0]!.auth).toBe(`Bearer ${TOKEN}`);
  });

  it("devolver deja el hueco libre para otro; cada día tiene su clave", async () => {
    const r = redisFalso();
    const cupo = crearCupoGlobal(ENV_REDIS, r.fetch);
    for (let i = 0; i < 5; i++) await cupo.consumir(DIA, 5);
    await cupo.devolver(DIA);
    expect((await cupo.consumir(DIA, 5)).ok).toBe(true);
    expect((await cupo.consumir(DIA, 5)).ok).toBe(false);
    expect(await cupo.consumir("2026-12-02", 5)).toEqual({ ok: true, usadas: 1, limite: 5 });
  });

  it("límite 0: sin IA y sin preguntar a Redis", async () => {
    const r = redisFalso();
    expect(await crearCupoGlobal(ENV_REDIS, r.fetch).consumir(DIA, 0)).toEqual({ ok: false, motivo: "agotado" });
    expect(r.peticiones).toHaveLength(0);
  });

  it("falla CERRADO: sin Redis, Redis caído, error 500, respuesta rara o lento (> tiempo)", async () => {
    expect(await crearCupoGlobal({}).consumir(DIA, 5)).toEqual({ ok: false, motivo: "sin_redis" });
    for (const fallar of ["red", "500", "raro"] as const) {
      expect(await crearCupoGlobal(ENV_REDIS, redisFalso({ fallar }).fetch).consumir(DIA, 5)).toEqual({ ok: false, motivo: "error" });
    }
    const t0 = Date.now();
    expect(await crearCupoGlobal(ENV_REDIS, redisFalso({ fallar: "lento" }).fetch, 50).consumir(DIA, 5)).toEqual({ ok: false, motivo: "error" });
    expect(Date.now() - t0).toBeLessThan(2_000);
    // devolver con Redis caído no lanza
    await expect(crearCupoGlobal(ENV_REDIS, redisFalso({ fallar: "red" }).fetch).devolver(DIA)).resolves.toBeUndefined();
  });

  it("en concurrencia (10 a la vez) solo pasan 5", async () => {
    const r = redisFalso();
    const cupo = crearCupoGlobal(ENV_REDIS, r.fetch);
    const res = await Promise.all(Array.from({ length: 10 }, () => cupo.consumir(DIA, 5)));
    expect(res.filter((x) => x.ok)).toHaveLength(5);
    expect(r.valores.get(claveDelDia(DIA))).toBe(5);
  });
});

// ---------------------------------------------------------------- dentro del agente (proveedor de IA simulado)
const cargador = crearCargadorNode(process.cwd(), import.meta.url);
const ENV_AGENTE = { AGENTE_ACTIVO: "1", BASETEN_API_KEY: "clave-de-prueba-no-real", AGENTE_LIMITE_IP_DIA: "100" };
const USO = { prompt_tokens: 2000, completion_tokens: 400 };
const pet = (t: string): PeticionAgente => ({ mensajes: [{ rol: "usuario", texto: t }], contexto: { vista: "donde", servicio: null, radio_m: null, lugar: null } });
const http = (p: PeticionAgente, ip = "10.0.0.1") => ({ metodo: "POST", cuerpo: JSON.stringify(p), ip });

/** Proveedor de IA que siempre contesta un saludo sin cifras (o falla con `estado`). Cuenta las llamadas. */
function proveedor(estado = 200) {
  let llamadas = 0;
  const f = (async () => {
    llamadas++;
    if (estado !== 200) return new Response("fallo", { status: estado });
    return new Response(JSON.stringify({ choices: [{ message: { content: "Hola. Pregúntame por un servicio público de la Comunidad de Madrid." }, finish_reason: "stop" }], usage: USO }), {
      status: 200,
      headers: { "content-type": "application/json" },
    });
  }) as unknown as typeof fetch;
  return { fetch: f, llamadas: () => llamadas };
}

function deps(cupoGlobal: CupoGlobal | null, f: typeof fetch, env: Record<string, string> = ENV_AGENTE): Dependencias & { lineas: Record<string, unknown>[] } {
  const lineas: Record<string, unknown>[] = [];
  return { env, cargador, presupuesto: crearPresupuesto(), cupoGlobal, fetch: f, registrar: (l) => lineas.push(l), espera: async () => {}, lineas };
}

describe("agente con tope global", () => {
  it("6 preguntas de visitantes distintos: 5 con IA y la 6.ª 503 «presupuesto» SIN llamar al proveedor", async () => {
    const r = redisFalso();
    const ia = proveedor();
    const d = deps(crearCupoGlobal(ENV_REDIS, r.fetch), ia.fetch);
    for (let i = 1; i <= 5; i++) {
      const s = await manejarAgente(http(pet("hola"), `10.0.0.${i}`), d);
      expect(s.status).toBe(200);
      expect((s.cuerpo as { modo: string }).modo).toBe("ia");
    }
    expect(ia.llamadas()).toBe(5);
    const sexta = await manejarAgente(http(pet("hola"), "10.0.0.6"), d);
    expect(sexta).toEqual({ status: 503, cuerpo: { error: "agente_no_disponible", motivo: "presupuesto" } });
    expect(ia.llamadas()).toBe(5);
    expect(d.lineas.at(-1)).toMatchObject({ evento: "agente_cupo_global", motivo: "agotado" });
    expect(JSON.stringify(d.lineas)).not.toContain("10.0.0.");
  });

  it("el límite sale de AGENTE_LIMITE_GLOBAL_DIA (2) y lo comparte la misma IP", async () => {
    const r = redisFalso();
    const ia = proveedor();
    const d = deps(crearCupoGlobal(ENV_REDIS, r.fetch), ia.fetch, { ...ENV_AGENTE, AGENTE_LIMITE_GLOBAL_DIA: "2" });
    expect((await manejarAgente(http(pet("hola")), d)).status).toBe(200);
    expect((await manejarAgente(http(pet("hola")), d)).status).toBe(200);
    expect((await manejarAgente(http(pet("hola")), d)).status).toBe(503);
    expect(ia.llamadas()).toBe(2);
  });

  it("sin Redis o con Redis caído: 503 «presupuesto», sin IA y sin gastar la pregunta del visitante", async () => {
    for (const cupo of [crearCupoGlobal({}), crearCupoGlobal(ENV_REDIS, redisFalso({ fallar: "red" }).fetch)]) {
      const ia = proveedor();
      const d = deps(cupo, ia.fetch, { ...ENV_AGENTE, AGENTE_LIMITE_IP_DIA: "1" });
      expect((await manejarAgente(http(pet("hola")), d)).status).toBe(503);
      expect(ia.llamadas()).toBe(0);
      // El visitante conserva su única pregunta: con un tope global que sí deja pasar, la hace con IA.
      d.cupoGlobal = null;
      expect((await manejarAgente(http(pet("hola")), d)).status).toBe(200);
    }
  });

  it("si el proveedor falla sin cobrar nada, se devuelve el hueco del día", async () => {
    const r = redisFalso();
    const cupo = crearCupoGlobal(ENV_REDIS, r.fetch);
    const malo = proveedor(500);
    const s = await manejarAgente(http(pet("hola")), deps(cupo, malo.fetch));
    expect(s.status).toBe(503);
    expect(r.valores.get(claveDelDia(diaMadrid(Date.now())))).toBe(0);
  });

  it("«te quedan N»: el menor entre el cupo del visitante y lo que queda del tope global (R20)", async () => {
    const r = redisFalso();
    const ia = proveedor();
    const d = deps(crearCupoGlobal(ENV_REDIS, r.fetch), ia.fetch); // IP 100, global 5
    for (let i = 1; i <= 5; i++) {
      const s = await manejarAgente(http(pet("hola"), `10.0.1.${i}`), d);
      expect((s.cuerpo as { restantes: number }).restantes).toBe(5 - i);
    }
    // Si el cupo del visitante es menor que lo que queda del global, manda el suyo.
    const d2 = deps(crearCupoGlobal(ENV_REDIS, redisFalso().fetch), proveedor().fetch, { ...ENV_AGENTE, AGENTE_LIMITE_IP_DIA: "2" });
    const s2 = await manejarAgente(http(pet("hola")), d2);
    expect((s2.cuerpo as { restantes: number }).restantes).toBe(1);
    // Sin tope global (tests, evaluación): solo el cupo del visitante.
    const s3 = await manejarAgente(http(pet("hola")), deps(null, proveedor().fetch));
    expect((s3.cuerpo as { restantes: number }).restantes).toBe(99);
  });

  it("una petición mala (400) o apagada no toca el contador", async () => {
    const r = redisFalso();
    const cupo = crearCupoGlobal(ENV_REDIS, r.fetch);
    expect((await manejarAgente({ metodo: "POST", cuerpo: "{no", ip: "1" }, deps(cupo, proveedor().fetch))).status).toBe(400);
    expect((await manejarAgente(http(pet("hola")), deps(cupo, proveedor().fetch, { ...ENV_AGENTE, AGENTE_ACTIVO: "0" }))).status).toBe(503);
    expect(r.peticiones).toHaveLength(0);
  });
});
