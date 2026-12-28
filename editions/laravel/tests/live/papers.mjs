// Makes the documents that the tests of the knowledge bases read, so that nothing but text stands in the repository
import { deflateSync, crc32 } from 'node:zlib'

/** Each page is a text of lines, or null for one that was scanned */
export const pdf = (pages, packed = true) => {
  const objects = ['<< /Type /Catalog /Pages 2 0 R >>', '', '<< /Type /Font /Subtype /Type1 /BaseFont /Helvetica /Encoding /WinAnsiEncoding >>', `<< /Type /XObject /Subtype /Image /Width 2 /Height 2 /ColorSpace /DeviceGray /BitsPerComponent 8 /Length 4 >>\nstream\n\x10\x80\xf0\x40\nendstream`]
  const kids = pages.map((text) => {
    const drawn = text === null ? 'q 500 0 0 700 50 50 cm /Im1 Do Q' : `BT /F1 11 Tf 14 TL 60 780 Td ${text.split('\n').map((line) => `(${line.replace(/([()\\])/g, '\\$1')}) Tj T*`).join('\n')} ET`
    const data = packed ? deflateSync(Buffer.from(drawn, 'latin1')).toString('latin1') : drawn
    objects.push(`<< /Length ${data.length}${packed ? ' /Filter /FlateDecode' : ''} >>\nstream\n${data}\nendstream`)
    objects.push(`<< /Type /Page /Parent 2 0 R /MediaBox [0 0 595 842] /Resources << /Font << /F1 3 0 R >> /XObject << /Im1 4 0 R >> >> /Contents ${objects.length} 0 R >>`)
    return `${objects.length} 0 R`
  })
  objects[1] = `<< /Type /Pages /Count ${kids.length} /Kids [${kids.join(' ')}] >>`
  let file = '%PDF-1.5\n'
  const places = objects.map((body, at) => {
    const place = file.length
    file += `${at + 1} 0 obj\n${body}\nendobj\n`
    return place
  })
  const start = file.length
  file += `xref\n0 ${objects.length + 1}\n0000000000 65535 f \n${places.map((place) => `${String(place).padStart(10, '0')} 00000 n \n`).join('')}trailer\n<< /Size ${objects.length + 1} /Root 1 0 R >>\nstartxref\n${start}\n%%EOF\n`
  return Buffer.from(file, 'latin1')
}

export const zip = (files) => {
  const parts = []
  const list = []
  let at = 0
  for (const [name, content] of Object.entries(files)) {
    const data = Buffer.from(content)
    const about = Buffer.alloc(26)
    about.writeUInt16LE(20, 0)
    about.writeUInt32LE(crc32(data), 10)
    about.writeUInt32LE(data.length, 14)
    about.writeUInt32LE(data.length, 18)
    about.writeUInt16LE(Buffer.byteLength(name), 22)
    parts.push(Buffer.from('PK\x03\x04'), about, Buffer.from(name), data)
    const end = Buffer.alloc(16)
    end.writeUInt32LE(at, 12)
    list.push(Buffer.from('PK\x01\x02\x14\x00'), about, end.subarray(2), Buffer.from(name))
    at += 30 + Buffer.byteLength(name) + data.length
  }
  const long = Buffer.concat(list).length
  const tail = Buffer.alloc(18)
  tail.writeUInt16LE(Object.keys(files).length, 4)
  tail.writeUInt16LE(Object.keys(files).length, 6)
  tail.writeUInt32LE(long, 8)
  tail.writeUInt32LE(at, 12)
  return Buffer.concat([...parts, ...list, Buffer.from('PK\x05\x06'), tail])
}

const types = (part, type) => `<?xml version="1.0"?><Types xmlns="http://schemas.openxmlformats.org/package/2006/content-types"><Default Extension="rels" ContentType="application/vnd.openxmlformats-package.relationships+xml"/><Default Extension="xml" ContentType="application/xml"/><Override PartName="${part}" ContentType="${type}"/></Types>`
const leads = (to) => `<?xml version="1.0"?><Relationships xmlns="http://schemas.openxmlformats.org/package/2006/relationships"><Relationship Id="rId1" Type="http://schemas.openxmlformats.org/officeDocument/2006/relationships/officeDocument" Target="${to}"/></Relationships>`

/** @param paragraphs texts; one that begins with "# " is a heading */
export const docx = (paragraphs) =>
  zip({
    '[Content_Types].xml': types('/word/document.xml', 'application/vnd.openxmlformats-officedocument.wordprocessingml.document.main+xml'),
    '_rels/.rels': leads('word/document.xml'),
    'word/document.xml': `<?xml version="1.0"?><w:document xmlns:w="http://schemas.openxmlformats.org/wordprocessingml/2006/main"><w:body>${paragraphs.map((text) => `<w:p>${text.startsWith('# ') ? '<w:pPr><w:pStyle w:val="Heading1"/></w:pPr>' : ''}<w:r><w:t xml:space="preserve">${text.replace(/^# /, '').replace(/&/g, '&amp;').replace(/</g, '&lt;')}</w:t></w:r></w:p>`).join('')}</w:body></w:document>`,
  })

/** @param cells the row that stands `times` times in the sheet @param texts what cells of kind "s" say */
export const xlsx = (cells, times = 1, texts = '') =>
  zip({
    'xl/workbook.xml': '<workbook xmlns:r="x"><sheets><sheet name="One" sheetId="1" r:id="rId1"/></sheets></workbook>',
    'xl/_rels/workbook.xml.rels': '<Relationships><Relationship Id="rId1" Target="worksheets/sheet1.xml"/></Relationships>',
    'xl/sharedStrings.xml': `<sst><si><t>${texts}</t></si></sst>`,
    'xl/worksheets/sheet1.xml': `<worksheet><sheetData>${`<row>${cells}</row>`.repeat(times)}</sheetData></worksheet>`,
  })
