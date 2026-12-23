'use strict';

const crypto = require('node:crypto');
const fs = require('node:fs');
const path = require('node:path');
const zlib = require('node:zlib');

function encodeObject(type, content) {
  const body = Buffer.isBuffer(content) ? content : Buffer.from(content);
  const header = Buffer.from(`${type} ${body.length}\0`);
  return Buffer.concat([header, body]);
}

function hashObject(type, content) {
  return crypto.createHash('sha256').update(encodeObject(type, content)).digest('hex');
}

function writeObject(repoPath, type, content) {
  const encoded = encodeObject(type, content);
  const hash = crypto.createHash('sha256').update(encoded).digest('hex');
  const objectPath = path.join(repoPath, 'objects', hash.slice(0, 2), hash.slice(2));
  if (!fs.existsSync(objectPath)) {
    fs.mkdirSync(path.dirname(objectPath), { recursive: true });
    fs.writeFileSync(objectPath, zlib.deflateSync(encoded), { flag: 'wx' });
  }
  return hash;
}

function readObject(repoPath, hash) {
  if (!/^[a-f0-9]{64}$/.test(hash)) {
    throw new Error(`Invalid object id: ${hash}`);
  }
  const objectPath = path.join(repoPath, 'objects', hash.slice(0, 2), hash.slice(2));
  let encoded;
  try {
    encoded = zlib.inflateSync(fs.readFileSync(objectPath));
  } catch (error) {
    if (error.code === 'ENOENT') {
      throw new Error(`Object not found: ${hash}`);
    }
    throw error;
  }
  const separator = encoded.indexOf(0);
  if (separator < 0) {
    throw new Error(`Corrupt object: ${hash}`);
  }
  const header = encoded.subarray(0, separator).toString('utf8');
  const match = /^(blob|tree|commit) (\d+)$/.exec(header);
  const content = encoded.subarray(separator + 1);
  if (!match || Number(match[2]) !== content.length) {
    throw new Error(`Corrupt object: ${hash}`);
  }
  if (crypto.createHash('sha256').update(encoded).digest('hex') !== hash) {
    throw new Error(`Object hash mismatch: ${hash}`);
  }
  return { type: match[1], content };
}

module.exports = { hashObject, readObject, writeObject };
