// T8 (tester): tope global de preguntas con IA. Redis y proveedor SIMULADOS (ni red ni credenciales reales).
import { Readable } from "node:stream";
import type { ServerResponse } from "node:http";
import { afterEach, describe, expect, it, vi } from "vitest";
import type { PeticionAgente } from "../src/lib/donde/tipos";
import { crearClienteAgente } from "../src/lib/donde/clienteAgente";
import { manejarAgente, type Dependencias } from "./agente";
import { claveDelDia, crearCupoGlobal } from "./cupo-global";
import { crearCargadorNode } from "./datos";
import { crearPresupuesto, diaMadrid } from "./presupuesto";
import { atender } from "./vercel";

const URL_REDIS = "https://falso-redis.upstash.io";
const TOKEN = "token-de-prueba-no-real";
const ENV_REDIS = { KV_REST_API_URL: URL_REDIS, KV_REST_API_TOKEN: TOKEN };
const json = (x: unknown, status = 200) => new Response(JSON.stringify(x), { status, headers: { "content-type": "application/json" } });
const DIA = "2026-12-01";

describe("T8: Redis con respuestas raras -> siempre cerrado (error) y nunca una excepción", () => {
  const raras: [string, () => Response | Promise<Response>][] = [
    ["INCR como texto", () => json([{ result: "3" }, { result: 1 }])],
    ["INCR decimal", () => json([{ result: 1.5 }, { result: 1 }])],
    ["INCR 0", () => json([{ result: 0 }, { result: 1 }])],
    ["INCR negativo", () => json([{ result: -2 }, { result: 1 }])],
    ["INCR null", () => json([{ result: null }, { result: 1 }])],
    ["error en la 1.ª orden", () => json([{ error: "ERR" }, { result: 1 }])],
    ["error en EXPIRE", () => json([{ result: 1 }, { error: "ERR" }])],
    ["array más corto", () => json([{ result: 1 }])],
    ["array más largo", () => json([{ result: 1 }, { result: 1 }, { result: 1 }])],
    ["objeto en vez de array", () => json({ result: 1 })],
    ["elementos nulos", () => json([null, null])],
    ["401", () => json({ error: "Unauthorized" }, 401)],
    ["JSON no válido", () => new Response("<html>", { status: 200 })],
    ["cuerpo vacío", () => new Response("", { status: 200 })],
  ];
  for (const [nombre, resp] of raras) {
    it(nombre, async () => {
      const f = (async () => resp()) as unknown as typeof fetch;
      const cupo = crearCupoGlobal(ENV_REDIS, f);
      expect(await cupo.consumir(DIA, 5)).toEqual({ ok: false, motivo: "error" });
    });
  }

  it("cuelgue DESPUÉS de las cabeceras (el cuerpo nunca llega): el tiempo también corta", async () => {
    const f = (async (_u: string, init: RequestInit) => {
      const cuerpo = new ReadableStream({
        start(c) {
          init.signal?.addEventListener("abort", () => c.error(new DOMException("abortado", "AbortError")));
        },
      });
      return new Response(cuerpo, { status: 200 });
    }) as unknown as typeof fetch;
    const t0 = Date.now();
    const r = await crearCupoGlobal(ENV_REDIS, f, 80).consumir(DIA, 5);
    expect(r).toEqual({ ok: false, motivo: "error" });
    expect(Date.now() - t0).toBeLessThan(1500);
  });

  it("fetch que no respeta la señal y no resuelve nunca: NO corta (documentado; fetch real sí respeta abort)", async () => {
    const f = (() => new Promise<Response>(() => {})) as unknown as typeof fetch;
    const r = await Promise.race([crearCupoGlobal(ENV_REDIS, f, 50).consumir(DIA, 5), new Promise((res) => setTimeout(() => res("colgado"), 400))]);
    expect(r).toBe("colgado"); // solo informativo: con el fetch de Node la señal sí rechaza la promesa
  });
});

