# What each format gives

| Format | Output | Not included |
| --- | --- | --- |
| PDF | Text per page, headings guessed from font size, running headers and footers removed, outline as contents. Pages with an image and almost no text get OCR | Table structure, reading order in complex layouts, text drawn as vector shapes |
| Scan (PNG, JPEG, TIFF, BMP, GIF, WebP) | OCR text as one page, or one page per page of a multi-page TIFF | Anything that is not text. Look at an ordinary image directly instead |
| DOCX | Headings, lists, tables, links, tracked changes, comments, footnotes, endnotes, text boxes, headers and footers (listed under the first line), images | Field codes, equations, SmartArt |
| PPTX | Slide titles, bullets, tables, chart data, SmartArt text, notes, comments, hidden slides, images | Slide layout and theme text |
| XLSX | Grids with dates and percentages formatted, formulas grouped by fill range, comments, merged ranges, tables, charts, defined names | Number formats other than dates and percentages, conditional formats, pivot caches |
| ODT, ODS, ODP | As for the Office equivalents, with list numbering, notes, annotations and cell formulas | Deleted text in tracked changes, charts |
| DOC, PPT, XLS | Text, slide titles and notes, sheet values | Headings, lists and table layout in DOC; tables and charts in PPT; formulas and comments in XLS. Excel 95 and encrypted files fail |
| EPUB | One section per chapter in reading order, images (a chapter that is only a picture, such as a cover, stays as its image), MathML as plain text such as `x=5`. A book with no text gets a `!` warning | Footnote links, SVG drawings |
| RTF | Text, headings from outline levels and heading styles, tables, PNG and JPEG pictures | Headers and footers, other picture types |
| Saved HTML page (HTML, HTM, XHTML) | Visible text as sections at headings, the title, lists, tables, links with absolute URLs, MathML as plain text. Text uses the page's declared charset | Scripts, styles, SVG drawings, `nav` menus, buttons and form fields, elements marked `hidden` or `aria-hidden`, image files, targets of relative links, content a script would load |
| EML, MSG | From, To, Cc, Date and Subject, the plain-text body (or HTML converted), attachments saved to files | Attached messages inside an MSG are listed but not extracted |
| Audio and video | Whisper transcript of the whole recording with automatic language detection | Speaker names, frames |

OCR uses English data from tesseract.js. Other scripts come out poorly.

Speech needs `ffmpeg` and `whisper-cli` (from whisper.cpp) on PATH, plus a model that `bun run setup:speech` at the repository root downloads once: `small` (190 MB, the default) or `bun run setup:speech turbo` (large-v3-turbo, 574 MB). Turbo is used when present; on a CPU it runs near real time, so prefer it only with a GPU build of whisper.cpp. Set `TO_MARKDOWN_WHISPER_MODEL` to use another whisper.cpp model file.

Rendered pages fit Claude's image limit for current models: at most 2,576 px on the long edge and 4,784 image tokens. Older models scale them down further. Rendering works on PDF, EPUB, and PNG, JPEG, TIFF, BMP and GIF images. It does not work on WebP images or Office files.

Files of any size are read. A recording is hashed as a stream and never held in memory. Zip-based files are checked for their compression ratio before they are read.

When an OpenDocument file repeats a row or cell so often that writing it out would pass 200 times the file's size, the full-text file lists each repeated block once with its range, and a text table prints each repeated row and cell once followed by a line saying how many times it repeats.
