import type { OfficeCell, SpreadsheetModel } from "./officeModels.ts";

export function columnName(index: number): string {
  let value = index + 1;
  let result = "";
  while (value > 0) {
    value -= 1;
    result = String.fromCharCode(65 + (value % 26)) + result;
    value = Math.floor(value / 26);
  }
  return result;
}

export function cellAddress(row: number, column: number): string {
  return `${columnName(column)}${row + 1}`;
}

const unavailable = Symbol("unavailable");

function coordinates(token: string) {
  const match = /^\$?([A-Z]{1,3})\$?([1-9]\d{0,5})$/.exec(token);
  if (!match) throw unavailable;
  let column = 0;
  for (const letter of match[1]) column = column * 26 + letter.charCodeAt(0) - 64;
  const row = Number(match[2]);
  if (column > 16384 || row > 100000) throw unavailable;
  return { row, column };
}

// Parse only numeric expressions and single-range aggregates. Never execute workbook code.
function calculate(formula: string, lookup: (address: string) => number | undefined, spend: () => void) {
  if (formula.length > 8192 || !formula.startsWith("=")) throw unavailable;
  const tokens = /\s*(\$?[A-Za-z]{1,3}\$?\d+|[A-Za-z]+|\d+\.?\d*|\.\d+|[()+*/:-])/y;
  let position = 1;
  function next(): string {
    spend();
    tokens.lastIndex = position;
    const match = tokens.exec(formula);
    if (!match) {
      if (formula.slice(position).trim()) throw unavailable;
      return "";
    }
    position = tokens.lastIndex;
    return match[1].toUpperCase();
  }
  let token = next();
  function take(expected?: string) {
    if (expected && token !== expected) throw unavailable;
    const current = token;
    token = next();
    return current;
  }
  function aggregate(name: string) {
    take("(");
    const start = coordinates(take());
    take(":");
    const end = coordinates(take());
    take(")");
    if ((Math.abs(start.row - end.row) + 1) * (Math.abs(start.column - end.column) + 1) > 20_000) throw unavailable;
    let count = 0, sum = 0, min = Infinity, max = -Infinity;
    for (let row = Math.min(start.row, end.row); row <= Math.max(start.row, end.row); row++) {
      for (let col = Math.min(start.column, end.column); col <= Math.max(start.column, end.column); col++) {
        const value = lookup(cellAddress(row - 1, col - 1));
        if (value === undefined) continue;
        count++;
        sum += value;
        min = Math.min(value, min);
        max = Math.max(value, max);
      }
    }
    if (name === "COUNT") return count;
    if (name === "AVERAGE") return sum / count;
    if (name === "MIN") return count ? min : 0;
    if (name === "MAX") return count ? max : 0;
    return sum;
  }
  function expression(depth: number, precedence = 0): number {
    if (depth > 32) throw unavailable;
    const head = take();
    let value: number;
    if (head === "(") {
      value = expression(depth + 1);
      take(")");
    } else if (head === "-" || head === "+") {
      value = expression(depth + 1, 2) * (head === "-" ? -1 : 1);
    } else if (/^[\d.]/.test(head)) {
      value = Number(head);
    } else if (/^(SUM|AVERAGE|MIN|MAX|COUNT)$/.test(head)) {
      value = aggregate(head);
    } else {
      coordinates(head);
      const number = lookup(head.replaceAll("$", ""));
      if (number === undefined) throw unavailable;
      value = number;
    }
    while (true) {
      const rank = token === "*" || token === "/" ? 2 : token === "+" || token === "-" ? 1 : 0;
      if (rank <= precedence) break;
      const operator = take();
      const right = expression(depth + 1, rank);
      value = operator === "+" ? value + right : operator === "-" ? value - right : operator === "*" ? value * right : value / right;
    }
    if (!Number.isFinite(value)) throw unavailable;
    return value;
  }
  const value = expression(0);
  if (token) throw unavailable;
  return value;
}

export function recalculate(model: SpreadsheetModel, invalidateCaches = false): SpreadsheetModel {
  // Bound total work across the workbook, including repeated ranges and dependency chains.
  let remaining = 250_000;
  function spend() {
    if (--remaining < 0) throw unavailable;
  }
  const sheets = model.sheets.map((sheet) => {
    const cells = { ...sheet.cells };
    const visited = new Map<string, number | undefined>();
    function lookup(address: string, depth = 0): number | undefined {
      spend();
      const cell = cells[address];
      if (!cell?.formula) return typeof cell?.value === "number" ? cell.value : undefined;
      if (visited.has(address)) {
        const result = visited.get(address);
        if (result === undefined) throw unavailable;
        return result;
      }
      if (depth >= 32) throw unavailable;
      visited.set(address, undefined);
      const result = calculate(cell.formula, (ref) => lookup(ref, depth + 1), spend);
      visited.set(address, result);
      cells[address] = { ...cell, result };
      return result;
    }
    for (const [address, cell] of Object.entries(cells)) {
      if (!cell.formula || visited.get(address) !== undefined) continue;
      try {
        lookup(address);
      } catch (error) {
        if (error !== unavailable) throw error;
        // Unsupported formulas may depend on edits anywhere, including other sheets.
        if (invalidateCaches) cells[address] = { ...cell, result: undefined };
      }
    }
    return { ...sheet, cells };
  });
  return { ...model, sheets };
}

export function readCellInput(input: string): OfficeCell {
  if (input.startsWith("=")) return { formula: input };
  if (/^-?(?:\d+\.?\d*|\.\d+)$/.test(input.trim()) && Number.isFinite(Number(input))) return { value: Number(input) };
  return { value: input };
}

export function editCell(model: SpreadsheetModel, index: number, address: string, input: string, grid: boolean) {
  const sheet = model.sheets[index];
  const cell = sheet.cells[address];
  const previous = cell?.formula ? (grid ? cell.result ?? cell.formula : cell.formula) : cell?.value;
  if (input === String(previous ?? "") || input === cell?.formula) return model;
  const cells = { ...sheet.cells };
  if (input) cells[address] = readCellInput(input);
  else delete cells[address];
  const sheets = [...model.sheets];
  sheets[index] = { ...sheet, cells };
  return recalculate({ ...model, sheets }, true);
}
