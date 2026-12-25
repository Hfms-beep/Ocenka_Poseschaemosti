import { crc32, deflateRawSync } from 'node:zlib';

const spreadsheet = 'http://schemas.openxmlformats.org/spreadsheetml/2006/main';
const officeRelationships = 'http://schemas.openxmlformats.org/officeDocument/2006/relationships';
const packageRelationships = 'http://schemas.openxmlformats.org/package/2006/relationships';
const contentTypes = 'http://schemas.openxmlformats.org/package/2006/content-types';
const xml = '<?xml version="1.0" encoding="UTF-8" standalone="yes"?>';
const statusCodes = { present: 'П', late: 'О', absent: 'Н' };
const dayMs = 86_400_000;

const style = {
  label: 0, centered: 1, header: 2, date: 3, dateTime: 4, title: 5,
};

function columnName(index) {
  let name = '';
  for (let column = index + 1; column > 0; column = Math.floor((column - 1) / 26)) {
    name = String.fromCharCode(65 + (column - 1) % 26) + name;
  }
  return name;
}

function escapeXml(value) {
  return value.replace(/[\u0000-\u0008\u000b\u000c\u000e-\u001f\ufffe\uffff]/g, '')
    .replace(/_x[0-9a-f]{4}_/gi, (sequence) => '_x005F_' + sequence.slice(1))
    .replaceAll('&', '&amp;').replaceAll('<', '&lt;').replaceAll('>', '&gt;').replaceAll('"', '&quot;');
}

function textCell(ref, value, format = style.label) {
  if (!value) return '<c r="' + ref + '" s="' + format + '"/>';
  return '<c r="' + ref + '" s="' + format + '" t="inlineStr"><is><t xml:space="preserve">'
    + escapeXml(value) + '</t></is></c>';
}

function excelLocalDate(timestamp) {
  const date = new Date(timestamp);
  const localClock = timestamp - date.getTimezoneOffset() * 60_000;
  return localClock / dayMs + 25569; // The Excel date serial for 1970-01-01.
}

function zip(parts) {
  const entries = [];
  const directory = [];
  let offset = 0;
  for (const [path, content] of Object.entries(parts)) {
    const name = Buffer.from(path);
    const plain = Buffer.from(xml + content);
    const compressed = deflateRawSync(plain);
    const checksum = crc32(plain);

    // ZIP local header and its corresponding central-directory entry.
    const local = Buffer.alloc(30);
    local.writeUInt32LE(0x04034b50, 0);
    local.writeUInt16LE(20, 4);
    local.writeUInt16LE(8, 8);
    local.writeUInt16LE(33, 12);
    local.writeUInt32LE(checksum, 14);
    local.writeUInt32LE(compressed.length, 18);
    local.writeUInt32LE(plain.length, 22);
    local.writeUInt16LE(name.length, 26);
    const central = Buffer.alloc(46);
    central.writeUInt32LE(0x02014b50, 0);
    central.writeUInt16LE(20, 4);
    local.copy(central, 6, 4, 30);
    central.writeUInt32LE(offset, 42);
    entries.push(local, name, compressed);
    directory.push(central, name);
    offset += local.length + name.length + compressed.length;
  }
  const centralDirectory = Buffer.concat(directory);
  const end = Buffer.alloc(22);
  end.writeUInt32LE(0x06054b50, 0);
  end.writeUInt16LE(directory.length / 2, 8);
  end.writeUInt16LE(directory.length / 2, 10);
  end.writeUInt32LE(centralDirectory.length, 12);
  end.writeUInt32LE(offset, 16);
  return Buffer.concat([...entries, centralDirectory, end]);
}

