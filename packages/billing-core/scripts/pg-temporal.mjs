#!/usr/bin/env node
/**
 * Postgres DESCARTABLE para probar la concurrencia entre conexiones (lo que PGlite, con una sola conexión, no puede ejercitar).
 *
 * No usa Docker ni toca ningún Postgres instalado: crea un clúster propio con `initdb`, con los binarios de un Postgres que ya
 * esté en la máquina, en su propio puerto y con autenticación `trust` solo en localhost. Sin contraseñas ni credenciales.
 *
 *   node scripts/pg-temporal.mjs test [archivos…]   levanta el clúster y corre las pruebas contra él (pnpm test:pg); sin archivos, todas las del paquete
 *   node scripts/pg-temporal.mjs start    levanta el clúster (lo crea si no existe) e imprime la URL
 *   node scripts/pg-temporal.mjs stop     lo apaga
 *   node scripts/pg-temporal.mjs clean    lo apaga y borra sus datos
 *   node scripts/pg-temporal.mjs url      imprime la URL
 *
 * Variables: PG_BIN (carpeta con initdb y pg_ctl; si no, se busca en los lugares habituales), PG_TEST_PORT (default 54329),
 * PG_TEST_DIR (default <tmp>/arca-pg-test).
 *
 * A mano:  TEST_DATABASE_URL=$(node scripts/pg-temporal.mjs url) pnpm test
 */
import { spawnSync } from "node:child_process";
import { existsSync, readFileSync, rmSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";

const PUERTO = Number(process.env.PG_TEST_PORT ?? 54329);
const DIR = process.env.PG_TEST_DIR ?? join(tmpdir(), "arca-pg-test");
const exe = (n) => (process.platform === "win32" ? `${n}.exe` : n);
const URL_BASE = `postgres://postgres@localhost:${PUERTO}/postgres`;

const versiones = [18, 17, 16, 15, 14];
const candidatos = [
  process.env.PG_BIN,
  ...versiones.map((v) => `C:/Program Files/PostgreSQL/${v}/bin`),
  ...versiones.map((v) => `/usr/lib/postgresql/${v}/bin`),
  ...versiones.map((v) => `/opt/homebrew/opt/postgresql@${v}/bin`),
  "/usr/local/bin",
  "/opt/homebrew/bin",
].filter(Boolean);
const bin = candidatos.find((d) => existsSync(join(d, exe("pg_ctl"))) && existsSync(join(d, exe("initdb"))));

function correr(programa, args, opts = {}) {
  const r = spawnSync(join(bin, exe(programa)), args, { encoding: "utf8", stdio: ["ignore", "pipe", "pipe"], ...opts });
  return r;
}
function fallar(msg) {
  console.error(msg);
  process.exit(1);
}
const corriendo = () => existsSync(join(DIR, "postmaster.pid")) && correr("pg_ctl", ["-D", DIR, "status"]).status === 0;

const cmd = process.argv[2];
if (cmd === "url") {
  console.log(URL_BASE);
  process.exit(0);
}
if (!["start", "stop", "clean", "test"].includes(cmd ?? "")) fallar("Uso: node scripts/pg-temporal.mjs start | test | stop | clean | url");
if (!bin) fallar("No encontré initdb/pg_ctl. Indicá la carpeta de los binarios de PostgreSQL en PG_BIN.");

if (cmd === "start" || cmd === "test") {
  if (!corriendo()) levantar();
  if (cmd === "start") {
    console.log(URL_BASE);
    process.exit(0);
  }
  // test: las pruebas contra este clúster, desde el paquete donde se corre (billing-core, billing-worker...); el clúster queda arriba
  // para volver a correrlas (pnpm pg:stop lo apaga)
  const vitest = join(process.cwd(), "node_modules", "vitest", "vitest.mjs");
  if (!existsSync(vitest)) fallar("Corré este comando desde la carpeta de un paquete (no encuentro node_modules/vitest).");
  const r = spawnSync(process.execPath, [vitest, "run", ...process.argv.slice(3)], { stdio: "inherit", env: { ...process.env, TEST_DATABASE_URL: URL_BASE } });
  process.exit(r.status ?? 1);
} else {
  if (corriendo()) {
    const r = correr("pg_ctl", ["-D", DIR, "-m", "fast", "-w", "stop"]);
    if (r.status !== 0) fallar(`pg_ctl stop falló:
${r.stderr}${r.stdout}`);
  }
  if (cmd === "clean") rmSync(DIR, { recursive: true, force: true });
  console.log(cmd === "clean" ? "apagado y borrado" : "apagado");
}

function levantar() {
  if (!existsSync(join(DIR, "PG_VERSION"))) {
    const r = correr("initdb", ["-D", DIR, "-U", "postgres", "-A", "trust", "-E", "UTF8", "--locale=C"]);
    if (r.status !== 0) fallar(`initdb falló:\n${r.stderr}${r.stdout}`);
  }
  // El servidor queda corriendo de fondo y HEREDA las tuberías de salida de quien lo lanza: con tuberías, en Windows spawnSync
  // espera a que se cierren (o sea, para siempre). Por eso acá se ignora la salida y los errores se leen del log del servidor.
  const r = correr("pg_ctl", ["-D", DIR, "-l", join(DIR, "servidor.log"), "-w", "-t", "60", "-o", `-p ${PUERTO} -c listen_addresses=localhost -c fsync=off -c max_connections=200`, "start"], {
    stdio: ["ignore", "ignore", "ignore"],
  });
  if (r.status !== 0) {
    const log = existsSync(join(DIR, "servidor.log")) ? readFileSync(join(DIR, "servidor.log"), "utf8").slice(-1500) : "(sin log)";
    fallar(`pg_ctl start falló (código ${r.status}). Fin del log del servidor:\n${log}`);
  }
}
