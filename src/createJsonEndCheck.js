'use strict';

const Transform = require('stream').Transform;
const createInvalidJsonError = require('./createInvalidJsonError');

const QUOTE = 0x22;
const BACKSLASH = 0x5C;
const ARRAY_START = 0x5B;
const ARRAY_END = 0x5D;
const OBJECT_START = 0x7B;
const OBJECT_END = 0x7D;

/**
 * Creates a pass-through stream that fails instead of ending when the JSON text written to it
 * stops inside an array, an object or a string. An empty text passes. Only brackets and quotes
 * are tracked, so any other syntax error is left to the parser after it.
 * @param {string}	url	Address of the source, named in the error
 * @return {Transform}
 */
module.exports = function createJsonEndCheck(url) {
	let bytesRead = 0;
	let openBrackets = 0;
	let isInsideString = false;
	let isEscaped = false;

	// Every byte of a multi-byte UTF-8 character is above 0x7F, so no part of one reads as a bracket or a quote.
	const trackByte = byte => {
		if (isEscaped) {
			isEscaped = false;
		}
		else if (byte === QUOTE) {
			isInsideString = !isInsideString;
		}
		else if (isInsideString) {
			isEscaped = byte === BACKSLASH;
		}
		else if (byte === ARRAY_START || byte === OBJECT_START) {
			openBrackets++;
		}
		else if (byte === ARRAY_END || byte === OBJECT_END) {
			openBrackets--;
		}
	};

	return new Transform({
		transform(chunk, encoding, cb) {
			bytesRead += chunk.length;

			for (const byte of chunk) trackByte(byte);

			cb(null, chunk);
		},

		flush(cb) {
			const isCutShort = isInsideString || openBrackets > 0;

			cb(isCutShort ? createInvalidJsonError(url, { bytesRead, reason: 'Unexpected end of JSON input' }) : null);
		}
	});
};
