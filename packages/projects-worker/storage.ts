import type { SQLInputValue, StatementSync } from "node:sqlite";

// These rows come from queries against our own schema. Associate each query
// with its projection here without coercing values or changing SQLite reads.
export type Statement = <Row extends object = Record<string, never>>(sql: string) =>
  Pick<StatementSync, "run"> & {
    get(...params: SQLInputValue[]): Row | undefined;
    all(...params: SQLInputValue[]): Row[];
    iterate(...params: SQLInputValue[]): IterableIterator<Row>;
  };

export type Transaction = <T>(fn: () => T) => T;

export interface Project {
  name: string;
  coordinator: string;
  archivedAt: number | null;
}