const stylesXml = '<styleSheet xmlns="' + spreadsheet + '">'
  + '<numFmts count="2"><numFmt numFmtId="164" formatCode="dd.mm.yyyy"/>'
  + '<numFmt numFmtId="165" formatCode="dd.mm.yyyy hh:mm:ss"/></numFmts>'
  + '<fonts count="3"><font><sz val="10"/><name val="Arial"/></font>'
  + '<font><b/><sz val="10"/><name val="Arial"/></font>'
  + '<font><b/><sz val="14"/><name val="Arial"/></font></fonts>'
  + '<fills count="3"><fill><patternFill patternType="none"/></fill>'
  + '<fill><patternFill patternType="gray125"/></fill>'
  + '<fill><patternFill patternType="solid"><fgColor rgb="FFF2F2F2"/><bgColor indexed="64"/></patternFill></fill></fills>'
  + '<borders count="1"><border><left/><right/><top/><bottom/><diagonal/></border></borders>'
  + '<cellStyleXfs count="1"><xf numFmtId="0" fontId="0" fillId="0" borderId="0"/></cellStyleXfs>'
  + '<cellXfs count="6">'
  + '<xf numFmtId="0" fontId="0" fillId="0" borderId="0" xfId="0" applyAlignment="1"><alignment horizontal="left" vertical="center"/></xf>'
  + '<xf numFmtId="0" fontId="0" fillId="0" borderId="0" xfId="0" applyAlignment="1"><alignment horizontal="center" vertical="center"/></xf>'
  + '<xf numFmtId="0" fontId="1" fillId="2" borderId="0" xfId="0" applyAlignment="1" applyFont="1" applyFill="1"><alignment horizontal="center" vertical="center"/></xf>'
  + '<xf numFmtId="164" fontId="1" fillId="2" borderId="0" xfId="0" applyNumberFormat="1" applyAlignment="1" applyFont="1" applyFill="1"><alignment horizontal="center" vertical="center"/></xf>'
  + '<xf numFmtId="165" fontId="1" fillId="2" borderId="0" xfId="0" applyNumberFormat="1" applyAlignment="1" applyFont="1" applyFill="1"><alignment horizontal="center" vertical="center"/></xf>'
  + '<xf numFmtId="0" fontId="2" fillId="0" borderId="0" xfId="0" applyAlignment="1" applyFont="1"><alignment horizontal="center" vertical="center" wrapText="1"/></xf>'
  + '</cellXfs><cellStyles count="1"><cellStyle name="Normal" xfId="0" builtinId="0"/></cellStyles></styleSheet>';

function attendanceSheet({ subject, group_name: groupName }, entries) {
  const lessons = new Map();
  const students = new Map();
  for (const entry of entries) {
    if (!lessons.has(entry.lesson_id)) lessons.set(entry.lesson_id, excelLocalDate(entry.started_at));
    if (!students.has(entry.student_id)) students.set(entry.student_id, { name: entry.name, marks: new Map() });
    const mark = statusCodes[entry.status] ?? (entry.closed_at === null ? '' : statusCodes.absent);
    students.get(entry.student_id).marks.set(entry.lesson_id, mark);
  }

  const dates = [...lessons.entries()];
  const dayCounts = new Map();
  for (const [, date] of dates) {
    const day = Math.floor(date);
    dayCounts.set(day, (dayCounts.get(day) ?? 0) + 1);
  }
  const lastColumn = columnName(dates.length + 1);
  const dateWidth = [...dayCounts.values()].some((count) => count > 1) ? 24 : 15;
  const dateHeaders = dates.map(([, date], index) => {
    const format = dayCounts.get(Math.floor(date)) > 1 ? style.dateTime : style.date;
    return '<c r="' + columnName(index + 2) + '2" s="' + format + '"><v>' + date + '</v></c>';
  });
  const titleStart = dates.length === 1 ? 'A1' : 'C1';
  const titleWidth = dateWidth * dates.length + (dates.length === 1 ? 50 : 0);
  const titleHeight = Math.max(22, Math.ceil(subject.length * 1.4 / titleWidth) * 20);
  const rows = [
    '<row r="1" ht="' + titleHeight + '" customHeight="1">' + textCell(titleStart, subject, style.title) + '</row>',
    '<row r="2">' + textCell('A2', 'Группа', style.header) + textCell('B2', 'ФИО студента', style.header)
      + dateHeaders.join('') + '</row>',
  ];
  let row = 3;
  for (const student of students.values()) {
    const group = row === 3 ? textCell('A3', groupName, style.centered) : '';
    const marks = dates.map(([id], index) => textCell(
      columnName(index + 2) + row, student.marks.get(id), style.centered,
    ));
    rows.push('<row r="' + row + '">' + group + textCell('B' + row, student.name) + marks.join('') + '</row>');
    row += 1;
  }
  const legendRow = row + 1;
  rows.push('<row r="' + legendRow + '">'
    + textCell('A' + legendRow, 'П — присутствовал, О — опоздал, Н — неявка') + '</row>');
  const merges = [titleStart + ':' + lastColumn + '1', 'A' + legendRow + ':' + lastColumn + legendRow];
  if (students.size > 1) merges.push('A3:A' + (row - 1));

  return '<worksheet xmlns="' + spreadsheet + '"><sheetPr><pageSetUpPr fitToPage="1"/></sheetPr>'
    + '<sheetViews><sheetView workbookViewId="0"><pane xSplit="2" ySplit="2" topLeftCell="C3" activePane="bottomRight" state="frozen"/>'
    + '<selection pane="bottomRight" activeCell="C3" sqref="C3"/></sheetView></sheetViews>'
    + '<sheetFormatPr defaultRowHeight="14"/><cols><col min="1" max="1" width="17" customWidth="1"/>'
    + '<col min="2" max="2" width="35" customWidth="1"/>'
    + '<col min="3" max="' + (dates.length + 2) + '" width="' + dateWidth + '" customWidth="1"/></cols>'
    + '<sheetData>' + rows.join('') + '</sheetData><mergeCells count="' + merges.length + '">'
    + merges.map((ref) => '<mergeCell ref="' + ref + '"/>').join('') + '</mergeCells>'
    + '<pageMargins left="0.25" right="0.25" top="0.25" bottom="0.25" header="0" footer="0"/>'
    + '<pageSetup orientation="landscape" fitToWidth="1" fitToHeight="0"/></worksheet>';
}

