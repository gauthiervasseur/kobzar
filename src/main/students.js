'use strict'

/**
 * Student roster CSV parsing, tolerant of what Excel / Numbers / Google Sheets
 * actually emit: comma OR semicolon delimiters (French-locale Excel uses `;`),
 * a UTF-8 BOM, non-UTF-8 (Latin-1) exports, quoted fields with embedded
 * delimiters/newlines, and English or French header names. With no
 * recognizable header row, columns are taken positionally:
 * first name, last name, pronouns, field of work, company.
 */

const HEADER_ALIASES = {
  first: ['firstname', 'first', 'givenname', 'forename', 'prenom'],
  last: ['lastname', 'last', 'surname', 'familyname', 'nom', 'nomdefamille'],
  full: ['name', 'fullname', 'student', 'nomcomplet'],
  pronouns: ['pronouns', 'pronoun', 'pronoms', 'pronom'],
  field: [
    'fieldofwork', 'field', 'work', 'occupation', 'job', 'jobtitle', 'title',
    'role', 'profession', 'industry', 'department', 'domain', 'domaine',
    'metier', 'fonction', 'secteur', 'poste', 'libelleduposte', 'libelle',
  ],
  company: [
    'company', 'companyname', 'organization', 'organisation', 'employer',
    'firm', 'business', 'entreprise', 'societe', 'employeur',
  ],
}

function normalizeHeader(h) {
  return String(h)
    .normalize('NFD')
    .replace(/[̀-ͯ]/g, '')
    .toLowerCase()
    .replace(/[^a-z0-9]/g, '')
}

function decode(buffer) {
  let text
  try {
    text = new TextDecoder('utf-8', { fatal: true }).decode(buffer)
  } catch {
    text = buffer.toString('latin1')
  }
  return text.replace(/^﻿/, '')
}

function detectDelimiter(text) {
  const firstLine = text.split(/\r?\n/, 1)[0] || ''
  let best = ','
  let bestCount = -1
  for (const d of [',', ';', '\t']) {
    let count = 0
    let inQuotes = false
    for (const ch of firstLine) {
      if (ch === '"') inQuotes = !inQuotes
      else if (ch === d && !inQuotes) count++
    }
    if (count > bestCount) {
      best = d
      bestCount = count
    }
  }
  return best
}

function parseRows(text, delim) {
  const rows = []
  let row = []
  let field = ''
  let inQuotes = false

  for (let i = 0; i < text.length; i++) {
    const ch = text[i]
    if (inQuotes) {
      if (ch === '"') {
        if (text[i + 1] === '"') {
          field += '"'
          i++
        } else {
          inQuotes = false
        }
      } else {
        field += ch
      }
      continue
    }
    if (ch === '"') inQuotes = true
    else if (ch === delim) {
      row.push(field)
      field = ''
    } else if (ch === '\n' || ch === '\r') {
      if (ch === '\r' && text[i + 1] === '\n') i++
      row.push(field)
      rows.push(row)
      row = []
      field = ''
    } else {
      field += ch
    }
  }
  if (field !== '' || row.length) {
    row.push(field)
    rows.push(row)
  }
  return rows.map((r) => r.map((c) => c.trim())).filter((r) => r.some(Boolean))
}

function mapHeader(headerRow) {
  const map = {}
  headerRow.forEach((cell, i) => {
    const key = normalizeHeader(cell)
    for (const [role, aliases] of Object.entries(HEADER_ALIASES)) {
      if (map[role] === undefined && aliases.includes(key)) map[role] = i
    }
  })
  return Object.keys(map).length ? map : null
}

/**
 * @param {Buffer} buffer raw file bytes
 * @returns {Array<{first:string, last:string, pronouns:string, field:string, company:string}>}
 */
function parseStudentsCsv(buffer) {
  const text = decode(buffer)
  const rows = parseRows(text, detectDelimiter(text))
  if (rows.length === 0) return []

  const header = mapHeader(rows[0])
  const map = header || { first: 0, last: 1, pronouns: 2, field: 3, company: 4 }
  const data = header ? rows.slice(1) : rows
  const at = (row, i) => (i === undefined ? '' : row[i] || '')

  return data
    .map((row) => {
      let first = at(row, map.first)
      const last = at(row, map.last)
      if (!first && !last && map.full !== undefined) first = at(row, map.full)
      return {
        first,
        last,
        pronouns: at(row, map.pronouns),
        field: at(row, map.field),
        company: at(row, map.company),
      }
    })
    .filter((s) => s.first || s.last)
}

module.exports = { parseStudentsCsv }
