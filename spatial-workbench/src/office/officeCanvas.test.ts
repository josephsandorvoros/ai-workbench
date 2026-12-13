import assert from "node:assert/strict";
import { mkdtemp, mkdir, rm, writeFile } from "node:fs/promises";
import { createRequire } from "node:module";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { Writable } from "node:stream";
import test from "node:test";
import { DOMParser as XmlDomParser } from "@xmldom/xmldom";
import ExcelJS from "exceljs";
import {
  DEFAULT_SLIDES,
  DEFAULT_SPREADSHEET,
  columnName,
  exportPptx,
  exportXlsx,
  importPptx,
  importXlsx,
  readCellInput,
} from "./officeCanvas.ts";
import { adjustSlideGeometry, type SpreadsheetModel } from "./officeModels.ts";
import { editCell, recalculate } from "./calculation.ts";

Object.defineProperty(globalThis, "DOMParser", { configurable: true, value: XmlDomParser });

test("unchanged grid and formula bar edits preserve typed cells and cached results", () => {
  const model = { version: 1 as const, sheets: [{ name: "Data", cells: {
    A1: { value: "001" }, B1: { value: false }, C1: { formula: "=IF(B1,1,0)", result: 0 },
  } }] };
  for (const [address, value] of [["A1", "001"], ["B1", "false"], ["C1", "=IF(B1,1,0)"], ["D1", ""]]) {
    assert.equal(editCell(model, 0, address, value, false), model);
  }
  assert.equal(editCell(model, 0, "C1", "0", true), model);
});

test("edits refresh dependent formulas and remove unverified caches across sheets", async () => {
  const model: SpreadsheetModel = { version: 1, sheets: [
    { name: "Data", cells: { ...DEFAULT_SPREADSHEET.sheets[0].cells,
      E2: { formula: "=-(d2 + 1) / 2 + 3 * $B$2" },
      F2: { formula: "=SUM(B1:C2)+AVERAGE(B2:C2)-MIN(B2:C2)+MAX(B2:C2)+COUNT(B1:C2)" },
    } },
    { name: "Other", cells: { A1: { formula: "=Data!D2", result: 10 } } },
  ] };
  const edited = editCell(model, 0, "B2", "3", true);
  assert.equal(edited.sheets[0].cells.D2.result, 15);
  assert.equal(edited.sheets[0].cells.E2.result, 1);
  assert.equal(edited.sheets[0].cells.F2.result, 16);
  assert.equal(edited.sheets[1].cells.A1.result, undefined);
  assert.equal(model.sheets[0].cells.D2.result, 10);
  const blob = await exportXlsx(JSON.stringify(edited));
  const workbook = new ExcelJS.Workbook();
  await workbook.xlsx.load(await blob.arrayBuffer());
  assert.equal(workbook.worksheets[0].getCell("D2").result, 15);
  assert.equal(workbook.worksheets[1].getCell("A1").formula, "Data!D2");
  assert.equal(workbook.worksheets[1].getCell("A1").result, undefined);
});

test("cycles, non-finite math, unsupported syntax and excessive work fail closed", () => {
  const formulas = ["=B1", "=A1", "=1/0", "=SUM(A1:B1)", "=1;alert(1)", "=2**3",
    "=SUM(A2:XFD100000)", `=${"(".repeat(500)}1${")".repeat(500)}`];
  const cells = Object.fromEntries(formulas.map((formula, i) => [columnName(i) + "1", { formula, result: 42 }]));
  const updated = recalculate({ version: 1, sheets: [{ name: "Data", cells }] }, true);
  for (const [address, cell] of Object.entries(updated.sheets[0].cells)) {
    assert.equal(cell.formula, cells[address].formula);
    assert.equal(cell.result, undefined);
  }
});

test("import translates shared references and preserves zero-valued Excel caches", async () => {
  const workbook = new ExcelJS.Workbook();
  const sheet = workbook.addWorksheet("Data");
  sheet.fillFormula("B1:B2", "IF(A1,1,0)", [0, 0]);
  const data = Uint8Array.from(new Uint8Array(await workbook.xlsx.writeBuffer())).buffer;
  const imported = await importXlsx({ name: "shared.xlsx", size: data.byteLength, arrayBuffer: async () => data });
  assert.deepEqual(imported.sheets[0].cells.B2, { formula: "=IF(A2,1,0)", result: 0 });
});

