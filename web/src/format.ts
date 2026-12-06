// 型名と値の表し方を DuckDB の CLI にそろえる（エンジンと軽量モードの両方で使う）

const TYPE_NAMES: Record<string, string> = {
  TINYINT: 'int8',
  SMALLINT: 'int16',
  INTEGER: 'int32',
  BIGINT: 'int64',
  HUGEINT: 'int128',
  UTINYINT: 'uint8',
  USMALLINT: 'uint16',
  UINTEGER: 'uint32',
  UBIGINT: 'uint64',
  UHUGEINT: 'uint128',
};

/** DuckDB の SQL の型名（BIGINT, VARCHAR[] など）を CLI の表記（int64, varchar[]）にする */
export function displayType(sqlType: string): string {
  const t = sqlType.trim().toUpperCase();
  if (t.endsWith('[]')) return `${displayType(t.slice(0, -2))}[]`;
  return TYPE_NAMES[t] ?? t.toLowerCase();
}

export function formatNumber(value: number, type: string): string {
  // CLI は整数になった double も 3512.0 のように小数点つきで出す
  if ((type === 'double' || type === 'float') && Number.isInteger(value) && Math.abs(value) < 1e15) {
    return value.toFixed(1);
  }
  return String(value);
}

/** 軽量モード（Lambda）が JSON で返した値を、表に出す文字列にする */
export function formatJsonValue(value: unknown, type: string): string | null {
  if (value === null || value === undefined) return null;
  if (Array.isArray(value)) {
    const child = type.replace(/\[\]$/, '');
    return `[${value.map((v) => formatJsonValue(v, child) ?? 'NULL').join(', ')}]`;
  }
  if (typeof value === 'number') return formatNumber(value, type);
  if (typeof value === 'object') {
    const fields = Object.entries(value).map(([k, v]) => `'${k}': ${formatJsonValue(v, '') ?? 'NULL'}`);
    return `{${fields.join(', ')}}`;
  }
  return String(value);
}

export function formatBytes(bytes: number): string {
  if (bytes < 1000) return `${bytes} B`;
  if (bytes < 1000 * 1000) return `${(bytes / 1000).toFixed(1)} KB`;
  return `${(bytes / 1000 / 1000).toFixed(1)} MB`;
}
