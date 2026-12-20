import { randomUUID } from 'node:crypto';
import { getConnection } from '../database.js';

// Attachments of veterinary records (vet visit reports, lab results, X-ray pictures and so on). The records themselves
// are part of the dog house data that every save replaces; attachments are uploaded and read one by one here, because
// they can be large. A record must be saved before files can be attached to it, and the files of a record that is
// deleted are removed with the next save of the dog house data.

export const MAX_ATTACHMENT_BYTES = 10 * 1024 * 1024;

// Pictures and PDF files are shown in the browser; any other file is only offered for download.
const INLINE_TYPES = new Set(['image/jpeg', 'image/png', 'image/webp', 'image/gif', 'application/pdf']);

function httpError(statusCode, message) {
  const error = new Error(message);
  error.statusCode = statusCode;
  return error;
}

const cleanName = value => String(value ?? '').replace(/[\\/:*?"<>|\u0000-\u001f]/g, ' ').replace(/\s+/g, ' ').trim().slice(0, 200);
const cleanType = value => /^[a-z]+\/[a-z0-9.+-]+$/i.test(String(value ?? '')) ? String(value).toLowerCase().slice(0, 100) : 'application/octet-stream';

// Stores one file for a saved record of the dog house. data is the file as base64 text or as a data: URL.
export async function addAttachment(dogHouseId, { recordId, name, type, data }) {
  const base64 = String(data ?? '').replace(/^data:[^,]*;base64,/, '');
  if (!base64 || /[^A-Za-z0-9+/=\s]/.test(base64)) throw httpError(400, 'The file could not be read.');
  const bytes = Buffer.from(base64, 'base64');
  if (!bytes.length) throw httpError(400, 'The file is empty.');
  if (bytes.length > MAX_ATTACHMENT_BYTES) throw httpError(413, 'Files can be at most 10 MB.');
  const fileName = cleanName(name) || 'Attachment';
  const mimeType = cleanType(type);
  const connection = await getConnection();
  try {
    const [record] = await connection.query('SELECT id FROM vet_records WHERE id = ? AND dog_house_id = ?', [String(recordId ?? '').slice(0, 80), dogHouseId]);
    if (!record) throw httpError(404, 'Save the vet visit first, then add files to it.');
    const id = `vetfile-${randomUUID()}`;
    const uploadedAt = new Date();
    await connection.query(
      `INSERT INTO vet_attachments (id, dog_house_id, record_id, file_name, mime_type, size_bytes, data, uploaded_at)
       VALUES (?, ?, ?, ?, ?, ?, ?, ?)`,
      [id, dogHouseId, record.id, fileName, mimeType, bytes.length, bytes, uploadedAt]
    );
    return { id, recordId: record.id, name: fileName, type: mimeType, size: bytes.length, uploadedAt: uploadedAt.toISOString() };
  } finally {
    connection.release();
  }
}

// One file of the dog house, with how the browser should open it.
export async function readAttachment(dogHouseId, id) {
  const connection = await getConnection();
  try {
    const [row] = await connection.query(
      'SELECT file_name, mime_type, data FROM vet_attachments WHERE id = ? AND dog_house_id = ?',
      [String(id ?? '').slice(0, 80), dogHouseId]
    );
    if (!row) return null;
    const inline = INLINE_TYPES.has(row.mime_type);
    return { name: row.file_name, type: inline ? row.mime_type : 'application/octet-stream', inline, data: Buffer.from(row.data) };
  } finally {
    connection.release();
  }
}

export async function deleteAttachment(dogHouseId, id) {
  const connection = await getConnection();
  try {
    const result = await connection.query('DELETE FROM vet_attachments WHERE id = ? AND dog_house_id = ?', [String(id ?? '').slice(0, 80), dogHouseId]);
    return Number(result.affectedRows) > 0;
  } finally {
    connection.release();
  }
}