describe("T8: si DECR falla", () => {
  it("tras un rechazo con DECR caído el contador se queda en N+1: sigue cerrado y no abre huecos de más", async () => {
    let valor = 0;
    let caerDecr = false;
    const f = (async (_u: string, init: RequestInit) => {
      const ord = JSON.parse(init.body as string) as string[][];
      if (ord[0]![0] === "DECR" && caerDecr) throw new TypeError("fetch failed");
      return json(ord.map((o) => (o[0] === "INCR" ? { result: ++valor } : o[0] === "DECR" ? { result: --valor } : { result: 1 })));
    }) as unknown as typeof fetch;
    const cupo = crearCupoGlobal(ENV_REDIS, f);
    for (let i = 0; i < 5; i++) expect((await cupo.consumir(DIA, 2)).ok).toBe(i < 2);
    caerDecr = true;
    expect((await cupo.consumir(DIA, 2)).ok).toBe(false);
    expect((await cupo.consumir(DIA, 2)).ok).toBe(false);
    expect(valor).toBeGreaterThan(2); // perdidos huecos, nunca regalados
  });

  it("devolver con Redis caído no lanza", async () => {
    const f = (async () => {
      throw new TypeError("fetch failed");
    }) as unknown as typeof fetch;
    await expect(crearCupoGlobal(ENV_REDIS, f).devolver(DIA)).resolves.toBeUndefined();
  });
});

// ---------------------------------------------------------------- dentro del agente
const cargador = crearCargadorNode(process.cwd(), import.meta.url);
const ENV_AGENTE = { AGENTE_ACTIVO: "1", BASETEN_API_KEY: "clave-de-prueba-no-real", AGENTE_LIMITE_IP_DIA: "100" };
const USO = { prompt_tokens: 2000, completion_tokens: 400 };
const pet = (t: string): PeticionAgente => ({ mensajes: [{ rol: "usuario", texto: t }], contexto: { vista: "donde", servicio: null, radio_m: null, lugar: null } });
const http = (p: PeticionAgente, ip = "10.0.0.1") => ({ metodo: "POST", cuerpo: JSON.stringify(p), ip });
const texto = (t: string) => json({ choices: [{ message: { content: t }, finish_reason: "stop" }], usage: USO });
const herr = (name: string, args: unknown) =>
  json({ choices: [{ message: { content: null, tool_calls: [{ id: "c0", type: "function", function: { name, arguments: JSON.stringify(args) } }] }, finish_reason: "tool_calls" }], usage: USO });

function redis() {
  const valores = new Map<string, number>();
  const f = (async (_u: string, init: RequestInit) => {
    const ord = JSON.parse(init.body as string) as string[][];
    return json(
      ord.map(([o, k]) => {
        if (o === "INCR") valores.set(k!, (valores.get(k!) ?? 0) + 1);
        if (o === "DECR") valores.set(k!, (valores.get(k!) ?? 0) - 1);
        return { result: valores.get(k!) ?? 1 };
      }),
    );
  }) as unknown as typeof fetch;
  return { f, valores };
}

function montar(r: ReturnType<typeof redis>, fetchIA: typeof fetch, extra: Partial<Dependencias> = {}, env: Record<string, string> = ENV_AGENTE): Dependencias {
  return { env, cargador, presupuesto: crearPresupuesto(), cupoGlobal: crearCupoGlobal(ENV_REDIS, r.f), fetch: fetchIA, registrar: () => {}, espera: async () => {}, ...extra };
}

