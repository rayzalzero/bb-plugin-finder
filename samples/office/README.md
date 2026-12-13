# samples/office

Folder ini sengaja dibuat untuk test manual fitur office di Finder (ala vscode-office).

| File | Apa yang diuji |
|------|---------------|
| `sample.xlsx` | Spreadsheet editable: 2 sheet, filter, merge, rumus SUM/AVERAGE |
| `sample.csv` | CSV editable (koma, kutip) |
| `sample.ods` | ODS editable (LibreOffice) |
| `sample.xls` | View-only (format tua 97-2003) |
| `sample.xlsm` | View-only + warning macro |
| `sample.docx` | Word view-only (heading, tabel) |
| `sample.dotx` | Word template view-only |
| `sample.pptx` | PowerPoint 3 slide |
| `sample.pptm` | View-only + warning |
| `sample.pdf` | PDF 2 halaman (tabel) |
| `sample.epub` | eBook 3 bab |
| `sample.md` | Rich markdown + toolbar |

Cara test: buka Finder → masuk `samples/office` → klik file. Spreadsheet `.xlsx/.csv/.ods` bisa edit sel lalu **Save** (pakai guard `sha256` yang sama, jadi kalau file berubah di disk, muncul conflict). Yang view-only ada banner kuning + tombol Download.
