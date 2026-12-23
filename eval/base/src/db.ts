export type Row = Record<string, unknown>;

export interface Db {
  /** Run a parameterised query: `$1`, `$2`… in `sql` are bound to `params`. */
  query(sql: string, params?: unknown[]): Promise<Row[]>;
}

export const db: Db = {
  async query() {
    throw new Error("db is not connected in this example");
  },
};
