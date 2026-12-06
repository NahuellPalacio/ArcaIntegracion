import { fileURLToPath } from "node:url";

/**
 * Carpeta con las migraciones SQL de este paquete, en el formato de drizzle-kit (`meta/_journal.json` y
 * `NNNN_*.sql` con sentencias separadas por `--> statement-breakpoint`). Para aplicarlas desde una app:
 *
 *   import { migrate } from "drizzle-orm/node-postgres/migrator";
 *   await migrate(db, { migrationsFolder: rutaMigraciones(), migrationsSchema: "drizzle", migrationsTable: "migraciones_facturacion" });
 *
 * No usar `facturacion` como esquema de las migraciones: la 0000 lo crea y fallaría si ya existiera.
 * Está fuera del índice principal para que un bundler no arrastre `import.meta.url` al código de la app.
 */
export function rutaMigraciones(): string {
  return fileURLToPath(new URL("../drizzle/", import.meta.url));
}
