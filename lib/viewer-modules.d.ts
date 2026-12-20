/**
 * Ambient declarations for the two viewers' libraries that ship without
 * TypeScript types. Only the surface the viewers use is declared.
 */

declare module "opentype.js" {
  export interface OpenTypePath {
    getBoundingBox(): { x1: number; y1: number; x2: number; y2: number };
    toPathData(precision?: number): string;
  }

  export interface OpenTypeGlyph {
    index: number;
    name: string;
    unicode: number | undefined;
    unicodes: number[];
    advanceWidth: number | undefined;
    getPath(x: number, y: number, fontSize: number): OpenTypePath;
  }

  export interface OpenTypeFont {
    names: {
      fullName?: Record<string, string>;
      fontFamily?: Record<string, string>;
      fontSubfamily?: Record<string, string>;
      postScriptName?: Record<string, string>;
    };
    unitsPerEm: number;
    numGlyphs: number;
    ascender: number;
    descender: number;
    tables: {
      head?: { xMin: number; yMin: number; xMax: number; yMax: number };
      os2?: { sTypoAscender?: number; sTypoDescender?: number };
    };
    glyphs: {
      length: number;
      get(index: number): OpenTypeGlyph;
      glyphs: Record<string, OpenTypeGlyph>;
    };
    charToGlyph(char: string): OpenTypeGlyph;
    getPath(text: string, x: number, y: number, fontSize: number): OpenTypePath;
  }

  export function parse(buffer: ArrayBuffer): OpenTypeFont;
  const opentype: { parse: typeof parse };
  export default opentype;
}

declare module "utif" {
  export interface TiffPage {
    width: number;
    height: number;
    [key: string]: unknown;
  }
  export interface TiffIfd {
    width: number;
    height: number;
    [key: string]: unknown;
  }
  export function decode(buffer: ArrayBuffer | Uint8Array): TiffIfd[];
  export function decodeImage(
    buffer: ArrayBuffer | Uint8Array,
    ifd: TiffIfd,
    ifds?: TiffIfd[],
  ): void;
  export function toRGBA8(ifd: TiffIfd): Uint8Array;
  const UTIF: {
    decode: typeof decode;
    decodeImage: typeof decodeImage;
    toRGBA8: typeof toRGBA8;
  };
  export default UTIF;
}