describe("T8: devolución del hueco global", () => {
  it("llamada pagada y luego texto rechazado (respuesta por plantilla): el hueco NO se devuelve", async () => {
    const r = redis();
    const f = (async () => texto("Hay 123456789 plazas inventadas en total.")) as unknown as typeof fetch;
    const s = await manejarAgente(http(pet("hola")), montar(r, f));
    expect(s.status).toBe(200);
    expect(r.valores.get(claveDelDia(diaMadrid(Date.now())))).toBe(1);
  });

  it("llamada pagada y fallo posterior del proveedor sin resultados: 503 y el hueco NO se devuelve", async () => {
    const r = redis();
    let n = 0;
    const f = (async () => (n++ === 0 ? herr("herramienta_que_no_existe", {}) : json({}, 500))) as unknown as typeof fetch;
    const s = await manejarAgente(http(pet("hola")), montar(r, f));
    expect([503, 504]).toContain(s.status);
    expect(r.valores.get(claveDelDia(diaMadrid(Date.now())))).toBe(1);
  });

  it("proveedor caído sin cobrar: se devuelve UNA sola vez (contador 0, no -1)", async () => {
    const r = redis();
    const f = (async () => json({}, 500)) as unknown as typeof fetch;
    await manejarAgente(http(pet("hola")), montar(r, f));
    expect(r.valores.get(claveDelDia(diaMadrid(Date.now())))).toBe(0);
  });

  it("cambio de día durante la petición: se devuelve en la clave del día en que se contó", async () => {
    const r = redis();
    let t = Date.parse("2026-12-01T22:59:50Z"); // 23:59:50 en Madrid
    const f = (async () => {
      t += 20_000; // ya es 2-dic en Madrid cuando falla el proveedor
      return json({}, 500);
    }) as unknown as typeof fetch;
    await manejarAgente(http(pet("hola")), montar(r, f, { ahora: () => t }));
    expect(diaMadrid(t)).toBe("2026-12-02");
    expect(r.valores.get(claveDelDia("2026-12-01"))).toBe(0);
    expect(r.valores.get(claveDelDia("2026-12-02"))).toBeUndefined();
  });

  it("20 peticiones a la vez con tope 5: solo 5 llegan al proveedor", async () => {
    const r = redis();
    let llamadas = 0;
    const f = (async () => {
      llamadas++;
      await new Promise((x) => setTimeout(x, 5));
      return texto("Hola. Pregúntame por un servicio público de la Comunidad de Madrid.");
    }) as unknown as typeof fetch;
    const d = montar(r, f);
    const res = await Promise.all(Array.from({ length: 20 }, (_, i) => manejarAgente(http(pet("hola"), `10.1.0.${i}`), d)));
    expect(res.filter((s) => s.status === 200)).toHaveLength(5);
    expect(res.filter((s) => s.status === 503)).toHaveLength(15);
    expect(llamadas).toBe(5);
    expect(r.valores.get(claveDelDia(diaMadrid(Date.now())))).toBe(5);
  });

  it("20 a la vez con el proveedor fallando sin cobrar: el contador acaba en 0 (ni negativo ni colgado)", async () => {
    const r = redis();
    const f = (async () => json({}, 500)) as unknown as typeof fetch;
    const d = montar(r, f);
    await Promise.all(Array.from({ length: 20 }, (_, i) => manejarAgente(http(pet("hola"), `10.2.0.${i}`), d)));
    expect(r.valores.get(claveDelDia(diaMadrid(Date.now())))).toBe(0);
  });
});

describe("T8: adaptador de Vercel sin Redis", () => {
  afterEach(() => vi.unstubAllGlobals());
  it("entorno con IA activa pero sin Redis: 503 presupuesto, sin tocar la red y sin filtrar credenciales", async () => {
    const red = vi.fn(async () => {
      throw new Error("red real prohibida");
    });
    vi.stubGlobal("fetch", red);
    const r = { statusCode: 0, cuerpo: "", setHeader: () => r, end: (c: string) => { r.cuerpo = c; } };
    const req = Object.assign(Readable.from([JSON.stringify(pet("hola"))]), { method: "POST", headers: { "content-type": "application/json" }, socket: { remoteAddress: "9.9.9.9" } });
    await atender(req as never, r as unknown as ServerResponse, { ...ENV_AGENTE });
    expect(r.statusCode).toBe(503);
    expect(JSON.parse(r.cuerpo)).toEqual({ error: "agente_no_disponible", motivo: "presupuesto" });
    expect(red).not.toHaveBeenCalled();
  });
});

describe("T8: la web con el 503 «presupuesto»", () => {
  it("responde por reglas y la SIGUIENTE pregunta vuelve a probar el servidor (sin bloqueo)", async () => {
    let llamadas = 0;
    let hayCupo = false;
    const f = (async () => {
      llamadas++;
      return hayCupo
        ? json({ texto: "Respuesta con IA.", acciones: [], pasos: [], modo: "ia", restantes: 1, limite: 5 })
        : json({ error: "agente_no_disponible", motivo: "presupuesto" }, 503);
    }) as unknown as typeof fetch;
    const local = async () => ({ texto: "Respuesta local.", acciones: [], pasos: [], modo: "reglas" as const, restantes: null });
    const c = crearClienteAgente({ fetch: f, local });
    const a = await c.preguntar(pet("hola"));
    expect(a).toMatchObject({ via: "local", motivo: "presupuesto" });
    expect(a.aviso).toBeTruthy();
    hayCupo = true; // p. ej. al día siguiente
    const b = await c.preguntar(pet("hola"));
    expect(b).toMatchObject({ via: "api", motivo: null });
    expect(llamadas).toBe(2);
  });
});