test("spreadsheet import and export preserve cell values and formulas", async () => {
  const blob = await exportXlsx(JSON.stringify(DEFAULT_SPREADSHEET));
  const imported = await importXlsx({
    name: "roundtrip.xlsx",
    size: blob.size,
    arrayBuffer: () => blob.arrayBuffer(),
  });
  assert.equal(imported.sheets[0].cells.A1.value, "Item");
  assert.equal(imported.sheets[0].cells.D2.formula, "=B2*C2");
  assert.equal(imported.sheets[0].cells.D2.result, 10);
});

test("ExcelJS archive dependencies preserve streaming workbook output", async () => {
  const chunks: Buffer[] = [];
  const stream = new Writable({
    write(chunk, _encoding, callback) {
      chunks.push(Buffer.from(chunk));
      callback();
    },
  });
  const writer = new ExcelJS.stream.xlsx.WorkbookWriter({ stream });
  const sheet = writer.addWorksheet("Archive check");
  sheet.addRow(["Item", 42]).commit();
  await writer.commit();
  const workbook = new ExcelJS.Workbook();
  await workbook.xlsx.load(Uint8Array.from(Buffer.concat(chunks)).buffer);
  assert.equal(workbook.worksheets[0].getCell("A1").value, "Item");
  assert.equal(workbook.worksheets[0].getCell("B1").value, 42);
});

test("archive glob expansion respects absolute ignores in brace-named directories", async (context) => {
  const temporary = await mkdtemp(join(tmpdir(), "workbench-archive-"));
  context.after(() => rm(temporary, { recursive: true, force: true }));
  const root = join(temporary, "{private,public}");
  await mkdir(root);
  await writeFile(join(root, "public.txt"), "public");
  await writeFile(join(root, "secret.txt"), "private");
  const require = createRequire(import.meta.url);
  const excelRequire = createRequire(require.resolve("exceljs"));
  const archiveRequire = createRequire(excelRequire.resolve("archiver"));
  const { file } = archiveRequire("archiver-utils");
  assert.deepEqual(file.expand({ cwd: root, root, ignore: "/secret.txt" }, "*.txt"), ["public.txt"]);
});

test("slide import and export preserve editable text geometry", async () => {
  const edited = adjustSlideGeometry(DEFAULT_SLIDES.slides[0].elements[0], DEFAULT_SLIDES.width, DEFAULT_SLIDES.height, "move", 0.5, 0.25);
  const model = { ...DEFAULT_SLIDES, slides: [{ background: "263041", elements: [{ ...edited, text: "Edited\n\nTitle", italic: true, fill: "F0EFEE" }] }] };
  const blob = await exportPptx(JSON.stringify(model));
  const imported = await importPptx({
    name: "roundtrip.pptx",
    size: blob.size,
    arrayBuffer: () => blob.arrayBuffer(),
  });
  assert.equal(imported.slides.length, 1);
  assert.equal(imported.slides[0].background, "263041");
  assert.equal(imported.slides[0].elements[0].text, "Edited\n\nTitle");
  assert.equal(imported.slides[0].elements[0].italic, true);
  assert.equal(imported.slides[0].elements[0].fill, "F0EFEE");
  assert.equal(imported.slides[0].elements[0].x, edited.x);
  assert.equal(imported.slides[0].elements[0].y, edited.y);
});

test("slide text boxes move and resize within slide bounds", () => {
  const element = DEFAULT_SLIDES.slides[0].elements[0];
  const moved = adjustSlideGeometry(element, 13.333, 7.5, "move", -10, 20);
  assert.equal(moved.x, 0);
  assert.equal(moved.y, 6.3);
  const resized = adjustSlideGeometry(element, 13.333, 7.5, "resize", 20, -20);
  assert.equal(resized.w, 12.233);
  assert.equal(resized.h, 0.2);
  assert.equal(element.x, 1.1);
});

test("office import rejects invalid archives and preserves formula entry as a formula", async () => {
  await assert.rejects(() => importXlsx({
    name: "broken.xlsx",
    size: 3,
    arrayBuffer: async () => new ArrayBuffer(3),
  }), /not a supported XLSX or PPTX archive/);
  assert.deepEqual(readCellInput("=SUM(A1:A3)"), { formula: "=SUM(A1:A3)" });
  assert.deepEqual(readCellInput("12.5"), { value: 12.5 });
  assert.equal(columnName(25), "Z");
  assert.equal(columnName(26), "AA");
});
