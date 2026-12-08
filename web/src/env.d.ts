// vite.config.ts の define でビルドのときに埋め込む値
declare const __DUCKDB_WASM_VERSION__: string;
declare const __DUCKDB_WASM_SIZE__: number;
declare const __DATA_SIZES__: Record<string, number>;
