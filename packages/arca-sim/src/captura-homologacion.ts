/**
 * Catálogos REALES de ARCA, capturados de homologación el 2026-12-06 con FEParamGet* (smoke con ARCA_CAPTURAR=1).
 * Son datos públicos de catálogo. NO EDITAR A MANO: regenerar con `pnpm --filter @nahuellpalacio/arca-sim importar-captura`.
 */
export type FilaCatalogo = Readonly<Record<string, string>>;

export const CAPTURA = {
  "tiposCbte": [
    {
      "Id": "1",
      "Desc": "Factura A",
      "FchDesde": "20100917",
      "FchHasta": "NULL"
    },
    {
      "Id": "2",
      "Desc": "Nota de Débito A",
      "FchDesde": "20100917",
      "FchHasta": "NULL"
    },
    {
      "Id": "3",
      "Desc": "Nota de Crédito A",
      "FchDesde": "20100917",
      "FchHasta": "NULL"
    },
    {
      "Id": "6",
      "Desc": "Factura B",
      "FchDesde": "20100917",
      "FchHasta": "NULL"
    },
    {
      "Id": "7",
      "Desc": "Nota de Débito B",
      "FchDesde": "20100917",
      "FchHasta": "NULL"
    },
    {
      "Id": "8",
      "Desc": "Nota de Crédito B",
      "FchDesde": "20100917",
      "FchHasta": "NULL"
    },
    {
      "Id": "4",
      "Desc": "Recibos A",
      "FchDesde": "20100917",
      "FchHasta": "NULL"
    },
    {
      "Id": "5",
      "Desc": "Notas de Venta al contado A",
      "FchDesde": "20100917",
      "FchHasta": "NULL"
    },
    {
      "Id": "9",
      "Desc": "Recibos B",
      "FchDesde": "20100917",
      "FchHasta": "NULL"
    },
    {
      "Id": "10",
      "Desc": "Notas de Venta al contado B",
      "FchDesde": "20100917",
      "FchHasta": "NULL"
    },
    {
      "Id": "63",
      "Desc": "Liquidacion A",
      "FchDesde": "20100917",
      "FchHasta": "NULL"
    },
    {
      "Id": "64",
      "Desc": "Liquidacion B",
      "FchDesde": "20100917",
      "FchHasta": "NULL"
    },
    {
      "Id": "34",
      "Desc": "Cbtes. A del Anexo I, Apartado A,inc.f),R.G.Nro. 1415",
      "FchDesde": "20100917",
      "FchHasta": "NULL"
    },
    {
      "Id": "35",
      "Desc": "Cbtes. B del Anexo I,Apartado A,inc. f),R.G. Nro. 1415",
      "FchDesde": "20100917",
      "FchHasta": "NULL"
    },
    {
      "Id": "39",
      "Desc": "Otros comprobantes A que cumplan con R.G.Nro. 1415",
      "FchDesde": "20100917",
      "FchHasta": "NULL"
    },
    {
      "Id": "40",
      "Desc": "Otros comprobantes B que cumplan con R.G.Nro. 1415",
      "FchDesde": "20100917",
      "FchHasta": "NULL"
    },
    {
      "Id": "60",
      "Desc": "Cta de Vta y Liquido prod. A",
      "FchDesde": "20100917",
      "FchHasta": "NULL"
    },
    {
      "Id": "61",
      "Desc": "Cta de Vta y Liquido prod. B",
      "FchDesde": "20100917",
      "FchHasta": "NULL"
    },
    {
      "Id": "11",
      "Desc": "Factura C",
      "FchDesde": "20110330",
      "FchHasta": "NULL"
    },
    {
      "Id": "12",
      "Desc": "Nota de Débito C",
      "FchDesde": "20110330",
      "FchHasta": "NULL"
    },
    {
      "Id": "13",
      "Desc": "Nota de Crédito C",
      "FchDesde": "20110330",
      "FchHasta": "NULL"
    },
    {
      "Id": "15",
      "Desc": "Recibo C",
      "FchDesde": "20110330",
      "FchHasta": "NULL"
    },
    {
      "Id": "49",
      "Desc": "Comprobante de Compra de Bienes Usados a Consumidor Final",
      "FchDesde": "20130401",
      "FchHasta": "NULL"
    },
    {
      "Id": "51",
      "Desc": "Factura A con Leyenda \"Operación Sujeta a Retención\"",
      "FchDesde": "20150522",
      "FchHasta": "NULL"
    },
    {
      "Id": "52",
      "Desc": "Nota de Débito A con Leyenda \"Operación Sujeta a Retención\"",
      "FchDesde": "20150522",
      "FchHasta": "NULL"
    },
    {
      "Id": "53",
      "Desc": "Nota de Crédito A con Leyenda \"Operación Sujeta a Retención\"",
      "FchDesde": "20150522",
      "FchHasta": "NULL"
    },
    {
      "Id": "54",
      "Desc": "Recibo A con Leyenda \"Operación Sujeta a Retención\"",
      "FchDesde": "20150522",
      "FchHasta": "NULL"
    },
    {
      "Id": "201",
      "Desc": "Factura de Crédito electrónica MiPyMEs (FCE) A",
      "FchDesde": "20181226",
      "FchHasta": "NULL"
    },
    {
      "Id": "202",
      "Desc": "Nota de Débito electrónica MiPyMEs (FCE) A",
      "FchDesde": "20181226",
      "FchHasta": "NULL"
    },
    {
      "Id": "203",
      "Desc": "Nota de Crédito electrónica MiPyMEs (FCE) A",
      "FchDesde": "20181226",
      "FchHasta": "NULL"
    },
    {
      "Id": "206",
      "Desc": "Factura de Crédito electrónica MiPyMEs (FCE) B",
      "FchDesde": "20181226",
      "FchHasta": "NULL"
    },
    {
      "Id": "207",
      "Desc": "Nota de Débito electrónica MiPyMEs (FCE) B",
      "FchDesde": "20181226",
      "FchHasta": "NULL"
    },
    {
      "Id": "208",
      "Desc": "Nota de Crédito electrónica MiPyMEs (FCE) B",
      "FchDesde": "20181226",
      "FchHasta": "NULL"
    },
    {
      "Id": "211",
      "Desc": "Factura de Crédito electrónica MiPyMEs (FCE) C",
      "FchDesde": "20181226",
      "FchHasta": "NULL"
    },
    {
      "Id": "212",
      "Desc": "Nota de Débito electrónica MiPyMEs (FCE) C",
      "FchDesde": "20181226",
      "FchHasta": "NULL"
    },
    {
      "Id": "213",
      "Desc": "Nota de Crédito electrónica MiPyMEs (FCE) C",
      "FchDesde": "20181226",
      "FchHasta": "NULL"
    }
  ],
  "tiposDoc": [
    {
      "Id": "80",
      "Desc": "CUIT",
      "FchDesde": "20080725",
      "FchHasta": "NULL"
    },
    {
      "Id": "86",
      "Desc": "CUIL",
      "FchDesde": "20080725",
      "FchHasta": "NULL"
    },
    {
      "Id": "87",
      "Desc": "CDI",
      "FchDesde": "20080725",
      "FchHasta": "NULL"
    },
    {
      "Id": "89",
      "Desc": "LE",
      "FchDesde": "20080725",
      "FchHasta": "NULL"
    },
    {
      "Id": "90",
      "Desc": "LC",
      "FchDesde": "20080725",
      "FchHasta": "NULL"
    },
    {
      "Id": "91",
      "Desc": "CI Extranjera",
      "FchDesde": "20080725",
      "FchHasta": "NULL"
    },
    {
      "Id": "92",
      "Desc": "en trámite",
      "FchDesde": "20080725",
      "FchHasta": "NULL"
    },
    {
      "Id": "93",
      "Desc": "Acta Nacimiento",
      "FchDesde": "20080725",
      "FchHasta": "NULL"
    },
    {
      "Id": "95",
      "Desc": "CI Bs. As. RNP",
      "FchDesde": "20080725",
      "FchHasta": "NULL"
    },
    {
      "Id": "96",
      "Desc": "DNI",
      "FchDesde": "20080725",
      "FchHasta": "NULL"
    },
    {
      "Id": "94",
      "Desc": "Pasaporte",
      "FchDesde": "20080725",
      "FchHasta": "NULL"
    },
    {
      "Id": "0",
      "Desc": "CI Policía Federal",
      "FchDesde": "20080725",
      "FchHasta": "NULL"
    },
    {
      "Id": "1",
      "Desc": "CI Buenos Aires",
      "FchDesde": "20080725",
      "FchHasta": "NULL"
    },
    {
      "Id": "2",
      "Desc": "CI Catamarca",
      "FchDesde": "20080725",
      "FchHasta": "NULL"
    },
    {
      "Id": "3",
      "Desc": "CI Córdoba",
      "FchDesde": "20080725",
      "FchHasta": "NULL"
    },
    {
      "Id": "4",
      "Desc": "CI Corrientes",
      "FchDesde": "20080728",
      "FchHasta": "NULL"
    },
    {
      "Id": "5",
      "Desc": "CI Entre Ríos",
      "FchDesde": "20080728",
      "FchHasta": "NULL"
    },
    {
      "Id": "6",
      "Desc": "CI Jujuy",
      "FchDesde": "20080728",
      "FchHasta": "NULL"
    },
    {
      "Id": "7",
      "Desc": "CI Mendoza",
      "FchDesde": "20080728",
      "FchHasta": "NULL"
    },
    {
      "Id": "8",
      "Desc": "CI La Rioja",
      "FchDesde": "20080728",
      "FchHasta": "NULL"
    },
    {
      "Id": "9",
      "Desc": "CI Salta",
      "FchDesde": "20080728",
      "FchHasta": "NULL"
    },
    {
      "Id": "10",
      "Desc": "CI San Juan",
      "FchDesde": "20080728",
      "FchHasta": "NULL"
    },
    {
      "Id": "11",
      "Desc": "CI San Luis",
      "FchDesde": "20080728",
      "FchHasta": "NULL"
    },
    {
      "Id": "12",
      "Desc": "CI Santa Fe",
      "FchDesde": "20080728",
      "FchHasta": "NULL"
    },
    {
      "Id": "13",
      "Desc": "CI Santiago del Estero",
      "FchDesde": "20080728",
      "FchHasta": "NULL"
    },
    {
      "Id": "14",
      "Desc": "CI Tucumán",
      "FchDesde": "20080728",
      "FchHasta": "NULL"
    },
    {
      "Id": "16",
      "Desc": "CI Chaco",
      "FchDesde": "20080728",
      "FchHasta": "NULL"
    },
    {
      "Id": "17",
      "Desc": "CI Chubut",
      "FchDesde": "20080728",
      "FchHasta": "NULL"
    },
    {
      "Id": "18",
      "Desc": "CI Formosa",
      "FchDesde": "20080728",
      "FchHasta": "NULL"
    },
    {
      "Id": "19",
      "Desc": "CI Misiones",
      "FchDesde": "20080728",
      "FchHasta": "NULL"
    },
    {
      "Id": "20",
      "Desc": "CI Neuquén",
      "FchDesde": "20080728",
      "FchHasta": "NULL"
    },
    {
      "Id": "21",
      "Desc": "CI La Pampa",
      "FchDesde": "20080728",
      "FchHasta": "NULL"
    },
    {
      "Id": "22",
      "Desc": "CI Río Negro",
      "FchDesde": "20080728",
      "FchHasta": "NULL"
    },
    {
      "Id": "23",
      "Desc": "CI Santa Cruz",
      "FchDesde": "20080728",
      "FchHasta": "NULL"
    },
    {
      "Id": "24",
      "Desc": "CI Tierra del Fuego",
      "FchDesde": "20080728",
      "FchHasta": "NULL"
    },
    {
      "Id": "99",
      "Desc": "Doc. (Otro)",
      "FchDesde": "20080728",
      "FchHasta": "NULL"
    }
  ],
  "tiposIva": [
    {
      "Id": "3",
      "Desc": "0%",
      "FchDesde": "20090220",
      "FchHasta": "NULL"
    },
    {
      "Id": "4",
      "Desc": "10.5%",
      "FchDesde": "20090220",
      "FchHasta": "NULL"
    },
    {
      "Id": "5",
      "Desc": "21%",
      "FchDesde": "20090220",
      "FchHasta": "NULL"
    },
    {
      "Id": "6",
      "Desc": "27%",
      "FchDesde": "20090220",
      "FchHasta": "NULL"
    },
    {
      "Id": "8",
      "Desc": "5%",
      "FchDesde": "20141020",
      "FchHasta": "NULL"
    },
    {
      "Id": "9",
      "Desc": "2.5%",
      "FchDesde": "20141020",
      "FchHasta": "NULL"
    }
  ],
  "monedas": [
    {
      "Id": "PES",
      "Desc": "Pesos Argentinos",
      "FchDesde": "20090403",
      "FchHasta": "NULL"
    },
    {
      "Id": "DOL",
      "Desc": "Dólar Estadounidense",
      "FchDesde": "20090403",
      "FchHasta": "NULL"
    },
    {
      "Id": "002",
      "Desc": "Dólar Libre EEUU",
      "FchDesde": "20090416",
      "FchHasta": "NULL"
    },
    {
      "Id": "010",
      "Desc": "Pesos Mejicanos",
      "FchDesde": "20090403",
      "FchHasta": "NULL"
    },
    {
      "Id": "011",
      "Desc": "Pesos Uruguayos",
      "FchDesde": "20090403",
      "FchHasta": "NULL"
    },
    {
      "Id": "014",
      "Desc": "Coronas Danesas",
      "FchDesde": "20090403",
      "FchHasta": "NULL"
    },
    {
      "Id": "015",
      "Desc": "Coronas Noruegas",
      "FchDesde": "20090403",
      "FchHasta": "NULL"
    },
    {
      "Id": "016",
      "Desc": "Coronas Suecas",
      "FchDesde": "20090403",
      "FchHasta": "NULL"
    },
    {
      "Id": "018",
      "Desc": "Dólar Canadiense",
      "FchDesde": "20090403",
      "FchHasta": "NULL"
    },
    {
      "Id": "019",
      "Desc": "Yens",
      "FchDesde": "20090403",
      "FchHasta": "NULL"
    },
    {
      "Id": "021",
      "Desc": "Libra Esterlina",
      "FchDesde": "20090403",
      "FchHasta": "NULL"
    },
    {
      "Id": "023",
      "Desc": "Bolívar Venezolano",
      "FchDesde": "20090403",
      "FchHasta": "NULL"
    },
    {
      "Id": "024",
      "Desc": "Corona Checa",
      "FchDesde": "20090403",
      "FchHasta": "NULL"
    },
    {
      "Id": "025",
      "Desc": "Dinar Serbio",
      "FchDesde": "20090403",
      "FchHasta": "NULL"
    },
    {
      "Id": "026",
      "Desc": "Dólar Australiano",
      "FchDesde": "20090403",
      "FchHasta": "NULL"
    },
    {
      "Id": "028",
      "Desc": "Florín (Antillas Holandesas)",
      "FchDesde": "20090403",
      "FchHasta": "NULL"
    },
    {
      "Id": "029",
      "Desc": "Güaraní",
      "FchDesde": "20090403",
      "FchHasta": "NULL"
    },
    {
      "Id": "031",
      "Desc": "Peso Boliviano",
      "FchDesde": "20090403",
      "FchHasta": "NULL"
    },
    {
      "Id": "032",
      "Desc": "Peso Colombiano",
      "FchDesde": "20090403",
      "FchHasta": "NULL"
    },
    {
      "Id": "033",
      "Desc": "Peso Chileno",
      "FchDesde": "20090403",
      "FchHasta": "NULL"
    },
    {
      "Id": "034",
      "Desc": "Rand Sudafricano",
      "FchDesde": "20090403",
      "FchHasta": "NULL"
    },
    {
      "Id": "051",
      "Desc": "Dólar de Hong Kong",
      "FchDesde": "20090403",
      "FchHasta": "NULL"
    },
    {
      "Id": "052",
      "Desc": "Dólar de Singapur",
      "FchDesde": "20090403",
      "FchHasta": "NULL"
    },
    {
      "Id": "053",
      "Desc": "Dólar de Jamaica",
      "FchDesde": "20090403",
      "FchHasta": "NULL"
    },
    {
      "Id": "054",
      "Desc": "Dólar de Taiwan",
      "FchDesde": "20090403",
      "FchHasta": "NULL"
    },
    {
      "Id": "055",
      "Desc": "Quetzal Guatemalteco",
      "FchDesde": "20090403",
      "FchHasta": "NULL"
    },
    {
      "Id": "056",
      "Desc": "Forint (Hungría)",
      "FchDesde": "20090403",
      "FchHasta": "NULL"
    },
    {
      "Id": "057",
      "Desc": "Baht (Tailandia)",
      "FchDesde": "20090403",
      "FchHasta": "NULL"
    },
    {
      "Id": "059",
      "Desc": "Dinar Kuwaiti",
      "FchDesde": "20090403",
      "FchHasta": "NULL"
    },
    {
      "Id": "012",
      "Desc": "Real",
      "FchDesde": "20090403",
      "FchHasta": "NULL"
    },
    {
      "Id": "030",
      "Desc": "Shekel (Israel)",
      "FchDesde": "20090403",
      "FchHasta": "NULL"
    },
    {
      "Id": "035",
      "Desc": "Nuevo Sol Peruano",
      "FchDesde": "20090403",
      "FchHasta": "NULL"
    },
    {
      "Id": "060",
      "Desc": "Euro",
      "FchDesde": "20090403",
      "FchHasta": "NULL"
    },
    {
      "Id": "040",
      "Desc": "Leu Rumano",
      "FchDesde": "20090415",
      "FchHasta": "NULL"
    },
    {
      "Id": "042",
      "Desc": "Peso Dominicano",
      "FchDesde": "20090415",
      "FchHasta": "NULL"
    },
    {
      "Id": "043",
      "Desc": "Balboas Panameñas",
      "FchDesde": "20090415",
      "FchHasta": "NULL"
    },
    {
      "Id": "044",
      "Desc": "Córdoba Nicaragüense",
      "FchDesde": "20090415",
      "FchHasta": "NULL"
    },
    {
      "Id": "045",
      "Desc": "Dirham Marroquí",
      "FchDesde": "20090415",
      "FchHasta": "NULL"
    },
    {
      "Id": "046",
      "Desc": "Libra Egipcia",
      "FchDesde": "20090415",
      "FchHasta": "NULL"
    },
    {
      "Id": "047",
      "Desc": "Riyal Saudita",
      "FchDesde": "20090415",
      "FchHasta": "NULL"
    },
    {
      "Id": "061",
      "Desc": "Zloty Polaco",
      "FchDesde": "20090415",
      "FchHasta": "NULL"
    },
    {
      "Id": "062",
      "Desc": "Rupia Hindú",
      "FchDesde": "20090415",
      "FchHasta": "NULL"
    },
    {
      "Id": "063",
      "Desc": "Lempira Hondureña",
      "FchDesde": "20090415",
      "FchHasta": "NULL"
    },
    {
      "Id": "064",
      "Desc": "Yuan (Rep. Pop. China)",
      "FchDesde": "20090415",
      "FchHasta": "NULL"
    },
    {
      "Id": "009",
      "Desc": "Franco Suizo",
      "FchDesde": "20091110",
      "FchHasta": "NULL"
    },
    {
      "Id": "041",
      "Desc": "Derechos Especiales de Giro",
      "FchDesde": "20100125",
      "FchHasta": "NULL"
    },
    {
      "Id": "049",
      "Desc": "Gramos de Oro Fino",
      "FchDesde": "20100125",
      "FchHasta": "NULL"
    },
    {
      "Id": "RUB",
      "Desc": "Rublo (Rusia)",
      "FchDesde": "20250115",
      "FchHasta": "NULL"
    },
    {
      "Id": "NZD",
      "Desc": "Dólar Neozelandes",
      "FchDesde": "20250115",
      "FchHasta": "NULL"
    }
  ],
  "tributos": [
    {
      "Id": "1",
      "Desc": "Impuestos nacionales",
      "FchDesde": "20100917",
      "FchHasta": "NULL"
    },
    {
      "Id": "2",
      "Desc": "Impuestos provinciales",
      "FchDesde": "20100917",
      "FchHasta": "NULL"
    },
    {
      "Id": "3",
      "Desc": "Impuestos municipales",
      "FchDesde": "20100917",
      "FchHasta": "NULL"
    },
    {
      "Id": "4",
      "Desc": "Impuestos Internos",
      "FchDesde": "20100917",
      "FchHasta": "NULL"
    },
    {
      "Id": "99",
      "Desc": "Otro",
      "FchDesde": "20100917",
      "FchHasta": "NULL"
    },
    {
      "Id": "5",
      "Desc": "IIBB",
      "FchDesde": "20170719",
      "FchHasta": "NULL"
    },
    {
      "Id": "6",
      "Desc": "Percepción de IVA",
      "FchDesde": "20170719",
      "FchHasta": "NULL"
    },
    {
      "Id": "7",
      "Desc": "Percepción de IIBB",
      "FchDesde": "20170719",
      "FchHasta": "NULL"
    },
    {
      "Id": "8",
      "Desc": "Percepciones por Impuestos Municipales",
      "FchDesde": "20170719",
      "FchHasta": "NULL"
    },
    {
      "Id": "9",
      "Desc": "Otras Percepciones",
      "FchDesde": "20170719",
      "FchHasta": "NULL"
    },
    {
      "Id": "13",
      "Desc": "Percepción de IVA a no Categorizado",
      "FchDesde": "20170719",
      "FchHasta": "NULL"
    }
  ],
  "conceptos": [
    {
      "Id": "1",
      "Desc": "Producto",
      "FchDesde": "20100917",
      "FchHasta": "NULL"
    },
    {
      "Id": "2",
      "Desc": "Servicios",
      "FchDesde": "20100917",
      "FchHasta": "NULL"
    },
    {
      "Id": "3",
      "Desc": "Productos y Servicios",
      "FchDesde": "20100917",
      "FchHasta": "NULL"
    }
  ],
  "condicionIvaReceptor": [
    {
      "Id": "1",
      "Desc": "IVA Responsable Inscripto",
      "Cmp_Clase": "A"
    },
    {
      "Id": "6",
      "Desc": "Responsable Monotributo",
      "Cmp_Clase": "A"
    },
    {
      "Id": "13",
      "Desc": "Monotributista Social",
      "Cmp_Clase": "A"
    },
    {
      "Id": "16",
      "Desc": "Monotributo Trabajador Independiente Promovido",
      "Cmp_Clase": "A"
    },
    {
      "Id": "4",
      "Desc": "IVA Sujeto Exento",
      "Cmp_Clase": "B"
    },
    {
      "Id": "5",
      "Desc": "Consumidor Final",
      "Cmp_Clase": "B"
    },
    {
      "Id": "7",
      "Desc": "Sujeto No Categorizado",
      "Cmp_Clase": "B"
    },
    {
      "Id": "8",
      "Desc": "Proveedor del Exterior",
      "Cmp_Clase": "B"
    },
    {
      "Id": "9",
      "Desc": "Cliente del Exterior",
      "Cmp_Clase": "B"
    },
    {
      "Id": "10",
      "Desc": "IVA Liberado – Ley N° 19.640",
      "Cmp_Clase": "B"
    },
    {
      "Id": "15",
      "Desc": "IVA No Alcanzado",
      "Cmp_Clase": "B"
    },
    {
      "Id": "1",
      "Desc": "IVA Responsable Inscripto",
      "Cmp_Clase": "C"
    },
    {
      "Id": "6",
      "Desc": "Responsable Monotributo",
      "Cmp_Clase": "C"
    },
    {
      "Id": "13",
      "Desc": "Monotributista Social",
      "Cmp_Clase": "C"
    },
    {
      "Id": "16",
      "Desc": "Monotributo Trabajador Independiente Promovido",
      "Cmp_Clase": "C"
    },
    {
      "Id": "4",
      "Desc": "IVA Sujeto Exento",
      "Cmp_Clase": "C"
    },
    {
      "Id": "7",
      "Desc": "Sujeto No Categorizado",
      "Cmp_Clase": "C"
    },
    {
      "Id": "8",
      "Desc": "Proveedor del Exterior",
      "Cmp_Clase": "C"
    },
    {
      "Id": "9",
      "Desc": "Cliente del Exterior",
      "Cmp_Clase": "C"
    },
    {
      "Id": "10",
      "Desc": "IVA Liberado – Ley N° 19.640",
      "Cmp_Clase": "C"
    },
    {
      "Id": "15",
      "Desc": "IVA No Alcanzado",
      "Cmp_Clase": "C"
    },
    {
      "Id": "5",
      "Desc": "Consumidor Final",
      "Cmp_Clase": "C"
    }
  ]
} as const satisfies Record<string, readonly FilaCatalogo[]>;
