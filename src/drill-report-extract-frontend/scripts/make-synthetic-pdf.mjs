import { PDFDocument, StandardFonts } from 'pdf-lib';
import { writeFile } from 'node:fs/promises';

if (!process.argv[2]?.endsWith('.pdf')) throw new Error('Provide an output .pdf path.');
const document = await PDFDocument.create();
const font = await document.embedFont(StandardFonts.Helvetica);
const page = document.addPage([612, 792]);
const lines = [
  'SYNTHETIC TEST FIXTURE - NOT AN ACTUAL WELL OR OPERATION',
  'Daily Drilling Report',
  'Operator: Example Operator',
  'Well Name: Synthetic Verification Well 001',
  'Report Date: 2026-12-08',
  'Rig: Synthetic Rig 01',
  'Run Number: 1',
  'Bit Size: 8.5 inches',
  'Start Depth: 1000 ft',
  'End Depth: 1100 ft',
  'Footage Drilled: 100 ft',
  'Drilling Hours: 2 hours',
  'Average Rate of Penetration: 50 ft/hour',
  'Remarks: All values are fictional; verification only.',
];
for (const [index, line] of lines.entries()) page.drawText(line, { x: 45, y: 740 - index * 30, size: 12, font });
await writeFile(process.argv[2], await document.save());
console.log('Synthetic test PDF created.');