function sheetName(label, usedNames) {
  const clean = label.replace(/[\\/?*:\[\]\u0000-\u001f]/g, ' ').trim().replace(/^'+|'+$/g, '');
  for (let count = 1; ; count += 1) {
    const suffix = count === 1 ? '' : ' (' + count + ')';
    const prefix = clean.slice(0, 31 - suffix.length).replace(/[\ud800-\udbff]$/, '').trimEnd().replace(/'+$/, '');
    const name = (prefix || 'Ведомость') + suffix;
    if (usedNames.has(name.toLowerCase())) continue;
    usedNames.add(name.toLowerCase());
    return name;
  }
}

export function attendanceWorkbook(entries) {
  const reports = new Map();
  for (const entry of entries) {
    const key = JSON.stringify([entry.group_id, entry.subject]);
    if (!reports.has(key)) reports.set(key, []);
    reports.get(key).push(entry);
  }

  const usedNames = new Set();
  const sheetContent = [];
  const sheetParts = [];
  const sheetElements = [];
  const relationships = [];
  const printTitles = [];
  for (const rows of reports.values()) {
    const first = rows[0];
    const index = sheetParts.length + 1;
    const name = reports.size === 1 ? 'Ведомость' : sheetName(first.group_name + ' ' + first.subject, usedNames);
    const path = 'worksheets/sheet' + index + '.xml';
    sheetParts.push(['xl/' + path, attendanceSheet(first, rows)]);
    sheetContent.push('<Override PartName="/xl/' + path
      + '" ContentType="application/vnd.openxmlformats-officedocument.spreadsheetml.worksheet+xml"/>');
    sheetElements.push('<sheet name="' + escapeXml(name) + '" sheetId="' + index + '" r:id="rId' + index + '"/>');
    relationships.push('<Relationship Id="rId' + index + '" Type="' + officeRelationships + '/worksheet" Target="' + path + '"/>');
    printTitles.push('<definedName name="_xlnm.Print_Titles" localSheetId="' + (index - 1) + '">'
      + escapeXml("'" + name.replaceAll("'", "''") + "'") + '!$1:$2</definedName>');
  }

  return zip({
    '[Content_Types].xml': '<Types xmlns="' + contentTypes + '">'
      + '<Default Extension="rels" ContentType="application/vnd.openxmlformats-package.relationships+xml"/>'
      + '<Default Extension="xml" ContentType="application/xml"/>'
      + '<Override PartName="/xl/workbook.xml" ContentType="application/vnd.openxmlformats-officedocument.spreadsheetml.sheet.main+xml"/>'
      + '<Override PartName="/xl/styles.xml" ContentType="application/vnd.openxmlformats-officedocument.spreadsheetml.styles+xml"/>'
      + sheetContent.join('') + '</Types>',
    '_rels/.rels': '<Relationships xmlns="' + packageRelationships + '">'
      + '<Relationship Id="rId1" Type="' + officeRelationships + '/officeDocument" Target="xl/workbook.xml"/>'
      + '</Relationships>',
    'xl/workbook.xml': '<workbook xmlns="' + spreadsheet + '" xmlns:r="' + officeRelationships + '">'
      + '<sheets>' + sheetElements.join('') + '</sheets>'
      + '<definedNames>' + printTitles.join('') + '</definedNames>'
      + '<calcPr calcMode="autoNoTable" iterate="1" iterateCount="100" iterateDelta="0.001"/></workbook>',
    'xl/_rels/workbook.xml.rels': '<Relationships xmlns="' + packageRelationships + '">'
      + relationships.join('') + '<Relationship Id="rId' + (sheetParts.length + 1)
      + '" Type="' + officeRelationships + '/styles" Target="styles.xml"/></Relationships>',
    'xl/styles.xml': stylesXml,
    ...Object.fromEntries(sheetParts),
  });
}
