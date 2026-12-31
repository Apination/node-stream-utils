'use strict';

/**
 * Builds the error for a source whose body is not valid JSON. The caller keeps the body
 * out of `reason`: the message is logged.
 * @param {string}	url	Address of the source
 * @param {{bytesRead: number, reason: string}}	failure	Bytes read from the source and what is wrong with them
 * @return {Error}
 */
module.exports = function createInvalidJsonError(url, { bytesRead, reason }) {
	return new Error(`${url} is not valid JSON (${bytesRead} bytes read): ${reason}`);
};
