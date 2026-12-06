import { mkdir, readFile, writeFile } from "node:fs/promises";
import { dirname, resolve, sep } from "node:path";
import type { AlmacenDocumentos } from "./tipos";

export class AlmacenMemoria implements AlmacenDocumentos {
  readonly archivos = new Map<string, Buffer>();
  async guardar(clave: string, datos: Buffer): Promise<void> {
    this.archivos.set(clave, Buffer.from(datos));
  }
  async leer(clave: string): Promise<Buffer> {
    const d = this.archivos.get(clave);
    if (!d) throw new Error(`No existe el documento ${clave}`);
    return Buffer.from(d);
  }
}

/** Guarda en una carpeta. La clave nunca puede salirse de ella (ni con `..` ni con rutas absolutas). */
export class AlmacenDisco implements AlmacenDocumentos {
  private readonly raiz: string;
  constructor(dir: string) {
    this.raiz = resolve(dir);
  }
  private ruta(clave: string): string {
    const r = resolve(this.raiz, clave);
    if (!r.startsWith(this.raiz + sep)) throw new Error("Clave de almacenamiento inválida");
    return r;
  }
  async guardar(clave: string, datos: Buffer): Promise<void> {
    const r = this.ruta(clave);
    await mkdir(dirname(r), { recursive: true });
    await writeFile(r, datos);
  }
  async leer(clave: string): Promise<Buffer> {
    return readFile(this.ruta(clave));
  }
}
